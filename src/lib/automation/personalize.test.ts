import { describe, expect, it } from "vitest";
import { personalize, personalizeAboveButton } from "./personalize";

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

  it("measures the way Instagram does: in bytes, and less above a button", () => {
    const name = { username: "asha.kulkarni.photography.pune" };
    const hindi = `{username}, ${"न".repeat(325)}`;
    expect(personalize(hindi, name)).toBe(hindi.replace("{username}", "there"));
    const aboveButton = `{username}, ${"a".repeat(625)}`;
    expect(personalize(aboveButton, name)).toContain(name.username);
    expect(personalizeAboveButton(aboveButton, name)).toBe(aboveButton.replace("{username}", "there"));
  });

  it("keeps the name when leaving it out would not make the message fit either", () => {
    const text = `Hi {username}! ${"a".repeat(700)}`;
    expect(personalizeAboveButton(text, { username: "asha" })).toContain("Hi asha!");
  });
});
