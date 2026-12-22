import { describe, expect, it } from "vitest";
import { personalize } from "./personalize";

describe("personalize", () => {
  it("fills in what is known and leaves the rest as written", () => {
    expect(personalize("Hi {username}, about {keyword} {typo}", { username: "asha", keyword: undefined }))
      .toBe("Hi asha, about {keyword} {typo}");
  });

  it("never makes a message that fits too long to send", () => {
    const text = `Hi {username}! ${"a".repeat(985)}`;
    expect(text.length).toBeLessThanOrEqual(1_000);
    expect(personalize(text, { username: "asha" })).toContain("Hi asha!");
    expect(personalize(text, { username: "asha.kulkarni.photography.pune" })).toBe(text.replace("{username}", "there"));
  });
});
