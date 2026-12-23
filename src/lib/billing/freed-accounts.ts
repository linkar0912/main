import type { PrismaClient } from "@prisma/client";

import { getEntitlementService } from "@/src/lib/entitlements/service";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import { prisma } from "@/src/lib/prisma";
import { answerFromFreedAccounts } from "./plan-limits";

type FreedAccountsClient = Pick<PrismaClient, "$transaction" | "instagramConnection" | "facebookPageConnection">;

/**
 * An account was disconnected (in Settings, by Meta, from the console or after
 * a deletion request), so the next one that waits for room answers again. Runs
 * right after a disconnect, and regularly for the disconnects nobody clicked.
 */
export async function answerFromFreedRoom(options: {
  client?: FreedAccountsClient;
  /** Only this workspace. */
  workspaceId?: string;
  now?: Date;
  invalidate?: (workspaceId: string) => void;
} = {}): Promise<{ accounts: number; automations: number }> {
  const client = options.client ?? prisma;
  const invalidate = options.invalidate ?? ((workspaceId: string) => getEntitlementService().invalidateWorkspace(workspaceId));
  const waiting = { where: { planLimitedAt: { not: null }, ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}) }, distinct: ["workspaceId" as const], select: { workspaceId: true } };
  const rows = await Promise.all([client.instagramConnection.findMany(waiting), client.facebookPageConnection.findMany(waiting)]);
  const result = { accounts: 0, automations: 0 };
  for (const workspaceId of new Set(rows.flat().map((row) => row.workspaceId))) {
    const back = await client.$transaction((transaction) => answerFromFreedAccounts(transaction, workspaceId, options.now ?? new Date()));
    result.accounts += back.accounts;
    result.automations += back.automations;
    if (back.accounts) invalidate(workspaceId);
  }
  return result;
}

/** The same after a disconnect in Settings. The regular check repeats what fails here. */
export async function answerAfterDisconnect(workspaceId: string): Promise<void> {
  if (!getServerEnv().databaseUrl) return;
  await answerFromFreedRoom({ workspaceId }).catch((error: unknown) => {
    logger.warn("Could not let the next account answer after a disconnect", {
      workspaceId, error: error instanceof Error ? error.message : String(error),
    });
  });
}
