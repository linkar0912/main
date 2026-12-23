import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AT_ONCE, inTurn } from "./at-once";

/** Work that ends when it is told to, and how much of it is going on. */
function bench() {
  const going: { person: string; end: (error?: Error) => void }[] = [];
  const work = (person: string) => inTurn(person, () => new Promise<string>((resolve, reject) => {
    const mine = { person, end: (error?: Error) => { going.splice(going.indexOf(mine), 1); if (error) reject(error); else resolve(person); } };
    going.push(mine);
  }));
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const of = (person: string) => going.filter((one) => one.person === person).length;
  return { going, work, settle, of };
}

describe("calls at the same moment", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("run a few at a time for one person, and all of them in the end", async () => {
    const { going, work, settle, of } = bench();
    const calls = Array.from({ length: 10 }, () => work("mira"));
    let most = 0;
    for (let round = 0; round < 10; round += 1) {
      await settle();
      most = Math.max(most, of("mira"));
      going[0]!.end();
    }
    expect(most).toBe(AT_ONCE.perPerson);
    expect(await Promise.all(calls)).toEqual(Array(10).fill({ done: "mira" }));
  });

  it("leave room for others, up to the limit for all", async () => {
    const { going, work, settle, of } = bench();
    const calls = ["mira", "mira", "mira", "mira", "mira", "mira", "ravi", "ravi", "ravi", "ravi", "asha"].map(work);
    await settle();
    expect([of("mira"), of("ravi"), of("asha")]).toEqual([4, 4, 0]);
    // Whoever has room is next, not whoever waits longest.
    going.find(({ person }) => person === "ravi")!.end();
    await settle();
    expect([of("mira"), of("ravi"), of("asha")]).toEqual([4, 3, 1]);
    while (going.length > 0) { going[0]!.end(); await settle(); }
    expect(await Promise.all(calls)).not.toContain(null);
  });

  it("give their place back when they fail", async () => {
    const { going, work, settle } = bench();
    const failing = Array.from({ length: 4 }, () => work("mira").catch((error: Error) => error.message));
    await settle();
    [...going].forEach(({ end }) => end(new Error("broken")));
    expect(await Promise.all(failing)).toEqual(Array(4).fill("broken"));
    const after = work("mira");
    await settle();
    going[0]!.end();
    expect(await after).toEqual({ done: "mira" });
  });

  it("are not done at all when too many wait already or the wait gets too long", async () => {
    const { going, work, settle, of } = bench();
    const calls = Array.from({ length: AT_ONCE.perPerson + AT_ONCE.waitingPerPerson }, () => work("mira"));
    expect(await work("mira")).toBeNull();
    await vi.advanceTimersByTimeAsync(AT_ONCE.longestWaitMs);
    expect(of("mira")).toBe(AT_ONCE.perPerson);
    while (going.length > 0) { going[0]!.end(); await settle(); }
    const answers = await Promise.all(calls);
    expect(answers.filter((one) => one === null)).toHaveLength(AT_ONCE.waitingPerPerson);
    expect(answers.filter((one) => one !== null)).toHaveLength(AT_ONCE.perPerson);
  });
});
