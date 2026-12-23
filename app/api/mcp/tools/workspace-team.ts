import { z } from "zod";

import * as invitationsRoute from "@/app/api/team/invitations/route";
import * as memberRoute from "@/app/api/team/members/[memberId]/route";
import * as membersRoute from "@/app/api/team/members/route";
import * as bootstrapRoute from "@/app/api/workspace/bootstrap/route";
import type { McpToolResult } from "@/src/lib/admin/mcp/protocol";
import { refusalFor, refusalMessage, type WorkspaceLimits } from "@/src/lib/entitlements/refusal";
import type { MemberRole } from "@/src/lib/repository";

import { answer, askFirst, CONFIRM, defineTool, fromRoute, refuse, type ToolContext } from "../tool";
import { inWords, settingsPage } from "./workspace-settings";

type Member = { id: string; email: string; role: MemberRole; joined: boolean };
type Invitation = { id: string; email: string; role: MemberRole; expiresAt: string };
type Team = { members: Member[]; invitations: Invitation[] };

const ROLE = z.enum(["ADMIN", "MEMBER"]);
const MAY = { ADMIN: "Admins can connect accounts and invite people.", MEMBER: "Members can build and run automations." } as const;
const A_ROLE = { OWNER: "the owner", ADMIN: "an admin", MEMBER: "a member" } as const;

const sameEmail = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

/** Members and open invitations. The route gives them to owners and admins only. */
function readTeam(call: ToolContext["call"]) {
  return call(invitationsRoute.GET, { method: "GET", route: "/api/team/invitations" });
}

function readPeople(call: ToolContext["call"]) {
  return call(membersRoute.GET, { method: "GET", route: "/api/team/members" });
}

/**
 * The person a change is about, looked up before every question and every
 * change. Only an id from this list goes on to the route, never "me" and never
 * the user's own: there, removing oneself means leaving the workspace.
 */
async function someoneElse(memberId: string, { key, call }: ToolContext, words: { own: string; owner: string }): Promise<{ member: Member } | { refused: McpToolResult }> {
  const [team, people] = await Promise.all([readTeam(call), readPeople(call)]);
  if (!team.ok || !people.ok) return { refused: fromRoute(team.ok ? people : team) };
  const member = (team.body as Team).members.find(({ id }) => id === memberId);
  if (!member) return { refused: refuse("not_found", "Nobody in this workspace has this memberId. list_team shows who is in it.") };
  const { userId } = (people.body as { data: { userId: string; email: string }[] }).data.find(({ email }) => sameEmail(email, member.email)) ?? {};
  if (sameEmail(member.email, key.email) || userId === key.userId) return { refused: refuse("own_seat", words.own) };
  if (member.role === "OWNER") return { refused: refuse("is_owner", words.owner) };
  return { member };
}

const listTeam = defineTool({
  name: "list_team",
  title: "Who is in the team",
  description: "Who can work in this workspace, with their role and memberId, and the open invitations with invitationId and until when their link works. joined is false for someone who has not signed in yet; you marks the user themselves. Admins can connect accounts and invite people; members can build and run automations. A member's key sees only who is in the team.",
  access: "read",
  input: {},
  async run(_input, { key, call }) {
    const team = await readTeam(call);
    const you = (email: string) => (sameEmail(email, key.email) ? { you: true } : {});
    if (team.status === 403) {
      return fromRoute(await readPeople(call), (body) => ({
        members: (body.data as { email: string; role: MemberRole }[]).map(({ email, role }) => ({ email, role, ...you(email) })),
        message: "This key belongs to a member. Only owners and admins see invitations and change the team.",
      }));
    }
    return fromRoute(team, (body) => {
      const { members, invitations } = body as Team;
      return {
        members: members.map(({ id, email, role, joined }) => ({ memberId: id, email, role, joined, ...you(email) })),
        invitations: invitations.map(({ id, email, role, expiresAt }) => ({ invitationId: id, email, role, expiresAt })),
      };
    });
  },
});

const inviteTeamMember = defineTool({
  name: "invite_team_member",
  title: "Invite someone to the team",
  description: "Invites a person by email. Linkar sends them a link, and the answer holds the same link for the user to pass on; it cannot be shown again. It works for 7 days and only for that address. An open invitation takes one of the plan's team seats. Inviting the same address again makes a new link and ends the earlier one. For owners and admins.",
  access: "write",
  destructive: true,
  openWorld: true,
  input: {
    email: z.string().min(1).describe("The address they sign in to Linkar with."),
    role: ROLE.optional().describe("ADMIN can also connect accounts and invite people. MEMBER, also when left out, can build and run automations."),
    ...CONFIRM,
  },
  async run({ email, role = "MEMBER", confirm }, { call }) {
    const address = email.trim().toLowerCase();
    const [team, workspace] = await Promise.all([readTeam(call), call(bootstrapRoute.GET, { method: "GET", route: "/api/workspace/bootstrap" })]);
    if (!team.ok || !workspace.ok) return fromRoute(team.ok ? workspace : team);
    const { members, invitations } = team.body as Team;
    if (members.some((member) => sameEmail(member.email, address))) return refuse("already_member", "That person is already in the workspace.");
    const others = invitations.filter((invitation) => !sameEmail(invitation.email, address));
    const again = others.length < invitations.length;
    const { limits } = (workspace.body as { data: { limits: WorkspaceLimits } }).data;
    const full = refusalFor(limits, "members", members.length + others.length);
    if (full) return refuse(full.error, refusalMessage(full), { capability: full.capability, used: full.used, limit: full.limit });
    if (!confirm) {
      return askFirst(`This invites “${address}” to the workspace as ${A_ROLE[role]}. ${MAY[role]} Linkar emails them a link that works for 7 days, and only for that address.${again ? " The link they got earlier stops working." : ""}`);
    }
    const result = await call(invitationsRoute.POST, { method: "POST", route: "/api/team/invitations", body: { email: address, role } });
    return fromRoute(inWords(result, {
      already_member: "That person is already in the workspace.",
      invalid_email: "This is not a valid email address.",
      rate_limited: "That is a lot of invitations in one hour. Try again a little later.",
    }), (body) => ({
      done: true,
      invitationId: body.id,
      email: body.email,
      role: body.role,
      link: body.link,
      message: `Share this link with “${address}”. ${body.emailDelivered ? "Linkar emailed it to them too." : "Linkar could not email it, so the user has to send it to them."} It works for 7 days, only for that address, and cannot be shown again.${again ? " Their earlier link no longer works." : ""}`,
    }));
  },
});

