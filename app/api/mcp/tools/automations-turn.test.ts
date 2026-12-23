import { describe, expect, it, vi } from "vitest";

import { inTurnOrder } from "@/src/lib/automation/turn-order";
import type { AutomationRecord } from "@/src/lib/repository";
import { BLANK_CAMPAIGN } from "./automations-change";

vi.mock("server-only", () => ({}));

const { turnFor } = await import("./automations-turn");

/** A campaign on these posts, with these words. */
function campaign(name: string, posts: "every_post" | "next_post" | string[], keywords: string[], priority = 0): AutomationRecord {
  const source = posts === "every_post" ? "all_media" : posts === "next_post" ? "next_media" : "specific_media";
  return {
    id: name, workspaceId: "w", provider: "INSTAGRAM", name, status: "ACTIVE", version: 1, priority, createdAt: "", updatedAt: "",
    definition: { ...BLANK_CAMPAIGN, trigger: { ...BLANK_CAMPAIGN.trigger, source, mediaIds: Array.isArray(posts) ? posts : [], match: keywords.length > 0 ? "keyword" : "any", keywords } },
  };
}

/** Who answers, as the engine orders them, once the new one has the priority it was given. */
function first(mine: AutomationRecord, others: AutomationRecord[]): string {
  const all = [...others, { ...mine, priority: turnFor(mine, others).priority }].sort((a, b) => (a.name < b.name ? -1 : 1));
  return inTurnOrder(all)[0]!.name;
}

describe("whose turn it is", () => {
  const everywhere = campaign("A everywhere", "every_post", ["link"]);

  it("one for certain posts goes before one for every post, whatever they are called", () => {
    const mine = campaign("Z reel", ["r1"], ["link"]);
    expect(turnFor(mine, [everywhere])).toEqual({ priority: 1, note: expect.stringMatching(/^Its priority is 1, so that it goes before “A everywhere”\. Only one/) });
    expect(first(mine, [everywhere])).toBe("Z reel");
    expect(first(campaign("Z next", "next_post", ["link"]), [everywhere])).toBe("Z next");
    // One that has its turn already keeps the priority it has.
    expect(turnFor({ ...mine, priority: 7 }, [everywhere])).toEqual({ priority: 7 });
  });

  it("one for every post leaves the others their turn", () => {
    const [reel, other] = [campaign("Z reel", ["r1"], ["link"]), campaign("Z other", ["r2"], ["link"], -3)];
    expect(turnFor(everywhere, [reel, other])).toEqual({ priority: -4, note: expect.stringContaining("so that “Z other” still goes first") });
    expect(first(everywhere, [reel])).toBe("Z reel");
  });

  it("one with words goes before one for every comment, on the same posts", () => {
    const [words, all] = [campaign("Z words", ["r1"], ["link"]), campaign("A all", ["r1"], [])];
    expect(first(words, [all])).toBe("Z words");
    expect(first(all, [words])).toBe("Z words");
    // Certain posts count more than certain words.
    expect(first(all, [everywhere])).toBe("A all");
    expect(first(everywhere, [campaign("Z all", ["r1"], [])])).toBe("Z all");
  });

  it("of two for the same comments, the one asked for last goes first", () => {
    expect(first(campaign("Z new", ["r1", "r2"], ["price", "Link"]), [campaign("A old", ["r1"], ["link"], 4)])).toBe("Z new");
    expect(first(campaign("Z new", "next_post", []), [campaign("A old", "next_post", [])])).toBe("Z new");
  });

  it("nothing changes when they never fit the same comment", () => {
    const mine = campaign("Z reel", ["r1"], ["link"]);
    for (const other of [campaign("A", ["r2"], ["link"], 9), campaign("A", ["r1"], ["price"], 9), campaign("A", "next_post", ["link"], 9)]) {
      expect(turnFor(mine, [other])).toEqual({ priority: 0 });
    }
    const messages: AutomationRecord = { ...mine, name: "A", priority: 9, definition: { version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "Hi" }] } };
    expect(turnFor(mine, [messages])).toEqual({ priority: 0 });
  });

  it("says so when there is no room", () => {
    const mine = campaign("Z reel", ["r1"], ["link"]);
    expect(turnFor(mine, [{ ...everywhere, priority: 100 }])).toEqual({ priority: 100, note: expect.stringContaining("“A everywhere” may answer instead") });
    expect(turnFor(everywhere, [{ ...mine, priority: -100 }])).toEqual({ priority: -100, note: expect.stringContaining("may answer instead of “Z reel”") });
    // The ones that are there keep their order: one with words stays before one for every comment.
    const [all, words] = [campaign("A all", "every_post", [], 5), campaign("B words", ["r1"], ["link"], 2)];
    expect(turnFor(campaign("Z", ["r1"], []), [all, words])).toEqual({ priority: 1, note: expect.stringContaining("“A all” may answer instead") });
  });
});
