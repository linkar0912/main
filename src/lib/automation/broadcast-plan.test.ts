import { describe, expect, it } from "vitest";
import { MESSAGING_WINDOW_MS } from "../messaging-window";
import { isOverdue, planBroadcastSends } from "./broadcast-plan";

const HOUR = 60 * 60_000;
const INTERVAL = Math.ceil(HOUR / 175);
const QUIET = { startHour: 22, endHour: 8, timezone: "Asia/Kolkata" };
/** 23 December 2026, at this hour in India. */
const ist = (hour: number, minute = 0, day = 23) => Date.UTC(2026, 11, day, hour, minute) - 5.5 * HOUR;

/** `count` people who wrote evenly over the 24 hours before `startMs`, soonest-expiring first. */
function peopleOverADay(count: number, startMs: number) {
  return Array.from({ length: count }, (_, index) => ({
    instagramAccountId: "ig_1",
    lastInboundAt: new Date(startMs - MESSAGING_WINDOW_MS + ((index + 1) * MESSAGING_WINDOW_MS) / count).toISOString(),
  }));
}

describe("planning when each person gets a broadcast", () => {
  it("sends one message per account at the given pace", () => {
    const plan = planBroadcastSends(
      [{ instagramAccountId: "a" }, { instagramAccountId: "b" }, { instagramAccountId: "a" }],
      { startAtMs: 1_000, intervalMs: 20_000, quietHours: null },
    );
    expect(plan).toEqual({ sendAtMs: [1_000, 1_000, 21_000], outOfTime: 0, endsAtMs: 21_000, heldByQuietHours: false });
  });

  it("reaches everyone when those about to run out of time go first", () => {
    const startMs = ist(12);
    const people = peopleOverADay(500, startMs);
    const soonestFirst = planBroadcastSends(people, { startAtMs: startMs, intervalMs: INTERVAL, quietHours: null });
    const newestFirst = planBroadcastSends([...people].reverse(), { startAtMs: startMs, intervalMs: INTERVAL, quietHours: null });

    expect(soonestFirst.outOfTime).toBeLessThanOrEqual(1);
    expect(newestFirst.outOfTime).toBeGreaterThan(40);
  });

  it("goes on at the same pace after quiet hours instead of sending everyone at once", () => {
    const startMs = ist(21);
    const people = peopleOverADay(500, startMs);
    const plan = planBroadcastSends(people, { startAtMs: startMs, intervalMs: INTERVAL, quietHours: QUIET });

    const sent = people.map((person, index) => ({ person, at: plan.sendAtMs[index]! }))
      .filter(({ person, at }) => at < Date.parse(person.lastInboundAt) + MESSAGING_WINDOW_MS);
    expect(sent.length).toBe(500 - plan.outOfTime);
    expect(plan.heldByQuietHours).toBe(true);
    // An hour before quiet hours fits 175 people, and nobody is planned inside them.
    expect(sent.filter(({ at }) => at < ist(22)).length).toBe(175);
    expect(sent.filter(({ at }) => at >= ist(22) && at < ist(8, 0, 24))).toEqual([]);
    const morning = sent.filter(({ at }) => at >= ist(8, 0, 24)).map(({ at }) => at);
    expect(Math.min(...morning.slice(1).map((at, index) => at - morning[index]!))).toBeGreaterThanOrEqual(INTERVAL);
    // Only those whose 24 hours end during the night are lost.
    expect(plan.outOfTime).toBeLessThan(75);
    expect(plan.outOfTime).toBeGreaterThan(0);
  });

  it("does not let people who are out of time use up a turn", () => {
    const startMs = ist(12);
    const gone = new Date(startMs - MESSAGING_WINDOW_MS - 1).toISOString();
    const plan = planBroadcastSends(
      [{ instagramAccountId: "a", lastInboundAt: gone }, { instagramAccountId: "a", lastInboundAt: gone }, { instagramAccountId: "a" }],
      { startAtMs: startMs, intervalMs: INTERVAL, quietHours: null },
    );
    expect(plan).toEqual({ sendAtMs: [startMs, startMs, startMs], outOfTime: 2, endsAtMs: startMs, heldByQuietHours: false });
  });
});

describe("deciding that a broadcast is too late to start", () => {
  it("counts only time in which it could have been sent", () => {
    const limit = 3 * HOUR;
    expect(isOverdue(ist(10), ist(12, 59), limit, null)).toBe(false);
    expect(isOverdue(ist(10), ist(13, 1), limit, null)).toBe(true);
    // Due a minute before quiet hours: at 8 the next morning it has waited one minute.
    expect(isOverdue(ist(21, 59), ist(8, 0, 24), limit, QUIET)).toBe(false);
    expect(isOverdue(ist(21, 59), ist(11, 30, 24), limit, QUIET)).toBe(true);
    // Days later it stays too late, also right after quiet hours.
    expect(isOverdue(ist(21, 59), ist(8, 1, 26), limit, QUIET)).toBe(true);
  });
});
