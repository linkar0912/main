import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearUnmatchedRuns, CLEANUP_BATCH_SIZE, isNightInIndia } from "./run-history-cleanup";

const NIGHT = "2026-12-27T21:00:00.000Z"; // 2:30 in India

/** A store with this many old rows; it notes the day before which each batch deletes. */
function storeWith(rows: number) {
  const asked: string[] = [];
  return {
    asked,
    left: () => rows,
    deleteUnmatchedExecutions: async (beforeIso: string, limit: number) => {
      asked.push(beforeIso);
      const deleted = Math.min(rows, limit);
      rows -= deleted;
      return deleted;
    },
  };
}

async function cleanUp(store: ReturnType<typeof storeWith>, stopping: () => boolean = () => false): Promise<number> {
  const run = clearUnmatchedRuns(store, stopping);
  await vi.advanceTimersByTimeAsync(60_000);
  return run;
}

describe("clearing old rows out of the run history", () => {
  beforeEach(() => { vi.useFakeTimers({ now: new Date(NIGHT) }); });
  afterEach(() => vi.useRealTimers());

  it.each([
    ["2026-12-27T19:29:00.000Z", false], // 0:59 in India
    ["2026-12-27T19:30:00.000Z", true],
    ["2026-12-27T23:29:00.000Z", true],
    ["2026-12-27T23:30:00.000Z", false], // 5:00
    ["2026-12-27T08:00:00.000Z", false],
  ])("counts %s as night in India: %s", (at, night) => {
    expect(isNightInIndia(new Date(at))).toBe(night);
  });

  it("clears everything older than a week, batch by batch", async () => {
    const store = storeWith(2 * CLEANUP_BATCH_SIZE + 1);
    expect(await cleanUp(store)).toBe(2 * CLEANUP_BATCH_SIZE + 1);
    expect(store.asked).toHaveLength(3);
    expect(store.asked[0]).toBe("2026-12-20T21:00:00.000Z");
  });

  it("does nothing by day", async () => {
    vi.setSystemTime("2026-12-27T08:00:00.000Z");
    const store = storeWith(CLEANUP_BATCH_SIZE);
    expect(await cleanUp(store)).toBe(0);
    expect(store.asked).toEqual([]);
  });

  it("stops when the night is over", async () => {
    vi.setSystemTime(Date.parse("2026-12-27T23:30:00.000Z") - 150);
    const store = storeWith(10 * CLEANUP_BATCH_SIZE);
    expect(await cleanUp(store)).toBe(2 * CLEANUP_BATCH_SIZE);
  });

  it("stops when the worker does, and goes on from there afterwards", async () => {
    const store = storeWith(5 * CLEANUP_BATCH_SIZE);
    expect(await cleanUp(store, () => store.asked.length === 2)).toBe(2 * CLEANUP_BATCH_SIZE);
    expect(store.left()).toBe(3 * CLEANUP_BATCH_SIZE);
    expect(await cleanUp(store)).toBe(3 * CLEANUP_BATCH_SIZE);
  });
});
