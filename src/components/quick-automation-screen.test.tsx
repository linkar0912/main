// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  usePathname: () => "/quick-automation",
  useRouter: () => ({ push }),
}));

const { QuickAutomationScreen } = await import("./quick-automation-screen");

const reelOne = {
  id: "reel_1",
  caption: "Giveaway Reel",
  mediaType: "VIDEO",
  mediaProductType: "REELS",
  permalink: "https://www.instagram.com/reel/reel_1/",
  thumbnailUrl: "https://cdn.example/reel_1.jpg",
  timestamp: "2026-09-01T10:00:00.000Z",
};

function stubFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/workspace/bootstrap")) {
      return new Response(JSON.stringify({ data: { email: "owner@example.com", role: "OWNER", plan: "free" } }));
    }
    if (url === "/api/meta/connection") {
      return new Response(JSON.stringify({ data: [{ id: "conn_1", igUserId: "ig_1", username: "brand", status: "CONNECTED", connectedAt: "2026-08-20T00:00:00.000Z" }] }));
    }
    if (url === "/api/meta/media?accountId=ig_1") {
      return new Response(JSON.stringify({
        data: [
          reelOne,
          { ...reelOne, id: "feed_1", caption: "Feed post", mediaProductType: "FEED" },
        ],
        paging: { after: "cursor_2" },
      }));
    }
    if (url === "/api/meta/media?accountId=ig_1&after=cursor_2") {
      return new Response(JSON.stringify({
        data: [{ ...reelOne, id: "reel_2", caption: "Launch Reel" }],
        paging: {},
      }));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("QuickAutomationScreen", () => {
  afterEach(() => {
    cleanup();
    push.mockClear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows Reels only, then reveals every compatible comment flow", async () => {
    stubFetch();
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    render(<QuickAutomationScreen />);

    const reel = await screen.findByRole("button", { name: /select reel giveaway reel/i });
    expect(screen.queryByText("Feed post")).toBeNull();
    expect(screen.queryByRole("heading", { name: /choose what happens next/i })).toBeNull();

    fireEvent.click(reel);

    expect(screen.getByRole("heading", { name: /choose what happens next/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /write your own comment campaign/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /send a link when someone comments/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /conversation starters/i })).toBeNull();
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it("keeps the Quick Automation header free of a decorative icon", async () => {
    stubFetch();
    const { container } = render(<QuickAutomationScreen />);

    await screen.findByRole("heading", { name: "Quick automation" });
    expect(container.querySelector(".quick-automation-header svg")).toBeNull();
  });

  it("routes the selected Reel and flow into the existing builder", async () => {
    stubFetch();
    render(<QuickAutomationScreen />);

    fireEvent.click(await screen.findByRole("button", { name: /select reel giveaway reel/i }));
    fireEvent.click(screen.getByRole("button", { name: /send a link when someone comments/i }));

    expect(push).toHaveBeenCalledWith(
      "/automations/new?type=classic&template=comment-link-dm&media=reel_1&account=ig_1",
    );
  });

  it("loads every Reel page without losing the current selection", async () => {
    stubFetch();
    render(<QuickAutomationScreen />);

    const selected = await screen.findByRole("button", { name: /select reel giveaway reel/i });
    fireEvent.click(selected);
    fireEvent.click(screen.getByRole("button", { name: /load more reels/i }));

    expect(await screen.findByRole("button", { name: /select reel launch reel/i })).toBeTruthy();
    await waitFor(() => expect(selected.getAttribute("aria-pressed")).toBe("true"));
  });

  /** An account whose posts come in pages; each page says how many Reels it holds. */
  function stubPages(reelsPerPage: number[]) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname !== "/api/meta/media") return Response.json({ data: [] });
      const page = Number(url.searchParams.get("after") ?? 0);
      const photos = page < reelsPerPage.length ? [{ ...reelOne, id: `photo_${page}`, caption: "Photo", mediaType: "IMAGE", mediaProductType: "FEED" }] : [];
      const reels = Array.from({ length: reelsPerPage[page] ?? 0 }, (_, index) => ({ ...reelOne, id: `reel_${page}_${index}`, caption: `Reel ${page}-${index}` }));
      // Like Instagram: a cursor for as long as the page held anything.
      return Response.json({ data: [...photos, ...reels], paging: photos.length + reels.length > 0 ? { after: String(page + 1) } : {} });
    });
    vi.stubGlobal("fetch", fetchMock);
    return () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/meta/media")).length;
  }

  it("puts a Reel published since the last visit first", async () => {
    const fetchMock = stubFetch();
    const { unmount } = render(<QuickAutomationScreen />);
    await screen.findByRole("button", { name: /select reel giveaway reel/i });
    unmount();

    // Some minutes later: the ones from before show at once, then the new one comes.
    vi.useFakeTimers({ now: Date.now() + 5 * 60_000, toFake: ["Date"] });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input) => String(input) === "/api/meta/media?accountId=ig_1"
      ? new Response(JSON.stringify({ data: [{ ...reelOne, id: "reel_new", caption: "Fresh Reel" }, reelOne], paging: { after: "cursor_2" } }))
      : answer(input));
    render(<QuickAutomationScreen />);
    expect(screen.getByRole("button", { name: /select reel giveaway reel/i })).toBeTruthy();
    await screen.findByRole("button", { name: /select reel fresh reel/i });
    const reels = () => screen.getAllByRole("button", { name: /select reel/i }).map((button) => /select reel (\w+)/i.exec(button.getAttribute("aria-label") ?? button.textContent ?? "")?.[1]);
    expect(reels()).toEqual(["Fresh", "Giveaway"]);

    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByRole("button", { name: /select reel launch reel/i });
    expect(reels()).toEqual(["Fresh", "Giveaway", "Launch"]);
  });

  it("goes past the newest posts until a Reel turns up", async () => {
    const pages = stubPages([0, 0, 2]);
    render(<QuickAutomationScreen />);
    expect(await screen.findByRole("button", { name: "Select Reel Reel 2-0" })).toBeTruthy();
    expect(pages()).toBe(3);
    expect(screen.queryByText("No published Reels yet")).toBeNull();
  });

  it("says there are no Reels only once the posts have run out", async () => {
    stubPages([0, 0]);
    render(<QuickAutomationScreen />);
    expect(await screen.findByRole("heading", { name: "No published Reels yet" })).toBeTruthy();
  });

  it("offers to look further back when five pages held none", async () => {
    const pages = stubPages([0, 0, 0, 0, 0, 0, 1]);
    render(<QuickAutomationScreen />);
    expect(await screen.findByRole("heading", { name: "No Reels among your newest posts" })).toBeTruthy();
    expect(pages()).toBe(5);

    fireEvent.click(screen.getByRole("button", { name: "Look further back" }));
    expect(await screen.findByRole("button", { name: "Select Reel Reel 6-0" })).toBeTruthy();
    expect(pages()).toBe(7);
  });

  it("asks to connect Instagram, not to retry, when no account is connected", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Connect Instagram first" }), { status: 409 })));
    render(<QuickAutomationScreen />);

    expect(await screen.findByRole("heading", { name: /connect instagram to see your reels/i })).toBeTruthy();
    expect(screen.getByRole("link", { name: /^connect instagram$/i }).getAttribute("href")).toBe("/settings");
    expect(screen.queryByRole("button", { name: /try again/i })).toBeNull();
  });

  it("keeps the loaded Reels and says so when loading more fails", async () => {
    const fetchMock = stubFetch();
    render(<QuickAutomationScreen />);
    await screen.findByRole("button", { name: /select reel giveaway reel/i });
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ error: "Meta is down" }), { status: 502 }));

    fireEvent.click(screen.getByRole("button", { name: /load more reels/i }));

    expect((await screen.findByRole("alert")).textContent).toMatch(/more reels didn’t load/i);
    expect(screen.getByRole("button", { name: /select reel giveaway reel/i })).toBeTruthy();
  });
});
