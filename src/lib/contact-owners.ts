import { Prisma } from "@prisma/client";

/**
 * Leaves the chats of people who are no longer in the workspace without an
 * owner, so they show up as unassigned instead of belonging to nobody. Call it
 * right after a membership is removed, on the same connection or transaction.
 */
export async function releaseContactsOfRemovedMembers(
  database: Pick<Prisma.TransactionClient, "$executeRaw">,
  workspaceId: string,
): Promise<void> {
  await database.$executeRaw(Prisma.sql`
    UPDATE "AutomationContact" AS contact
    SET "assigneeUserId" = NULL, "updatedAt" = (NOW() AT TIME ZONE 'UTC')
    WHERE contact."workspaceId" = ${workspaceId}
      AND contact."assigneeUserId" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "WorkspaceMember" AS member
        WHERE member."workspaceId" = contact."workspaceId" AND member."userId" = contact."assigneeUserId"
      )
  `);
}

/** The same for a person whose account is being deleted. Run it before their memberships go. */
export function releaseContactsOfUser(database: Pick<Prisma.TransactionClient, "$executeRaw">, userId: string) {
  return database.$executeRaw(Prisma.sql`
    UPDATE "AutomationContact"
    SET "assigneeUserId" = NULL, "updatedAt" = (NOW() AT TIME ZONE 'UTC')
    WHERE "assigneeUserId" = ${userId}
      AND "workspaceId" IN (SELECT "workspaceId" FROM "WorkspaceMember" WHERE "userId" = ${userId})
  `);
}
