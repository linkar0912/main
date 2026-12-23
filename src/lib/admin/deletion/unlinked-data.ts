import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { prisma } from "@/src/lib/prisma";

/**
 * Invitations and saved versions name their workspace without a foreign key,
 * so they do not go with it. For after the workspace is gone: nobody can add
 * to them any more.
 */
export async function deleteUnlinkedWorkspaceData(workspaceIds: readonly string[]): Promise<void> {
  const where = { workspaceId: { in: [...workspaceIds] } };
  await prisma.workspaceInvitation.deleteMany({ where });
  await prisma.automationVersion.deleteMany({ where });
}

/**
 * What Linkar's own tables keep about people whose account goes, besides the
 * seats linked to it: the processor takes those itself, after this. By address
 * too, because a seat and an invitation can be older than the account, and a
 * seat keeps the address it was given under. An owner's seat is never taken
 * that way, so no workspace is left without one.
 */
export async function deletePeopleData(people: readonly { userId: string; email?: string }[]): Promise<void> {
  const userIds = people.map(({ userId }) => userId);
  await prisma.$transaction(async (transaction) => {
    const seats = await transaction.workspaceMember.findMany({ where: { userId: { in: userIds } }, select: { email: true } });
    const emails = [...new Set([...seats, ...people].flatMap(({ email }) => email ? [email.toLowerCase()] : []))];
    await transaction.workspaceMember.deleteMany({ where: { userId: null, email: { in: emails }, role: { not: "OWNER" } } });
    // What someone else told Linkar stays, if their seat has the same address.
    await transaction.$executeRaw`
      DELETE FROM "MemberOnboarding" onboarding
      WHERE onboarding."email" = ANY(${emails}) AND NOT EXISTS (
        SELECT 1 FROM "WorkspaceMember" member
        WHERE member."workspaceId" = onboarding."workspaceId" AND member."email" = onboarding."email"
          AND (member."userId" IS NULL OR member."userId" <> ALL(${userIds}))
      )
    `;
    await transaction.workspaceInvitation.deleteMany({ where: { email: { in: emails } } });
    await transaction.platformUserControl.deleteMany({ where: { userId: { in: userIds } } });
  });
}

/** The same for one account that still exists at Supabase, which knows its present address. */
export async function deleteAccountData(supabase: SupabaseClient, userId: string): Promise<void> {
  const { data, error } = await supabase.auth.admin.getUserById(userId);
  if (error && error.status !== 404) throw new Error("auth_user_lookup_failed");
  await deletePeopleData([{ userId, email: data.user?.email }]);
}