const revokeInvitation = defineTool({
  name: "revoke_invitation",
  title: "Revoke an invitation",
  description: "Ends an open invitation: its link stops working right away, and its team seat is free again. For someone who has joined already use remove_team_member. For owners and admins.",
  access: "write",
  destructive: true,
  input: { invitationId: z.string().min(1).describe("From list_team."), ...CONFIRM },
  async run({ invitationId, confirm }, { call }) {
    const team = await readTeam(call);
    if (!team.ok) return fromRoute(team);
    const invitation = (team.body as Team).invitations.find(({ id }) => id === invitationId);
    if (!invitation) return refuse("not_found", "There is no open invitation with this id. list_team shows the open ones.");
    if (!confirm) return askFirst(`This revokes the invitation for “${invitation.email}”. Their invite link stops working right away, and its team seat is free again.`);
    const result = await call(invitationsRoute.DELETE, { method: "DELETE", route: "/api/team/invitations", query: { id: invitationId } });
    return fromRoute(inWords(result, { not_found: "This invitation is no longer open." }), () => ({ done: true, message: `The invitation for “${invitation.email}” is revoked. Its link no longer works.` }));
  },
});

const GONE = "This person is no longer in the workspace.";

const changeTeamRole = defineTool({
  name: "change_team_role",
  title: "Change someone's role",
  description: "Makes a member an admin, or an admin a member. Nobody can change their own role, and the owner's cannot be changed. Handing the workspace over to another owner is only in the app: Settings, Team. For owners and admins.",
  access: "write",
  destructive: true,
  input: {
    memberId: z.string().min(1).describe("From list_team."),
    role: ROLE.describe("ADMIN can also connect accounts and invite people. MEMBER can build and run automations."),
    ...CONFIRM,
  },
  async run({ memberId, role, confirm }, context) {
    const own = "This is the user themselves, and nobody can change their own role. Another owner or admin can.";
    const owner = `The workspace owner’s role can’t be changed. The owner can hand the workspace over in the app: ${settingsPage("team")}`;
    const found = await someoneElse(memberId, context, { own, owner });
    if ("refused" in found) return found.refused;
    const { member } = found;
    if (member.role === role) return answer({ done: false, message: `“${member.email}” is ${A_ROLE[role]} already, so there is nothing to change.` });
    if (!confirm) return askFirst(`This makes “${member.email}” ${A_ROLE[role]}; now they are ${A_ROLE[member.role]}. ${MAY.ADMIN} ${MAY.MEMBER}`);
    const result = await context.call(memberRoute.PATCH, { method: "PATCH", route: "/api/team/members/[memberId]", params: { memberId: member.id }, body: { role } });
    return fromRoute(inWords(result, { cannot_change_own_role: own, cannot_change_owner: owner, not_found: GONE }), () => ({ done: true, memberId: member.id, message: `“${member.email}” is ${A_ROLE[role]} now.` }));
  },
});

const removeTeamMember = defineTool({
  name: "remove_team_member",
  title: "Remove someone from the team",
  description: "Takes a person out of the workspace: they lose access right away, on every device. What they built stays. Works for others only: the user leaves the workspace themselves in the app, under Settings, General, and the owner cannot be removed. For someone who has not accepted yet use revoke_invitation. For owners and admins.",
  access: "write",
  destructive: true,
  input: { memberId: z.string().min(1).describe("From list_team."), ...CONFIRM },
  async run({ memberId, confirm }, context) {
    const owner = `The owner can’t be removed. They can hand the workspace over first, in the app: ${settingsPage("team")}`;
    const found = await someoneElse(memberId, context, { own: `This is the user themselves. They can leave the workspace in the app: ${settingsPage("general")}`, owner });
    if ("refused" in found) return found.refused;
    const { member } = found;
    if (!confirm) return askFirst(`This removes “${member.email}”, ${A_ROLE[member.role]}, from the workspace. They lose access right away, on every device. What they built stays, and conversations assigned to them become unassigned.`);
    const result = await context.call(memberRoute.DELETE, { method: "DELETE", route: "/api/team/members/[memberId]", params: { memberId: member.id } });
    return fromRoute(inWords(result, { cannot_remove_owner: owner, not_found: GONE }), () => ({ done: true, message: `“${member.email}” no longer has access.` }));
  },
});

export const TEAM_TOOLS = [listTeam, inviteTeamMember, revokeInvitation, changeTeamRole, removeTeamMember];
