import "server-only";

import { getAdminAccountsRepository } from "../accounts-provider";
import type { AdminUserDetail, AdminWorkspaceDetail } from "../accounts-repository";
import { describeBilling } from "../billing-words";
import { adminJson, adminRouteError, runAuditedAdminMutation } from "../http";
import { requireAdminWrite } from "../request-guard";
import { loadWorkspaceBilling } from "../workspace-billing";
import { AdminWorkspaceError, assertUserTargetAllowed } from "../workspace-service";
import { createKeyConfirmation } from "./confirmation";

/** One change that needs a go-ahead, as the person who has to say yes should see it. */
export type KeyChange = {
  targetType: "user" | "workspace" | "workspace_member";
  targetId: string;
  workspaceId?: string;
  /** Made of ids only, so that nobody else's words end up in it. */
  phrase: string;
  effect: string;
  now: Record<string, unknown>;
  willBe?: Record<string, unknown>;
};

/** The first step: nothing changes, and the answer holds what the second step needs. */
export function prepareKeyChange(tool: string, command: string, describe: () => Promise<KeyChange>) {
  return async (request: Request): Promise<Response> => {
    try {
      const change = await describe();
      const guard = await requireAdminWrite(request, { action: "mcp.prepare_change", targetType: change.targetType, targetId: change.targetId, workspaceId: change.workspaceId });
      const { token, expiresAt } = await runAuditedAdminMutation(guard, () => createKeyConfirmation(guard.owner, { command, phrase: change.phrase }), {
        // The token went out once and is kept nowhere, so the same question asked again needs a new one.
        allowReplay: true,
        summarize: (challenge) => ({ tool, confirmationPhrase: change.phrase, expiresAt: challenge.expiresAt }),
      });
      return adminJson({
        data: {
          done: false,
          effect: change.effect,
          now: change.now,
          ...(change.willBe ? { willBe: change.willBe } : {}),
          confirmationPhrase: change.phrase,
          challengeToken: token,
          expiresAt,
          next: `Nothing has changed yet. Show the user what this does and the phrase, and get their explicit go-ahead. Then call ${tool} again with the same input plus confirmation (the phrase) and challengeToken.`,
        },
      });
    } catch (error) { return adminRouteError(error, "change_not_prepared"); }
  };
}

async function user(userId: string): Promise<AdminUserDetail> {
  assertUserTargetAllowed(userId);
  const found = await getAdminAccountsRepository().getAdminUser(userId);
  if (!found) throw new AdminWorkspaceError(404, "user_not_found");
  return found;
}

async function workspace(workspaceId: string): Promise<AdminWorkspaceDetail> {
  const found = await getAdminAccountsRepository().getAdminWorkspace(workspaceId);
  if (!found) throw new AdminWorkspaceError(404, "workspace_not_found");
  return found;
}

function personNow(person: AdminUserDetail) {
  return {
    userId: person.id,
    email: person.email,
    linkarAccess: person.status,
    signInBlockedUntil: person.authBannedUntil ?? null,
    workspaces: (person.workspaces ?? []).map(({ id, name, role }) => ({ id, name, role })),
  };
}

export async function emailChange(input: { userId: string; email: string; confirmEmail?: boolean }): Promise<KeyChange> {
  return {
    targetType: "user", targetId: input.userId, phrase: `CHANGE EMAIL ${input.userId}`,
    effect: `They sign in with the new address from now on, and the old one stops working.${input.confirmEmail ? " The new address counts as confirmed, without an email to check it." : ""}`,
    now: personNow(await user(input.userId)),
    willBe: { email: input.email },
  };
}

export type AccessAction = "SUSPEND" | "RESTORE" | "REVOKE_LINKAR_SESSIONS" | "BAN" | "UNBAN";
const ACCESS: Record<AccessAction, { phrase: string; effect: string }> = {
  SUSPEND: { phrase: "SUSPEND USER", effect: "They are signed out everywhere and can't open any workspace until access is restored." },
  RESTORE: { phrase: "RESTORE USER", effect: "They can open their workspaces again." },
  REVOKE_LINKAR_SESSIONS: { phrase: "SIGN OUT USER", effect: "They are signed out on every device and can sign in again." },
  BAN: { phrase: "BAN USER", effect: "They are signed out everywhere and can't sign in at all until the ban is lifted." },
  UNBAN: { phrase: "UNBAN USER", effect: "They can sign in again. If their Linkar access is suspended, it stays suspended." },
};

