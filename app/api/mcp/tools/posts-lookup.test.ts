import { describe, expect, it, vi } from "vitest";

import type { FlowDefinition } from "@/src/lib/automation/types";

vi.mock("server-only", () => ({}));

const { captionStart, kindOf, reachOf } = await import("./posts-lookup");

const classic = (mediaIds: string[], ...picked: string[][]): FlowDefinition => ({
  version: 1,
  trigger: { type: "comment", match: "any", keywords: [], mediaIds },
  conditions: picked.map((ids) => ({ type: "media_is", mediaIds: ids })),
  actions: [{ type: "private_reply", text: "Hi" }],
});

describe("where an automation answers comments", () => {
  it.each<[string, FlowDefinition, unknown]>([
    ["every post, when none is picked", classic([]), "every_post"],
    ["the posts of its trigger", classic(["a", "b"]), ["a", "b"]],
    ["the posts of its extra check", classic([], ["a", "b"]), ["a", "b"]],
    ["only the posts that both allow", classic(["a", "b"], ["b", "c"]), ["b"]],
    ["nowhere, when they allow no post together", classic(["a"], ["b"]), []],
    ["not at all, when it answers messages", { version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "Hi" }] }, null],
  ])("%s", (_case, definition, expected) => {
    expect(reachOf({ definition })).toEqual(expected);
  });
});

describe("a post in a few words", () => {
  it("names its kind as people do", () => {
    expect(kindOf({ mediaType: "VIDEO", mediaProductType: "REELS" })).toBe("reel");
    expect(kindOf({ mediaType: "VIDEO", mediaProductType: "FEED" })).toBe("video");
    expect(kindOf({ mediaType: "CAROUSEL_ALBUM", mediaProductType: "FEED" })).toBe("carousel");
    expect(kindOf({ mediaType: "IMAGE" })).toBe("post");
    expect(kindOf({ mediaType: "IMAGE", mediaProductType: "AD" })).toBe("ad");
  });

  it("starts with its caption, on one line and never cut through an emoji", () => {
    expect(captionStart("  Five\n\nlooks ", 40)).toBe("Five looks");
    expect(captionStart(undefined, 40)).toBe("");
    expect(captionStart("Winter 🧣🧤 sale", 10)).toBe("Winter 🧣…");
  });
});
