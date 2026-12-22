// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/** The website with the Facebook switch in either position. */
async function lockups(open: boolean) {
  vi.resetModules();
  vi.doMock("@/src/lib/facebook/availability", () => ({ FACEBOOK_PAGES_OPEN: open, canUseFacebookPages: () => open }));
  return (await import("./trust-lockups")).TrustLockups;
}

const lines = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("li"), (item) => Array.from(item.querySelectorAll("span > span"), (line) => line.textContent).join(" "));

describe("TrustLockups", () => {
  afterEach(() => {
    cleanup();
    vi.doUnmock("@/src/lib/facebook/availability");
    vi.resetModules();
  });

  it("says what Meta approved, in words, without its logo, its paid badge or a typed-in figure", async () => {
    const TrustLockups = await lockups(false);
    const { container } = render(<TrustLockups />);

    expect(lines(container)).toEqual(["Official Instagram API", "Instagram access approved by Meta", "Free to start no card needed"]);
    expect(container.textContent).not.toMatch(/verified|partner|\d/i);
    expect(container.querySelector('[data-mark="meta"]')).toBeNull();
  });

  it("claims no approval on Facebook Page guides until Meta has given it", async () => {
    const Waiting = await lockups(false);
    const waiting = render(<Waiting channel="facebook" />);
    expect(lines(waiting.container)).toEqual(["Free to start no card needed"]);
    cleanup();

    const Approved = await lockups(true);
    const approved = render(<Approved channel="facebook" />);
    expect(lines(approved.container)).toEqual(["Facebook access approved by Meta", "Free to start no card needed"]);
  });
});
