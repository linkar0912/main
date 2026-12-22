import { logger } from "../logger";
import { deleteQueuedWorkspaceEventsBatch, type DataDeletionJob } from "../queue";
import type { AutomationRepository } from "../repository";
import { reportUnmatchedMetaCallback } from "./unmatched-callback";

/** An attempt that began longer ago than this belongs to a worker that is gone. */
const STALE_ATTEMPT_MS = 15 * 60_000;
/**
 * Earlier releases deleted the data in the same step that wrote the request
 * down, and marked it completed right after. One of those that is still open
 * after an hour only missed that last mark.
 */
const EARLIER_RELEASE_GRACE_MS = 60 * 60_000;
const SWEEP_LIMIT = 50;

/** A message that is being answered right now is done in seconds; wait for it before giving up. */
const ACTIVE_JOB_TRIES = 5;
const ACTIVE_JOB_WAIT_MS = 2_000;

async function purgeQueuedJobs(accountIds: string[]): Promise<void> {
  for (let tried = 1; ; tried += 1) {
    try {
      return await deleteQueuedWorkspaceEventsBatch(accountIds);
    } catch (error) {
      const active = error instanceof Error && error.message === "workspace_jobs_active";
      if (!active || tried >= ACTIVE_JOB_TRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, ACTIVE_JOB_WAIT_MS));
    }
  }
}

/** A short code for the owner's page. Never the message itself: it can quote what was being deleted. */
function failureCode(error: unknown): string {
  if (!(error instanceof Error)) return "unknown_error";
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(code)) return code;
  return /^[a-z][a-z0-9_]{2,59}$/.test(error.message) ? error.message : error.name;
}

type Dependencies = { purge?: (accountIds: string[]) => Promise<void>; now?: () => Date };

/**
 * Works on one deletion request: finds the accounts behind it, disconnects
 * them, and deletes what Linkar stored for them. Every step can be repeated,
 * and a failure is kept on the request for the next try, so this never throws
 * for the deletion itself.
 */
export async function processDataDeletion(
  confirmationCode: string,
  repository: AutomationRepository,
  { purge = purgeQueuedJobs, now = () => new Date() }: Dependencies = {},
): Promise<"completed" | "failed" | "skipped"> {
  const at = now();
  const request = await repository.claimDataDeletion(
    confirmationCode,
    at.toISOString(),
    new Date(at.getTime() - STALE_ATTEMPT_MS).toISOString(),
  );
  if (!request?.provider || !request.metaUserId) return "skipped";
  const { provider, metaUserId } = request;
  try {
    let accountIds = request.accountIds;
    if (request.matchedAccounts === undefined) {
      // Looked up once and kept: disconnecting them below removes the rows
      // that lead from the person to their accounts.
      accountIds = (await repository.findMetaAccounts(provider, metaUserId)).map((match) => match.accountId);
      await repository.updateDataDeletion(confirmationCode, { accountIds });
    }
    // First stop anything new from being stored, then let go of what is
    // queued (it holds messages and names), then delete, and look at the
    // queue once more for what came in meanwhile.
    let queued = accountIds;
    if (provider === "FACEBOOK") {
      await repository.deleteFacebookPagesByUserId(metaUserId);
      // Somebody else may have connected the same Page since. What is queued
      // for it now is theirs.
      const connected = await Promise.all(accountIds.map((pageId) => repository.findWorkspaceByFacebookPage(pageId)));
      queued = accountIds.filter((_, index) => !connected[index]);
    } else {
      for (const accountId of accountIds) await repository.deleteConnectionByInstagramAccount(accountId);
    }
    if (queued.length > 0) await purge(queued);
    for (const accountId of accountIds) await repository.deleteMetaAccountData(provider, accountId, metaUserId);
    if (queued.length > 0) await purge(queued);
    await repository.completeDataDeletion(confirmationCode);
    logger.info("Data deletion request completed", { confirmationCode, provider, matchedAccounts: accountIds.length, attempts: request.attempts });
    if (accountIds.length === 0) {
      await reportUnmatchedMetaCallback({ provider, callback: "data_deletion", reference: confirmationCode });
    }
    return "completed";
  } catch (error) {
    const lastErrorCode = failureCode(error);
    logger.error("Data deletion request failed; it will be tried again", { confirmationCode, provider, attempts: request.attempts, lastErrorCode });
    await repository.updateDataDeletion(confirmationCode, { lastErrorCode });
    return "failed";
  }
}

/** The worker's job. It fails, and is retried by the queue, only while the request cannot be written down. */
export async function processDataDeletionJob(
  job: DataDeletionJob,
  repository: AutomationRepository,
  dependencies?: Dependencies,
): Promise<void> {
  const recorded = job.request
    ? await repository.openDataDeletion({ ...job.request, confirmationCode: job.confirmationCode })
    : { confirmationCode: job.confirmationCode };
  await processDataDeletion(recorded.confirmationCode, repository, dependencies);
}

/** Every few minutes: tries again what failed, was cut off, or never reached the queue. */
export async function sweepDataDeletions(
  repository: AutomationRepository,
  dependencies: Dependencies = {},
): Promise<{ completed: number; failed: number }> {
  const nowMs = (dependencies.now ?? (() => new Date()))().getTime();
  const result = { completed: 0, failed: 0 };
  for (const request of await repository.listOpenDataDeletions(SWEEP_LIMIT)) {
    if (!request.provider) {
      if (nowMs - Date.parse(request.requestedAt) < EARLIER_RELEASE_GRACE_MS) continue;
      await repository.completeDataDeletion(request.confirmationCode);
      result.completed += 1;
      continue;
    }
    const outcome = await processDataDeletion(request.confirmationCode, repository, dependencies);
    if (outcome !== "skipped") result[outcome] += 1;
  }
  return result;
}
