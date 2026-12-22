import { describe, expect, it } from "vitest";
import { canUseFacebookPages } from "./availability";

describe("canUseFacebookPages", () => {
  it("offers Pages to nobody new while Meta has not approved them", () => {
    expect(canUseFacebookPages({}, false)).toBe(false);
    expect(canUseFacebookPages({ hasPage: false, isPlatformOwner: false }, false)).toBe(false);
  });

  it("keeps Pages for a workspace that has one, and for Linkar's owner", () => {
    expect(canUseFacebookPages({ hasPage: true }, false)).toBe(true);
    expect(canUseFacebookPages({ isPlatformOwner: true }, false)).toBe(true);
  });

  it("offers Pages to everybody once they are open", () => {
    expect(canUseFacebookPages({}, true)).toBe(true);
  });
});
