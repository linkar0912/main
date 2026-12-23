import { NextResponse } from "next/server";
import { z } from "zod";
import { MANAGER_ROLES, requireManager, requireRole } from "@/src/lib/auth/require-role";
import type { AppSession } from "@/src/lib/auth/session";
import { logger } from "@/src/lib/logger";
import type { MemberRecord } from "@/src/lib/repository";
import { getRepository } from "@/src/lib/repository-provider";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

const patchSchema = z.object({ role: z.enum(["OWNER", "ADMIN", "MEMBER"]) }).strict();
type Context = { params: Promise<{ memberId: string }> };

function isOwnSeat(member: MemberRecord, session: AppSession): boolean {
  return member.email.toLowerCase() === session.email.toLowerCase()
    || (Boolean(member.userId) && member.userId === session.userId);
}

// PATCH /api/team/members/:memberId { role: "OWNER" | "ADMIN" | "MEMBER" }
// Owners and admins (the people who can invite) move another member between
// Admin and Member. "OWNER" is the owner handing the workspace over: the two
// swap in one step, so it always has exactly one, and nobody changes their
// own role. Cross-site requests are refused by proxy.ts before this runs.
export async function PATCH(request: Request, context: Context) {
  const guard = await requireManager(request);
  if (!guard.ok) return guard.error;
  const parsed = patchSchema.safeParse(await readJson(request).catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid_role" }, { status: 400 });

  const { memberId } = await context.params;
  const { session } = guard;
  const repository = getRepository();
  const members = await repository.listMembers(session.workspaceId);
  const member = members.find((candidate) => candidate.id === memberId);
  if (!member) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (isOwnSeat(member, session)) return NextResponse.json({ error: "cannot_change_own_role" }, { status: 403 });
  if (member.role === "OWNER") return NextResponse.json({ error: "cannot_change_owner" }, { status: 403 });

  const role = parsed.data.role;
  if (role === "OWNER") {
    if (guard.role !== "OWNER") return NextResponse.json({ error: "owner_only" }, { status: 403 });
    if (!member.userId) return NextResponse.json({ error: "not_joined" }, { status: 409 });
    if (!await repository.transferOwnership(session.workspaceId, session.userId, member.id)) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    logger.info("Workspace handed over to another owner", { workspaceId: session.workspaceId, memberId: member.id, changedByUserId: session.userId });
  } else if (member.role !== role) {
    // The repository refuses an OWNER row too, so a member promoted to owner
    // in the meantime is not demoted by a stale request.
    if (!await repository.updateMemberRole(session.workspaceId, member.email, role)) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    logger.info("Team member role changed", {
      workspaceId: session.workspaceId,
      memberId: member.id,
      from: member.role,
      to: role,
      changedByUserId: session.userId,
    });
  }
  return NextResponse.json({ member: { id: member.id, email: member.email, role } });
}

// DELETE /api/team/members/:memberId, or /me to leave.
// Owners and admins remove others; anyone but the owner can leave, so a
// workspace always keeps its owner. Access ends with this answer: every
// request looks the seat up again (application-access.ts).
export async function DELETE(request: Request, context: Context) {
  const { memberId } = await context.params;
  const leaving = memberId === "me";
  const guard = await requireRole(request, leaving ? [...MANAGER_ROLES, "MEMBER"] : MANAGER_ROLES);
  if (!guard.ok) return guard.error;

  const { session } = guard;
  const repository = getRepository();
  const members = await repository.listMembers(session.workspaceId);
  const member = members.find((candidate) => leaving ? isOwnSeat(candidate, session) : candidate.id === memberId);
  if (!member) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (member.role === "OWNER") {
    return isOwnSeat(member, session)
      ? NextResponse.json({ error: "owner_cannot_leave" }, { status: 409 })
      : NextResponse.json({ error: "cannot_remove_owner" }, { status: 403 });
  }
  if (!await repository.removeMember(session.workspaceId, member.email)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  logger.info(leaving ? "Member left the workspace" : "Member removed from the workspace", {
    workspaceId: session.workspaceId,
    memberId: member.id,
    role: member.role,
    changedByUserId: session.userId,
  });
  return NextResponse.json({ ok: true });
}
