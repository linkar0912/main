import type { AutomationRepository } from "../repository";

const DAY_MS = 24 * 60 * 60 * 1_000;
/** Younger rows stay: Instagram no longer accepts an answer to anything older, should its event come in again. */
const KEEP_MS = 7 * DAY_MS;
export const CLEANUP_BATCH_SIZE = 2_000;
/** Between two batches, so that live work and the database's own housekeeping keep up. */
const PAUSE_MS = 100;

/** Between 1:00 and 5:00 in India, when Linkar's customers have the least going on. */
export function isNightInIndia(now: Date): boolean {
  const minutes = (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % (24 * 60);
  return minutes >= 60 && minutes < 300;
}

/**
 * Clears away the run history's old rows about events that were not for an
 * automation. Every batch is a statement of its own: a restart loses nothing,
 * and the next night goes on where this one stopped.
 */
export async function clearUnmatchedRuns(
  repository: Pick<AutomationRepository, "deleteUnmatchedExecutions">,
  stopping: () => boolean,
): Promise<number> {
  let deleted = 0;
  while (!stopping() && isNightInIndia(new Date())) {
    const count = await repository.deleteUnmatchedExecutions(new Date(Date.now() - KEEP_MS).toISOString(), CLEANUP_BATCH_SIZE);
    deleted += count;
    if (count < CLEANUP_BATCH_SIZE) break;
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  }
  return deleted;
}
