import "server-only";

import { createId } from "@/src/lib/id";
import { logger } from "@/src/lib/logger";
import { prisma } from "@/src/lib/prisma";
import { getRepository } from "@/src/lib/repository-provider";
import { disconnectProvidersAtMeta } from "./disconnect-providers";
import { previewDeletion } from "./impact";
import { activeDeletionStates, createDeletionJob, resetFailedDeletion } from "./repository";
import { queueDeletionJob } from "./service";

/** The queue tried a failed deletion several times already, and Service health shows it. */
const RETRY_AFTER_MS = 6 * 60 * 60 * 1_000;
/** Closing disconnects the accounts by itself; the sweep only finishes what was cut off. */
const DISCONNECTING_MS = 5 * 60 * 1_000;

/** Takes every account off a closed workspace: Meta stops sending its events, and it can be connected elsewhere. */
export async function disconnectClosedWorkspace(workspaceId: string): Promise<void> {
  const repository = getRepository();
  const [connections, pages] = await Promise.all([repository.listConnections(workspaceId), repository.listFacebookPages(workspaceId)]);
  await disconnectProvidersAtMeta([workspaceId]);
  for (const { id } of connections) await repository.deleteConnection(workspaceId, id);
  for (const { id } of pages) await repository.deleteFacebookPage(workspaceId, id);
}

type ClosedWorkspace = { id: string; closedByUserId: string | null };

/** Hands a closed workspace to the deletion job. False when one is at work on it, or failed a moment ago. */
async function beginDeletion(workspace: ClosedWorkspace, now: Date): Promise<boolean> {
  const last = await prisma.adminDeletionJob.findFirst({
    where: { targetKind: "WORKSPACE", targetId: workspace.id },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  if (last && activeDeletionStates.includes(last.state)) return false;
  if (last?.state === "FAILED") {
    if (last.finishedAt && now.getTime() - last.finishedAt.getTime() < RETRY_AFTER_MS) return false;
    // One that was made for other members can never pass; the next one can.
    if (last.terminalErrorCode !== "IMPACT_CHANGED") {
      const job = await resetFailedDeletion(last.id);
      if (job) await queueDeletionJob(job);
      return true;
    }
  }
  const target = { kind: "WORKSPACE" as const, id: workspace.id };
  await queueDeletionJob(await createDeletionJob({
    target,
    preview: await previewDeletion(target),
    // Whoever closed it can sign in again and start a new one.
    includeAuthUsers: false,
    context: {
      owner: { userId: workspace.closedByUserId ?? "unknown", email: "the workspace's owner" },
      reason: "Closed by its owner",
      idempotencyKey: createId("closed_workspace"),
    },
  }));
  return true;
}

/**
 * For the worker: deletes the workspaces whose owners closed them, once the
 * days in which that can be undone are over, through the same job the owner's
 * console uses.
 */
export async function sweepClosedWorkspaces(now = new Date()): Promise<{ disconnected: number; deletions: number; failed: number }> {
  const totals = { disconnected: 0, deletions: 0, failed: 0 };
  const settle = async (workspaceId: string, step: "disconnect" | "delete", operation: () => Promise<boolean>) => {
    try {
      if (await operation()) totals[step === "delete" ? "deletions" : "disconnected"] += 1;
    } catch (error) {
      totals.failed += 1;
      logger.warn("A closed workspace waits for another try", { workspaceId, step, error: error instanceof Error ? error.message : String(error) });
    }
  };

  const connected = await prisma.workspace.findMany({
    where: {
      status: "DELETION_PENDING",
      closedAt: { lt: new Date(now.getTime() - DISCONNECTING_MS) },
      OR: [{ connections: { some: {} } }, { facebookPages: { some: {} } }],
    },
    select: { id: true },
  });
  for (const { id } of connected) await settle(id, "disconnect", () => disconnectClosedWorkspace(id).then(() => true));

  const due = await prisma.workspace.findMany({
    where: { status: "DELETION_PENDING", closedAt: { not: null }, deletionScheduledAt: { lte: now } },
    orderBy: { deletionScheduledAt: "asc" },
    select: { id: true, closedByUserId: true },
  });
  for (const workspace of due) await settle(workspace.id, "delete", () => beginDeletion(workspace, now));
  return totals;
}
