// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SiteAnalyticsRoutes } from "./site-analytics-routes";

const navigation = vi.hoisted(() => ({ pathname: "/login" }));
vi.mock("next/navigation", () => ({ usePathname: () => navigation.pathname }));

let referrer = "";
let calls: unknown[][] = [];

/** What the tag was told last, as Google's script merges it into every event. */
const setCalls = () => calls.filter(([command]) => command === "set").map(([, values]) => values as Record<string, unknown>);
const pageViews = () => calls.filter(([command, name]) => command === "event" && name === "page_view").map(([, , values]) => values as Record<string, unknown>);

beforeEach(() => {
  referrer = "";
  calls = [];
  navigation.pathname = "/login";
  Object.defineProperty(document, "referrer", { configurable: true, get: () => referrer });
  window.gtag = (...args: unknown[]) => { calls.push(args); };
});

afterEach(() => {
  cleanup();
  delete window.gtag;
  delete (document as { referrer?: string }).referrer;
});

describe("SiteAnalyticsRoutes", () => {
  // Left out, Google's script reads the previous address itself, query and all.
  it("names the previous page on the first page view without its query", () => {
    referrer = "https://app.linkar.in/signup?invite=RAWINVITECODE123&next=%2Fautomations#x";
    render(<SiteAnalyticsRoutes enabled />);

    expect(pageViews()).toEqual([expect.objectContaining({ page_path: "/login", page_referrer: "https://app.linkar.in/signup" })]);
    // The events Google sends by itself (scroll, clicks) use what was set.
    expect(setCalls().at(-1)).toMatchObject({ page_referrer: "https://app.linkar.in/signup" });
    expect(JSON.stringify(calls)).not.toMatch(/RAWINVITECODE123|automations/);
  });

  it("says so when there is no previous page or it cannot be read", () => {
    for (const value of ["", "not an address", "about:blank", "android-app://com.example/https/x?code=1"]) {
      cleanup();
      calls = [];
      referrer = value;
      render(<SiteAnalyticsRoutes enabled />);
      expect(pageViews()[0], value).toHaveProperty("page_referrer", "");
      expect(setCalls()[0], value).toHaveProperty("page_referrer", "");
    }
  });

  it("keeps where a visitor came from on another site, and hides ids in our own addresses", () => {
    for (const [from, sent] of [
      ["https://www.google.com/", "https://www.google.com/"],
      ["https://blog.example/post?utm_source=x&token=secret", "https://blog.example/post"],
      ["https://user:pass@blog.example/post", "https://blog.example/post"],
      ["https://linkar.in/data-deletion/status/linkar_delete_abc", "https://linkar.in/data-deletion/status/:code"],
    ]) {
      cleanup();
      calls = [];
      referrer = from;
      render(<SiteAnalyticsRoutes enabled />);
      expect(pageViews()[0].page_referrer, from).toBe(sent);
    }
  });

  it("uses the page before it inside the site from then on", () => {
    referrer = "https://www.google.com/";
    const { rerender } = render(<SiteAnalyticsRoutes enabled />);
    navigation.pathname = "/pricing";
    rerender(<SiteAnalyticsRoutes enabled />);

    expect(pageViews().map((view) => view.page_referrer)).toEqual(["https://www.google.com/", `${window.location.origin}/login`]);
    expect(setCalls().at(-1)).toMatchObject({ page_referrer: `${window.location.origin}/login`, page_path: "/pricing" });
  });

  it("sends nothing where analytics is off", () => {
    referrer = "https://app.linkar.in/signup?invite=RAWINVITECODE123";
    render(<SiteAnalyticsRoutes enabled={false} />);
    expect(calls).toEqual([]);
  });
});
