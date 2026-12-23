import "server-only";

import { noteAuthEmailFailure } from "@/src/lib/auth/auth-email-failures";
import { deleteMemberDetails } from "@/src/lib/auth/membership-prisma";
import { createSupabaseAdminClient } from "@/src/lib/supabase/admin";
import { getServerEnv } from "@/src/lib/env";
import { releaseContactsOfRemovedMembers } from "@/src/lib/contact-owners";
import { logger } from "@/src/lib/logger";
import { prisma } from "@/src/lib/prisma";
import type { MemberRole } from "@/src/lib/repository";
import { activeBanUntil } from "./accounts-repository";
import { AdminWorkspaceError, addAdminMember, assertMembershipChangeAllowed, assertUserTargetAllowed, translateMembershipConflict } from "./workspace-service";

export { assertUserTargetAllowed };

function normalizedEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) {
    throw new AdminWorkspaceError(422, "invalid_email");
  }
  return email;
}

function authFailure(error: { message?: string; status?: number } | null, fallback: string): never {
  throw new AdminWorkspaceError(error?.status === 422 ? 422 : 502, fallback);
}

export async function createAdminUser(input: { email: string; mode: "INVITE" | "CREATE"; confirmed?: boolean }) {
  const auth = createSupabaseAdminClient().auth.admin;
  const email = normalizedEmail(input.email);
  if (input.mode === "INVITE") {
    const result = await auth.inviteUserByEmail(email, { redirectTo: `${getServerEnv().appUrl}/auth/confirm` });
    if (result.error || !result.data.user) authFailure(result.error, "user_invite_failed");
    return { id: result.data.user.id, email, invited: true, confirmed: false };
  }
  const result = await auth.createUser({ email, email_confirm: input.confirmed === true });
  if (result.error || !result.data.user) authFailure(result.error, "user_create_failed");
  // The account has no password yet, and nothing else tells them about it.
  const { error } = await sendPasswordLink(email);
  if (error) await noteAuthEmailFailure("password reset", error);
  return { id: result.data.user.id, email, invited: false, confirmed: input.confirmed === true, passwordLinkSent: !error };
}

/** The same email as "Forgot your password?", whose link also confirms the address. */
function sendPasswordLink(email: string) {
  return createSupabaseAdminClient().auth.resetPasswordForEmail(email, { redirectTo: `${getServerEnv().appUrl}/auth/confirm?type=recovery` });
}

async function refuseTakenAddress(userId: string, email: string): Promise<void> {
  const seats = await prisma.workspaceMember.findMany({ where: { userId }, select: { workspaceId: true } });
  const taken = await prisma.workspaceMember.findMany({
    where: { workspaceId: { in: seats.map(({ workspaceId }) => workspaceId) }, email, OR: [{ userId: null }, { userId: { not: userId } }] },
    select: { workspace: { select: { name: true } } },
    orderBy: { workspaceId: "asc" },
  });
  if (!taken.length) return;
  const names = taken.map(({ workspace }) => `“${workspace.name}”`).join(", ");
  throw new AdminWorkspaceError(409, "email_has_seat", `${email} already has a seat in ${names}. Remove it there, in Settings under Team, before you change the address.`);
}

/** Their seats, and what they told Linkar about themselves, which is kept under the address. */
async function moveSeats(userId: string, email: string): Promise<void> {
  await prisma.$transaction(async (transaction) => {
    const seats = await transaction.workspaceMember.findMany({ where: { userId, email: { not: email } }, select: { workspaceId: true, email: true } });
    for (const seat of seats) {
      await transaction.memberOnboarding.deleteMany({ where: { workspaceId: seat.workspaceId, email } });
      await transaction.memberOnboarding.updateMany({ where: { workspaceId: seat.workspaceId, email: seat.email }, data: { email } });
    }
    await transaction.workspaceMember.updateMany({ where: { userId }, data: { email } });
  });
}

export async function updateAdminUser(userId: string, input: { email: string; confirmEmail?: boolean }) {
  assertUserTargetAllowed(userId);
  const email = normalizedEmail(input.email);
  const auth = createSupabaseAdminClient().auth.admin;
  const found = await auth.getUserById(userId);
  if (found.error && found.error.status !== 404) throw new AdminWorkspaceError(502, "auth_provider_unavailable");
  const before = found.data.user;
  if (!before) throw new AdminWorkspaceError(404, "user_not_found");
  await refuseTakenAddress(userId, email);

  const result = await auth.updateUserById(userId, { email, email_confirm: input.confirmEmail === true });
  if (result.error || !result.data.user) authFailure(result.error, "user_update_failed");
  try {
    await moveSeats(userId, email);
  } catch (error) {
    // Or they would sign in with one address while Linkar goes on listing the other.
    if (before.email) {
      const undone = await auth.updateUserById(userId, { email: before.email, email_confirm: Boolean(before.email_confirmed_at) });
      if (undone.error) logger.error("A user's address was changed at Supabase only, and could not be put back", { userId, code: undone.error.code });
    }
    // Someone else took the address in one of the workspaces meanwhile.
    await refuseTakenAddress(userId, email);
    throw error;
  }
  return { id: userId, email, confirmed: Boolean(result.data.user.email_confirmed_at) };
}

