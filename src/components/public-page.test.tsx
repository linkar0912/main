// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import HomePage, { generateMetadata } from "@/app/page";
import { FACEBOOK_PAGES_OPEN } from "@/src/lib/facebook/availability";
import { PublicPage } from "./public-page";

describe("PublicPage", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      callback(performance.now());
      return 1;
    }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("uses the Linkar marketing header and compact footer around policy content", () => {
    render(<PublicPage currentPath="/privacy" title="Privacy" intro="How Linkar handles your data."><p>Policy content</p></PublicPage>);

    const header = screen.getByRole("banner");
    expect(header).toBeTruthy();
    expect(within(header).getByRole("link", { name: "Linkar home" })).toBeTruthy();
    expect(screen.getByRole("article", { name: "Privacy content" })).toBeTruthy();
    expect(screen.getByRole("contentinfo").getAttribute("data-compact")).toBe("true");
  });

  it("opens the document on its effective date above the title", () => {
    render(<PublicPage currentPath="/privacy" title="Privacy" intro="How Linkar handles your data." effectiveDate="1 January 2027"><p>Policy content</p></PublicPage>);

    expect(screen.getByText("Effective date: 1 January 2027")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Privacy" })).toBeTruthy();
  });

  it("dates only policy documents, not the support and contact pages", () => {
    render(<PublicPage title="Support" intro="How to reach us."><p>Support content</p></PublicPage>);

    expect(screen.queryByText(/Effective date/)).toBeNull();
    expect(screen.getByText("Need a hand? Email us")).toBeTruthy();
  });

  it("links the three legal documents and identifies the current one", () => {
    render(<PublicPage currentPath="/privacy" title="Privacy" intro="How Linkar handles your data."><p>Policy content</p></PublicPage>);

    const navigation = within(screen.getByRole("navigation", { name: "Legal documents" }));
    expect(navigation.getByRole("link", { name: "Privacy policy" }).getAttribute("aria-current")).toBe("page");
    expect(navigation.getByRole("link", { name: "Terms of service" }).getAttribute("href")).toBe("/terms");
    expect(navigation.getByRole("link", { name: "Data deletion" }).getAttribute("href")).toBe("/data-deletion");
  });

  it("names both channels on the page, and in search results only what Meta has approved", async () => {
    const metadata = await generateMetadata();
    const page = render(<HomePage />);
    const publicMain = page.container.querySelector("main");

    expect(publicMain).not.toBeNull();
    expect(publicMain?.textContent ?? "").toMatch(/instagram/i);
    expect(publicMain?.textContent ?? "").toMatch(/facebook/i);
    expect(`${metadata.title} ${metadata.description}`).toMatch(/instagram/i);
    expect(/facebook/i.test(`${metadata.title} ${metadata.description}`)).toBe(FACEBOOK_PAGES_OPEN);
  });
});
