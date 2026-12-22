import { MetaApiError } from "../meta/client";

const MIN_SPREAD_MS = 60_000;
const MAX_SPREAD_MS = 30 * 60_000;

/**
 * The wait plus a random share of it on top, so sends held back until the same
 * moment (quiet hours end, a new hourly window) go out one after another
 * instead of all at once: up to a quarter of the wait, at least a minute and
 * at most half an hour. `latestMs` is the longest wait that still helps, such
 * as the end of the person's 24-hour window; the spread stays inside it.
 */
export function spreadWait(waitMs: number, latestMs = Infinity, random: () => number = Math.random): number {
  const wait = Math.max(1_000, Math.ceil(waitMs));
  const spread = Math.min(Math.max(MIN_SPREAD_MS, wait / 4), MAX_SPREAD_MS, Math.max(0, latestMs - wait));
  return wait + Math.floor(random() * spread);
}

/**
 * A send that must wait rather than fail: the workspace's quiet hours are
 * active, or the account's own per-hour send window is full. It keeps the
 * retryable-429 contract every existing catch already honours (release the
 * claim, rethrow), but the worker moves the job to the delayed set until
 * `delayMs` has passed instead of spending one of its few BullMQ attempts -
 * a two- or three-attempt budget would otherwise be gone long before an
 * eight-hour quiet window or a one-hour rate window ends.
 */
export class SendDeferredError extends MetaApiError {
  readonly delayMs: number;

  constructor(message: string, delayMs: number, random: () => number = Math.random, latestMs = Infinity) {
    super(message, 429, true, true);
    this.name = "SendDeferredError";
    this.delayMs = spreadWait(delayMs, latestMs, random);
  }
}

/** Finds a deferral even when a runner wrapped it (RetryableAutomationError keeps it as `cause`). */
export function findSendDeferral(error: unknown): SendDeferredError | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (current instanceof SendDeferredError) return current;
    current = current instanceof Error ? current.cause : undefined;
  }
  return null;
}
