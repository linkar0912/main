import { describe, expect, it } from "vitest";
import { cutText } from "./cut-text";

const isWhole = (text: string) => text === Buffer.from(text, "utf8").toString("utf8");

describe("cutText", () => {
  it("leaves a text that fits alone", () => {
    expect(cutText("Hello 👋", 8)).toBe("Hello 👋");
    expect(cutText("", 5)).toBe("");
  });

  it("cuts ordinary text at the limit", () => {
    expect(cutText("Sent you a DM", 8)).toBe("Sent you");
  });

  it.each([
    ["an emoji", `${"a".repeat(159)}🎉 done`, "a".repeat(159)],
    ["a family", `${"a".repeat(158)}👨‍👩‍👧‍👦 done`, "a".repeat(158)],
    ["a flag", `${"a".repeat(159)}🇮🇳 done`, "a".repeat(159)],
    ["a skin tone", `${"a".repeat(157)}👍🏽 done`, "a".repeat(157)],
    ["a Hindi letter with its vowel", `${"a".repeat(159)}कि done`, "a".repeat(159)],
  ])("never cuts through %s", (_name, text, expected) => {
    expect(cutText(text, 160)).toBe(expected);
    expect(isWhole(cutText(text, 160))).toBe(true);
  });

  it("still returns valid text for one endless character", () => {
    const stacked = `👍${"\u{1F3FD}".repeat(200)}`;
    const cut = cutText(stacked, 11);
    expect(cut.length).toBeGreaterThan(0);
    expect(cut.length).toBeLessThanOrEqual(11);
    expect(isWhole(cut)).toBe(true);
  });
});
