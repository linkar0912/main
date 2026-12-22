import type { BroadcastRecipient } from "../broadcast-store";
import { isQuietNow, MESSAGING_WINDOW_MS, msUntilQuietEnd } from "../messaging-window";
import type { MessagingWindow } from "../repository";

export type BroadcastPlan = {
  /** When each person's turn comes, in the order the people were given. */
  sendAtMs: number[];
  /** People whose 24 hours end before their turn, so they get nothing. */
  outOfTime: number;
  /** When the last message goes out. */
  endsAtMs: number;
  /** Quiet hours begin before everyone has had their turn. */
  heldByQuietHours: boolean;
};

/**
 * One message per Instagram account every `intervalMs`, stepping over quiet
 * hours instead of piling everyone up at the end of them. People are given
 * soonest-expiring first; someone whose 24 hours end before their turn does
 * not hold up the others.
 */
export function planBroadcastSends(
  people: readonly Pick<BroadcastRecipient, "instagramAccountId" | "lastInboundAt">[],
  options: { startAtMs: number; intervalMs: number; quietHours: MessagingWindow | null },
): BroadcastPlan {
  const { startAtMs, intervalMs, quietHours } = options;
  const afterQuietHours = (atMs: number) =>
    quietHours ? atMs + msUntilQuietEnd(new Date(atMs), quietHours) : atMs;
  const firstTurnMs = afterQuietHours(startAtMs);
  const nextTurnMs = new Map<string, number>();
  let outOfTime = 0;
  let endsAtMs = firstTurnMs;
  let heldByQuietHours = false;
  const sendAtMs = people.map((person) => {
    const pacedMs = nextTurnMs.get(person.instagramAccountId);
    const turnMs = pacedMs === undefined ? firstTurnMs : afterQuietHours(pacedMs);
    if (pacedMs !== undefined && turnMs > pacedMs) heldByQuietHours = true;
    const lastInboundMs = person.lastInboundAt ? Date.parse(person.lastInboundAt) : Number.NaN;
    if (Number.isFinite(lastInboundMs) && turnMs >= lastInboundMs + MESSAGING_WINDOW_MS) {
      outOfTime += 1;
      return turnMs;
    }
    nextTurnMs.set(person.instagramAccountId, turnMs + intervalMs);
    endsAtMs = Math.max(endsAtMs, turnMs);
    return turnMs;
  });
  return { sendAtMs, outOfTime, endsAtMs, heldByQuietHours };
}

/**
 * Whether more than `limitMs` have passed since `fromMs`, not counting quiet
 * hours: time in which a message could have gone out but did not.
 */
export function isOverdue(fromMs: number, nowMs: number, limitMs: number, quietHours: MessagingWindow | null): boolean {
  if (nowMs - fromMs <= limitMs) return false;
  if (!quietHours) return true;
  const stepMs = 60_000;
  let awakeMs = 0;
  for (let atMs = fromMs; atMs < nowMs; atMs += stepMs) {
    if (isQuietNow(new Date(atMs), quietHours)) continue;
    awakeMs += stepMs;
    if (awakeMs > limitMs) return true;
  }
  return false;
}