export async function setAdminUserAccess(userId: string, input: {
  action: "SUSPEND" | "RESTORE" | "REVOKE_LINKAR_SESSIONS" | "BAN" | "UNBAN";
  reason: string;
  actorUserId: string;
}) {
  assertUserTargetAllowed(userId);
  const auth = createSupabaseAdminClient().auth.admin;
  const now = new Date();
  // Both, so a session cannot come back with its next token (session-cutoff.ts).
  const everySession = { sessionInvalidBefore: now, signInInvalidBefore: now };
  // The Supabase Auth ban and the Linkar access status are separate controls.
  // Banning cuts existing Linkar sessions; unbanning only lifts the Auth ban,
  // so a suspension recorded separately stays in force until it is restored.
  if (input.action === "BAN" || input.action === "UNBAN") {
    const result = await auth.updateUserById(userId, {
      ban_duration: input.action === "BAN" ? "876000h" : "none",
    });
    if (result.error) authFailure(result.error, input.action === "BAN" ? "user_ban_failed" : "user_unban_failed");
    if (input.action === "BAN") {
      await prisma.platformUserControl.upsert({
        where: { userId },
        create: { userId, ...everySession },
        update: everySession,
      });
    }
    return { userId, action: input.action, authBannedUntil: result.data?.user ? activeBanUntil(result.data.user, now) : null, at: now.toISOString() };
  }

  const found = await auth.getUserById(userId);
  if (found.error && found.error.status !== 404) throw new AdminWorkspaceError(502, "auth_provider_unavailable");
  if (found.error || !found.data.user) throw new AdminWorkspaceError(404, "user_not_found");
  // Restoring Linkar access while Auth still refuses sign-in would report a
  // working account that cannot log in. The operator unbans first.
  if (input.action === "RESTORE" && activeBanUntil(found.data.user, now)) throw new AdminWorkspaceError(409, "auth_ban_active");

  if (input.action === "REVOKE_LINKAR_SESSIONS") {
    await prisma.platformUserControl.upsert({
      where: { userId },
      create: { userId, ...everySession },
      update: everySession,
    });
    return { userId, action: input.action, sessionInvalidBefore: now.toISOString() };
  }

  const suspended = input.action === "SUSPEND";
  await prisma.platformUserControl.upsert({
    where: { userId },
    create: {
      userId,
      status: suspended ? "SUSPENDED" : "ACTIVE",
      suspendedAt: suspended ? now : null,
      suspendedReason: suspended ? input.reason : null,
      suspendedByUserId: suspended ? input.actorUserId : null,
      ...(suspended ? everySession : {}),
    },
    update: {
      status: suspended ? "SUSPENDED" : "ACTIVE",
      suspendedAt: suspended ? now : null,
      suspendedReason: suspended ? input.reason : null,
      suspendedByUserId: suspended ? input.actorUserId : null,
      ...(suspended ? everySession : {}),
    },
  });
  return { userId, action: input.action, status: suspended ? "SUSPENDED" : "ACTIVE", at: now.toISOString() };
}

export async function sendAdminPasswordReset(userId: string) {
  assertUserTargetAllowed(userId);
  const client = createSupabaseAdminClient();
  const found = await client.auth.admin.getUserById(userId);
  if (found.error && found.error.status !== 404) throw new AdminWorkspaceError(502, "auth_provider_unavailable");
  const email = found.data.user?.email;
  if (found.error || !email) throw new AdminWorkspaceError(404, "user_not_found");
  const reset = await sendPasswordLink(email);
  if (reset.error) authFailure(reset.error, "password_reset_failed");
  return { userId, email, sent: true };
}

export async function changeAdminUserMembership(userId: string, input: {
  action: "ADD" | "CHANGE_ROLE" | "REMOVE";
  workspaceId: string;
  role?: Exclude<MemberRole, "OWNER"> | "OWNER";
}) {
  assertUserTargetAllowed(userId);
  const found = await createSupabaseAdminClient().auth.admin.getUserById(userId);
  if (found.error && found.error.status !== 404) throw new AdminWorkspaceError(502, "auth_provider_unavailable");
  const email = found.data.user?.email;
  if (found.error || !email) throw new AdminWorkspaceError(404, "user_not_found");

  return prisma.$transaction(async (transaction) => {
    await assertMembershipChangeAllowed(transaction, input.workspaceId, userId);
    const existing = await transaction.workspaceMember.findFirst({ where: { workspaceId: input.workspaceId, userId } });
    if (input.action === "ADD") {
      if (existing) throw new AdminWorkspaceError(409, "member_exists");
      if (!input.role) throw new AdminWorkspaceError(422, "role_required");
      if (input.role === "OWNER") {
        const owner = await transaction.workspaceMember.findFirst({ where: { workspaceId: input.workspaceId, role: "OWNER" } });
        if (owner) throw new AdminWorkspaceError(409, "owner_transfer_required");
      }
      return addAdminMember(transaction, { workspaceId: input.workspaceId, userId, email, role: input.role });
    }
    if (!existing) throw new AdminWorkspaceError(404, "member_not_found");
    if (existing.role === "OWNER") throw new AdminWorkspaceError(409, "owner_transfer_required");
    if (input.action === "REMOVE") {
      await deleteMemberDetails(transaction, input.workspaceId, existing.email);
      await transaction.workspaceMember.delete({ where: { id: existing.id } });
      await releaseContactsOfRemovedMembers(transaction, input.workspaceId);
      return { workspaceId: input.workspaceId, removed: true };
    }
    if (!input.role || input.role === "OWNER") throw new AdminWorkspaceError(422, "invalid_role");
    return transaction.workspaceMember.update({ where: { id: existing.id }, data: { role: input.role }, select: { workspaceId: true, role: true } });
  }).catch(translateMembershipConflict);
}
