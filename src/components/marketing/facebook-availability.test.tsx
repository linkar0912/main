// @vitest-environment jsdom
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

const WAITING = "Facebook Pages are waiting for Meta’s approval, so a new Page cannot be connected yet.";

/** These tests draw whole pages, which takes longer than the usual five seconds on a busy machine. */
const WHOLE_PAGES_MS = 60_000;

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
  }, WHOLE_PAGES_MS);

  beforeEach(() => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => { callback(performance.now()); return 1; }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("says in every Facebook guide, before its button, that Pages wait for Meta's approval", () => {
    const { seo, guide } = closed;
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
  }, WHOLE_PAGES_MS);

  it("says so on every other page that offers them", () => {
    const { guide, marketing, pricing, footer } = closed;
    for (const collection of ["features", "templates"] as const) {
      expect(mainText(<guide.SeoCollectionPage collection={collection} />), collection).toContain(WAITING);
    }
    expect(mainText(<pricing.PricingPage />)).toContain(WAITING);
    const homepage = mainText(<marketing.MarketingPage />);
    expect(homepage).toContain("Waiting for Meta’s approval");
    expect(homepage).toContain("Meta has not approved this yet, so a new Page cannot be connected.");
    expect(render(<footer.MarketingFooter />).container.textContent).toContain(WAITING);
  }, WHOLE_PAGES_MS);

  it("tells search engines and AI answers the same", async () => {
    const { seo, home, llms, structured } = closed;
    const facebookGuides = seo.seoPages.filter((page) => page.topic === "facebook");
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

  it("finds a plan for Instagram alone while Pages wait, and for both once the switch is on", () => {
    const finderOf = ({ pricing }: Awaited<ReturnType<typeof site>>) =>
      within(within(render(<pricing.PricingPage />).container).getByRole("region", { name: "Find your plan" }));

    const waiting = finderOf(closed);
    expect(waiting.queryByRole("button", { name: /Facebook/ })).toBeNull();
    fireEvent.click(waiting.getByRole("button", { name: /Instagram comments/ }));
    fireEvent.click(waiting.getByRole("button", { name: /Next step/ }));
    expect(waiting.getByRole("heading", { name: "How many Instagram accounts do you run?" })).toBeTruthy();
    for (const answer of [/^Two\b/, /Under 1,000/, /Just me/]) {
      expect(waiting.queryByText(/Facebook/)).toBeNull();
      fireEvent.click(waiting.getByRole("button", { name: answer }));
      fireEvent.click(waiting.getByRole("button", { name: /Next step|See my plan/ }));
    }
    expect(waiting.getByText("20 automations across 2 Instagram accounts")).toBeTruthy();
    cleanup();

    const both = finderOf(open);
    // Facebook support is public comment replies only: no Messenger, no inbox hand-off.
    expect(both.queryByText(/Messenger/)).toBeNull();
    fireEvent.click(both.getByRole("button", { name: /Facebook Page comments/ }));
    expect(both.getByText("Commented on your Page post")).toBeTruthy();
    expect(both.queryByText(/inbox/i)).toBeNull();
    fireEvent.click(both.getByRole("button", { name: /Next step/ }));
    expect(both.getByRole("heading", { name: "How many Facebook Pages do you run?" })).toBeTruthy();
    for (const answer of [/^Two\b/, /Under 1,000/, /Just me/]) {
      fireEvent.click(both.getByRole("button", { name: answer }));
      fireEvent.click(both.getByRole("button", { name: /Next step|See my plan/ }));
    }
    expect(both.getByText("20 automations across 2 Instagram accounts and 2 Facebook Pages")).toBeTruthy();
  }, WHOLE_PAGES_MS);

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
  }, WHOLE_PAGES_MS);

  it("keeps every guide at its address whichever way the switch points", () => {
    const addresses = closed.sitemap.default().map((entry) => entry.url);
    expect(addresses).toContain("https://linkar.in/features/facebook-comment-auto-reply");
    expect(open.sitemap.default().map((entry) => entry.url)).toEqual(addresses);
    expect(open.seo.seoPages.map(open.seo.seoPagePath)).toEqual(closed.seo.seoPages.map(closed.seo.seoPagePath));
  });
});
