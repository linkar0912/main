import type { Prisma, PrismaClient } from "@prisma/client";

import { assertRoom, EntitlementError } from "./error";
import type { EntitlementCapability } from "./types";

type Transaction = Prisma.TransactionClient;

/**
 * One at a time per workspace: whatever adds to a number the plan limits, and
 * whatever changes the plan itself. The row is written, not only locked, so
 * that a change which waited here with an older view of the data fails with a
 * write conflict and runs again, instead of counting what was there before.
 */
export async function lockPlanCounts(transaction: Transaction, workspaceId: string): Promise<void> {
  await transaction.workspace.updateMany({ where: { id: workspaceId }, data: { updatedAt: new Date() } });
}

/**
 * Counts and creates in one transaction, so requests at the same moment can't
 * pass a limit together. Null is an unlimited plan; without a limit
 * (`undefined`) nothing is checked.
 */
export async function createWithinLimit<T>(
  client: PrismaClient,
  room: { workspaceId: string; capability: EntitlementCapability; limit: number | null | undefined; count: (transaction: Transaction) => Promise<number> },
  create: (writer: Transaction) => Promise<T>,
): Promise<T> {
  const { limit } = room;
  if (limit === undefined) return create(client);
  return client.$transaction(async (transaction) => {
    await lockPlanCounts(transaction, room.workspaceId);
    if (limit !== null) assertRoom(room.capability, await room.count(transaction), limit);
    return create(transaction);
  });
}

type Runnable = { status: string; instagramAccountId?: string | null; facebookPageId?: string | null };

/**
 * An automation that is switched on has to fit the plan: one more live one, on
 * an account that answers. One that was on already stays on.
 */
export async function assertAutomationMayRun(
  transaction: Transaction,
  workspaceId: string,
  before: (Runnable & { id: string }) | null,
  after: Runnable,
  limit: number | null,
): Promise<void> {
  if (after.status !== "ACTIVE") return;
  const wasOn = before?.status === "ACTIVE";
  if (!wasOn && limit !== null) {
    assertRoom("automations", await transaction.automation.count({ where: { workspaceId, status: "ACTIVE", ...(before ? { id: { not: before.id } } : {}) } }), limit);
  }
  const account = after.facebookPageId ?? after.instagramAccountId;
  if (!account || (wasOn && account === (before.facebookPageId ?? before.instagramAccountId))) return;
  const accounts = after.facebookPageId
    ? await transaction.facebookPageConnection.findMany({ where: { workspaceId }, select: { pageId: true, planLimitedAt: true } })
    : await transaction.instagramConnection.findMany({ where: { workspaceId }, select: { igUserId: true, planLimitedAt: true } });
  const waiting = accounts.filter((row) => row.planLimitedAt);
  if (waiting.some((row) => ("pageId" in row ? row.pageId : row.igUserId) === account)) {
    throw new EntitlementError("account_over_limit", after.facebookPageId ? "facebook" : "instagram", accounts.length, accounts.length - waiting.length);
  }
}
