import { describe, expect, it } from "vitest";
import type { BroadcastPreview } from "@/src/lib/automation/broadcast-start";
import { broadcastBlocked, broadcastFacts } from "./broadcast-check";

const now = new Date("2026-12-20T06:00:00.000Z");
const preview: BroadcastPreview = {
  startsLater: false, startsAt: now.toISOString(), people: 64, maximum: 500, willMessage: 64,
  accounts: [{ instagramAccountId: "ig_1", people: 64 }], outOfTime: 0,
  endsAt: now.toISOString(), heldByQuietHours: false, messagesLeft: 5_000, messagesLimit: 10_000, broadcastsLeft: 9, broadcastsLimit: 10,
};
const facts = (change: Partial<BroadcastPreview>, askedFor: Date | null = null) => {
  const { facts: said, warnings } = broadcastFacts({ ...preview, ...change }, askedFor, now);
  return { facts: said.join(" "), warnings: warnings.join(" ") };
};

describe("what a customer reads before confirming a broadcast", () => {
  it("has nothing to warn about when plenty is left", () => {
    expect(facts({})).toEqual({
      facts: "64 people can get it right now. It uses 64 of the 5,000 messages you have left this month. You have 9 of 10 broadcasts left this month. One is used only if somebody gets the message.",
      warnings: "",
    });
  });

  it("warns when little or nothing is left for automatic replies", () => {
    expect(facts({ messagesLeft: 900 }).warnings).toBe("Only 836 messages would be left for your automatic replies until 1 January.");
    expect(facts({ messagesLeft: 64 }).warnings).toBe("This uses up every message you have left. Your automatic replies then stop until 1 January, unless you upgrade.");
    expect(facts({ people: 340, willMessage: 120, messagesLeft: 120 }).warnings)
      .toBe("Your messages reach only 120 of these 340 people. This uses up every message you have left. Your automatic replies then stop until 1 January, unless you upgrade.");
  });

  it("says nothing about limits a plan does not have", () => {
    expect(facts({ messagesLeft: null, messagesLimit: null, broadcastsLeft: null, broadcastsLimit: null })).toEqual({ facts: "64 people can get it right now.", warnings: "" });
  });

  it("says that one broadcast reaches 500 people, how long that takes and who misses it", () => {
    const said = facts({ people: 740, willMessage: 446, outOfTime: 54, heldByQuietHours: true, endsAt: new Date(now.getTime() + 12.8 * 60 * 60_000).toISOString() });
    expect(said.facts).toContain("740 people can get it. One broadcast reaches the 500 who wrote to you most recently.");
    expect(said.facts).toContain("Messages go out one at a time and wait during your quiet hours, so it takes about 13 hours.");
    expect(said.warnings).toBe("54 people would miss it: Instagram allows a message only within 24 hours of theirs, and that ends before their turn because your quiet hours come in between.");
  });

  it("explains a start that quiet hours moved", () => {
    const startsAt = new Date(now.getTime() + 3 * 60 * 60_000).toISOString();
    expect(facts({ startsLater: true, startsAt, endsAt: startsAt }).facts).toMatch(/^Your quiet hours are on then, so it starts on 20 December.*\. Its people are chosen when it starts/);
    expect(facts({ startsLater: true, startsAt, endsAt: startsAt }, new Date(startsAt)).facts).toMatch(/^It starts on 20 December/);
  });

  it("only blocks a send that cannot reach anyone", () => {
    expect(broadcastBlocked(preview, now)).toBeNull();
    expect(broadcastBlocked(null, now)).toBeNull();
    expect(broadcastBlocked({ ...preview, people: 0, willMessage: 0 }, now)).toMatch(/no one to send it to right now/);
    expect(broadcastBlocked({ ...preview, people: 0, willMessage: 0, startsLater: true }, now)).toBeNull();
    expect(broadcastBlocked({ ...preview, messagesLeft: 0, willMessage: 0 }, now)).toMatch(/no messages left this month/);
    expect(broadcastBlocked({ ...preview, broadcastsLeft: 0 }, now)).toBe("You have used all 10 broadcasts of this month. You can send the next one from 1 January.");
  });
});
