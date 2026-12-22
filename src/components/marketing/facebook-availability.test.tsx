// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

const WAITING = "Facebook Pages are waiting for Meta’s approval, so a new Page cannot be connected yet.";

/** The public site built with the Facebook switch in one position. */
async function site(open: boolean) {
  vi.resetModules();
  vi.doMock("@/src/lib/facebook/availability", () => ({ FACEBOOK_PAGES_OPEN: open, canUseFacebookPages: () => open }));
  const [seo, guide, marketing, pricing, footer, home, llms, sitemap, structured] = await Promise.all([
    import("@/src/content/seo"),
    import("./seo/seo-page"),
    import("./marketing-page"),
    import("./pricing-page"),
    import("./marketing-footer"),
    import("@/app/page"),
    import("@/app/llms.txt/route"),
    import("@/app/features/sitemap"),
    import("@/src/lib/seo-pages"),
  ]);
  return { seo, guide, marketing, pricing, footer, home, llms, sitemap, structured };
}

/** Everything a visitor reads on a page, without the footer that repeats on each. */
function mainText(node: React.ReactElement): string {
  const { container, unmount } = render(node);
  const main = container.querySelector("main") ?? container;
  main.querySelectorAll("script").forEach((script) => script.remove());
  const text = main.textContent ?? "";
  unmount();
  return text;
}

describe("Facebook Pages on the public site", () => {
  let closed: Awaited<ReturnType<typeof site>>;
  let open: Awaited<ReturnType<typeof site>>;

  beforeAll(async () => {
    closed = await site(false);
    open = await site(true);
    vi.doUnmock("@/src/lib/facebook/availability");
    vi.resetModules();
  }, 60_000);

  beforeEach(() => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => { callback(performance.now()); return 1; }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("says on every page that offers them that Pages wait for Meta's approval", async () => {
    const { seo, guide, marketing, pricing, footer, home, llms, structured } = closed;
    const facebookGuides = seo.seoPages.filter((page) => page.topic === "facebook");
    expect(facebookGuides.length).toBeGreaterThan(0);

    for (const page of facebookGuides) {
      // Before the button, so nobody signs up for something they cannot use.
      const { container, unmount } = render(<guide.SeoLandingPage page={page} />);
      const hero = container.querySelector("[data-hero]")!;
      expect(hero.textContent, page.slug).toContain(WAITING);
      expect(hero.textContent!.indexOf(WAITING)).toBeLessThan(hero.textContent!.indexOf("Create your first reply"));
      unmount();
    }
    for (const collection of ["features", "templates"] as const) {
      expect(mainText(<guide.SeoCollectionPage collection={collection} />), collection).toContain(WAITING);
    }
    expect(mainText(<pricing.PricingPage />)).toContain(WAITING);
    const homepage = mainText(<marketing.MarketingPage />);
    expect(homepage).toContain("Waiting for Meta’s approval");
    expect(homepage).toContain("Meta has not approved this yet, so a new Page cannot be connected.");
    expect(render(<footer.MarketingFooter />).container.textContent).toContain(WAITING);

    // What search engines and AI answers quote.
    expect(String((await home.generateMetadata()).description)).not.toMatch(/facebook/i);
    const software = structured.homeStructuredData("Home", "Description").find((node) => node["@type"] === "SoftwareApplication") as { featureList: string[] };
    expect(software.featureList.join(" ")).not.toMatch(/facebook/i);
    const summary = await llms.GET().text();
    expect(summary).toContain(WAITING);
    for (const page of facebookGuides) {
      expect(summary.split("\n").find((line) => line.startsWith(`- [${page.label}](`)), page.slug).toContain(WAITING);
      if (page.collection === "templates") expect(seo.seoRecipeMarkdown(page)).toContain(WAITING);
    }
  });

  it("offers them again everywhere once the switch is on", async () => {
    const { seo, guide, marketing, pricing, footer, home, llms, structured } = open;
    const waiting = /waiting for Meta|not approved/i;

    for (const page of seo.seoPages.filter((candidate) => candidate.topic === "facebook")) {
      expect(mainText(<guide.SeoLandingPage page={page} />), page.slug).not.toMatch(waiting);
    }
    for (const collection of ["features", "solutions", "templates"] as const) {
      expect(mainText(<guide.SeoCollectionPage collection={collection} />), collection).not.toMatch(waiting);
    }
    expect(mainText(<pricing.PricingPage />)).toMatch(/1 Instagram account and 1 Facebook Page\./);
    const homepage = mainText(<marketing.MarketingPage />);
    expect(homepage).not.toMatch(waiting);
    expect(homepage).toContain("Connect Instagram or Facebook");
    expect(render(<footer.MarketingFooter />).container.textContent).not.toMatch(waiting);
    const description = String((await home.generateMetadata()).description);
    expect(description).toContain("Facebook Pages");
    expect(description.length).toBeLessThanOrEqual(160);
    const software = structured.homeStructuredData("Home", "Description").find((node) => node["@type"] === "SoftwareApplication") as { featureList: string[] };
    expect(software.featureList.join(" ")).toMatch(/Facebook Page/);
    expect(await llms.GET().text()).not.toMatch(waiting);
  });

  it("keeps every guide at its address whichever way the switch points", () => {
    const addresses = closed.sitemap.default().map((entry) => entry.url);
    expect(addresses).toContain("https://linkar.in/features/facebook-comment-auto-reply");
    expect(open.sitemap.default().map((entry) => entry.url)).toEqual(addresses);
    expect(open.seo.seoPages.map(open.seo.seoPagePath)).toEqual(closed.seo.seoPages.map(closed.seo.seoPagePath));
  });
});