export async function accessChange(input: { userId: string; action: AccessAction }): Promise<KeyChange> {
  const { phrase, effect } = ACCESS[input.action];
  return { targetType: "user", targetId: input.userId, phrase: `${phrase} ${input.userId}`, effect, now: personNow(await user(input.userId)) };
}

export type MemberAction = "ADD" | "CHANGE_ROLE" | "TRANSFER_OWNERSHIP" | "REMOVE";
const MEMBER: Record<MemberAction, { phrase: string; effect: string }> = {
  ADD: { phrase: "ADD MEMBER", effect: "They can open this workspace and see its contacts and messages." },
  CHANGE_ROLE: { phrase: "CHANGE ROLE", effect: "Their role in this workspace changes." },
  TRANSFER_OWNERSHIP: { phrase: "TRANSFER OWNERSHIP", effect: "They become the owner of this workspace, and the owner until now becomes an admin." },
  REMOVE: { phrase: "REMOVE MEMBER", effect: "They can't open this workspace any more." },
};

export async function memberChange(input: { workspaceId: string; userId: string; action: MemberAction; role?: string }): Promise<KeyChange> {
  const [person, place] = await Promise.all([user(input.userId), workspace(input.workspaceId)]);
  const { phrase, effect } = MEMBER[input.action];
  const role = input.action === "TRANSFER_OWNERSHIP" ? "OWNER" : input.action === "REMOVE" ? null : input.role ?? null;
  return {
    targetType: "workspace_member", targetId: input.userId, workspaceId: input.workspaceId,
    phrase: `${phrase} ${input.userId} ${input.workspaceId}`,
    effect,
    now: {
      userId: person.id, email: person.email,
      workspace: { id: place.id, name: place.name, slug: place.slug, status: place.status },
      role: place.members?.find((member) => member.userId === person.id)?.role ?? null,
      owner: place.members?.find((member) => member.role === "OWNER")?.email ?? null,
    },
    willBe: { role },
  };
}

/** The subscription that can still be charged, if there is one. */
async function liveSubscription(workspaceId: string) {
  const { subscription } = await loadWorkspaceBilling(workspaceId);
  return subscription?.live ? subscription : null;
}

const RENEWAL_ENDS = "Razorpay takes no further payment: the subscription ends with the paid period, or at once if nothing is paid. That can't be undone.";

export async function lifecycleChange(input: { workspaceId: string; action: "SUSPEND" | "RESTORE"; stopRenewal?: boolean }): Promise<KeyChange> {
  const [place, subscription] = await Promise.all([workspace(input.workspaceId), liveSubscription(input.workspaceId)]);
  const goesOn = input.action === "SUSPEND" && subscription && !subscription.cancelAtPeriodEnd;
  if (input.action === "SUSPEND") for (const member of place.members ?? []) if (member.userId) assertUserTargetAllowed(member.userId);
  // Asked here already, so that the go-ahead covers the payments too.
  if (goesOn && input.stopRenewal === undefined) {
    throw new AdminWorkspaceError(409, "billing_choice_required", `This customer has a subscription at Razorpay that goes on (${describeBilling(subscription)}), and nobody can open Billing in a suspended workspace. Ask the user whether to stop it, then call again with stopRenewal true or false.`);
  }
  return {
    targetType: "workspace", targetId: place.id, workspaceId: place.id,
    phrase: `${input.action} WORKSPACE ${place.id}`,
    effect: input.action === "SUSPEND"
      ? `Its automations, sequences and broadcasts stop, and its members can't open it until it is restored.${goesOn ? input.stopRenewal ? ` ${RENEWAL_ENDS}` : " Razorpay goes on charging the customer." : ""}`
      : "Its members can open it again, and its live automations run again.",
    now: {
      id: place.id, name: place.name, slug: place.slug, status: place.status, version: place.version, planName: place.planName,
      payments: subscription ? describeBilling(subscription) : null,
      members: place.memberCount, liveAutomations: place.liveAutomationCount ?? null,
      instagramAccounts: place.instagramConnectionCount, facebookPages: place.facebookConnectionCount,
    },
  };
}

export async function renewalChange(input: { workspaceId: string }): Promise<KeyChange> {
  const [place, subscription] = await Promise.all([workspace(input.workspaceId), liveSubscription(input.workspaceId)]);
  if (!subscription) throw new AdminWorkspaceError(409, "subscription_conflict", "This workspace has no subscription that is still running.");
  return {
    targetType: "workspace", targetId: place.id, workspaceId: place.id,
    phrase: `STOP RENEWAL ${place.id}`,
    effect: RENEWAL_ENDS,
    now: { id: place.id, name: place.name, slug: place.slug, status: place.status, payments: describeBilling(subscription) },
  };
}
