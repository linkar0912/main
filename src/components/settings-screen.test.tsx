// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerConfirm } from "@/src/test/answer-confirm";
import { noAnswer } from "@/src/test/no-answer";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  usePathname: () => "/settings",
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
// Facebook Pages are offered here; facebook-offer.test.tsx has the workspaces where they are not.
vi.mock("./facebook-offer", () => ({ useFacebookOffer: () => ({ offered: true, waiting: null }) }));

const { SettingsScreen } = await import("./settings-screen");

type Route = { data?: unknown; mode?: string; members?: unknown[]; invitations?: unknown[] };

function stubFetch(routes: Record<string, Route>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const match = Object.entries(routes).find(([path]) => url.endsWith(path) || url.includes(path + "?"));
      if (!match) {
        // Find the longest path the URL contains as a prefix, to disambiguate
        // `/api/facebook/connection` from `/api/facebook/connection/health`.
        const prefixMatch = Object.entries(routes)
          .filter(([path]) => url.startsWith(path) || url.includes(path + "/") || url.includes(path + "?"))
          .sort(([a], [b]) => b.length - a.length)[0];
        if (!prefixMatch) throw new Error(`Unexpected fetch to ${url}`);
        return { ok: true, json: async () => prefixMatch[1] } as unknown as Response;
      }
      return { ok: true, json: async () => match[1] } as unknown as Response;
    }),
  );
}

describe("SettingsScreen webhook health panel", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.replaceState({}, "", "/settings");
  });

  it("shows all-caught-up when every required field is subscribed", async () => {
    stubFetch({
      "/api/meta/connection/health": {
        data: [{
          id: "connection_1",
          username: "creator",
          status: "CONNECTED",
          requiredFields: ["comments", "messages", "messaging_postbacks", "messaging_optins", "messaging_referral"],
          subscribedFields: ["comments", "messages", "messaging_postbacks", "messaging_optins", "messaging_referral"],
          missingFields: [],
        }],
      },
      "/api/meta/connection": { data: [{ id: "connection_1", igUserId: "ig_1", username: "creator", status: "CONNECTED", connectedAt: "2026-08-21T00:00:00.000Z" }] },
      "/api/facebook/connection": { data: [] },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    expect(await screen.findByText("All caught up")).toBeTruthy();
    expect(screen.queryByText(/Reconnect Instagram/)).toBeNull();
  });

  it("loads team and delivery settings only when those sections are opened", async () => {
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": { data: [] },
      "/api/facebook/connection": { data: [] },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
      "/api/team/invitations": { members: [], invitations: [] },
      "/api/workspace/messaging": { data: null },
    });

    await act(async () => { render(<SettingsScreen />); });
    await screen.findByText("No account connected");
    const fetchMock = vi.mocked(fetch);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/team/invitations"))).toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/workspace/messaging"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /Team/ }));
    await screen.findByLabelText("Email address");
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/team/invitations"))).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: /Delivery/ }));
    await screen.findByRole("region", { name: "Messaging hours" });
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/workspace/messaging"))).toHaveLength(1));
  });

  it("shows connection names before slower provider health checks finish", async () => {
    let finishHealth: ((response: Response) => void) | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/health")) return new Promise<Response>((resolve) => { finishHealth = resolve; });
      if (url.includes("/api/meta/connection")) return { ok: true, json: async () => ({ data: [{ id: "connection_1", igUserId: "ig_1", username: "creator", status: "CONNECTED", connectedAt: "2026-08-21T00:00:00.000Z" }] }) } as Response;
      if (url.includes("/api/facebook/connection")) return { ok: true, json: async () => ({ data: [] }) } as Response;
      if (url.includes("/api/workspace/bootstrap")) return { ok: true, json: async () => ({ data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } }) } as Response;
      throw new Error(`Unexpected fetch to ${url}`);
    }));

    await act(async () => { render(<SettingsScreen />); });
    expect(await screen.findByText("@creator")).toBeTruthy();
    expect(screen.queryByText("All caught up")).toBeNull();

    await act(async () => finishHealth?.({ ok: true, json: async () => ({ data: [] }) } as Response));
  });

  it("lists missing fields and prompts a reconnect when the subscription is incomplete", async () => {
    stubFetch({
      "/api/meta/connection/health": {
        data: [{
          id: "connection_1",
          username: "creator",
          status: "CONNECTED",
          requiredFields: ["comments", "messages", "messaging_postbacks", "messaging_optins", "messaging_referral"],
          subscribedFields: ["comments", "messages"],
          missingFields: ["messaging_postbacks", "messaging_optins", "messaging_referral"],
        }],
      },
      "/api/meta/connection": { data: [{ id: "connection_1", igUserId: "ig_1", username: "creator", status: "CONNECTED", connectedAt: "2026-08-21T00:00:00.000Z" }] },
      "/api/facebook/connection": { data: [] },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    expect(await screen.findByText("Some fields need a reconnect")).toBeTruthy();
    expect(screen.getByText(/Reconnect Instagram/)).toBeTruthy();
    expect(screen.getByText("Quick-reply taps")).toBeTruthy();
  });

  it("says which account waits because the plan has room for fewer", async () => {
    const row = (id: string, username: string, rest = {}) => ({ id, igUserId: `ig_${id}`, username, status: "CONNECTED", connectedAt: "2026-08-21T00:00:00.000Z", ...rest });
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": { data: [row("1", "creator"), row("2", "second.shop", { planLimited: true })] },
      "/api/facebook/connection": { data: [] },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    const waiting = (await screen.findByText("@second.shop")).closest("li")!;
    expect(within(waiting).getByText("Over your plan")).toBeTruthy();
    expect(within(waiting).getByText(/this one doesn’t reply for now/)).toBeTruthy();
    expect(within(waiting).getByRole("link", { name: "upgrade" }).getAttribute("href")).toBe("/settings?section=billing");
    expect(within(screen.getByText("@creator").closest("li")!).getByText("Connected")).toBeTruthy();
    expect(screen.getByText("1 of 2 accounts replying to comments and direct messages")).toBeTruthy();
  });

  it("does not render the panel when no Instagram account is connected", async () => {
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": { data: [] },
      "/api/facebook/connection": { data: [] },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "demo" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    await screen.findByText("No account connected");
    expect(screen.queryByLabelText("Connection check")).toBeNull();
  });

  it("organizes delivery controls before the supporting safeguards", async () => {
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": { data: [] },
      "/api/facebook/connection": { data: [] },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
      "/api/workspace/messaging": { data: null },
    });

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Delivery/ }));

    expect(screen.getByRole("region", { name: "Messaging hours" })).toBeTruthy();
    expect(screen.getByRole("complementary", { name: "Delivery safeguards" })).toBeTruthy();
    expect(await screen.findByText("Quiet hours disabled")).toBeTruthy();
    expect(screen.getByLabelText("Start time")).toBeTruthy();
    expect(screen.getByLabelText("End time")).toBeTruthy();
    expect(screen.getByLabelText("Workspace timezone")).toBeTruthy();
  });

  it("mounts workspace billing as its own settings section", async () => {
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": { data: [] },
      "/api/facebook/connection": { data: [] },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
      "/api/billing": { data: { catalog: [], canManage: true, billingConfigured: true, entitlementPlanKey: "free", deliveriesUsed: 0, subscription: null } },
    });

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Billing/ }));

    expect(await screen.findByRole("heading", { name: "Plan and usage" })).toBeTruthy();
  });

  it("keeps every support and policy destination in Policies", async () => {
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": { data: [] },
      "/api/facebook/connection": { data: [] },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Policies/ }));

    const directory = screen.getByRole("region", { name: "Policies and support" });
    for (const [name, href] of [
      ["Support", "/support"],
      ["Terms of service", "/terms"],
      ["Privacy policy", "/privacy"],
      ["Cookies", "/cookies"],
      ["Acceptable use", "/acceptable-use"],
      ["Data processing", "/data-processing"],
      ["Service providers", "/service-providers"],
      ["Data deletion", "/data-deletion"],
    ]) {
      expect(within(directory).getByRole("link", { name: new RegExp(`^${name}`) }).getAttribute("href")).toBe(href);
    }
  });

  it("explains when the Instagram account belongs to another workspace", async () => {
    window.history.replaceState({}, "", "/settings?meta=already-connected");
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": { data: [] },
      "/api/facebook/connection": { data: [] },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    expect(await screen.findByText(/already belongs to another Linkar workspace/)).toBeTruthy();
  });

  it("renders a Facebook Page card and a connect button when no Pages are linked", async () => {
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": { data: [] },
      "/api/facebook/connection": { data: [] },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    expect(await screen.findByText("No Page connected")).toBeTruthy();
    const connectLink = screen.getByRole("link", { name: /Connect a Facebook Page/ });
    expect(connectLink.getAttribute("href")).toBe("/api/facebook/oauth/start");
    // The empty state guides with the primary action, not a "connect another".
    expect(connectLink.classList.contains("button-primary")).toBe(true);
    expect(screen.queryByRole("link", { name: /Connect another/ })).toBeNull();

    const instagramCard = screen.getByRole("region", { name: "Instagram" });
    const facebookCard = screen.getByRole("region", { name: "Facebook Pages" });
    expect(instagramCard.getAttribute("data-channel-card")).toBe("instagram");
    expect(facebookCard.getAttribute("data-channel-card")).toBe("facebook");
    expect(within(instagramCard).getByText("No account connected")).toBeTruthy();
    // Nothing to troubleshoot until something is connected.
    expect(screen.queryByRole("region", { name: "Troubleshooting" })).toBeNull();
    expect(instagramCard.querySelector('[data-brand-logo="instagram"]')).toBeTruthy();
    expect(facebookCard.querySelector('[data-brand-logo="facebook"]')).toBeTruthy();
    expect(instagramCard.querySelector('[data-channel-health="instagram"]')).toBeNull();
    expect(facebookCard.querySelector('[data-channel-health="facebook"]')).toBeNull();
  });

  it("summarizes the workspace and keeps each webhook status with its channel", async () => {
    stubFetch({
      "/api/meta/connection/health": {
        data: [{
          id: "connection_1",
          username: "creator",
          status: "CONNECTED",
          requiredFields: ["comments", "messages"],
          subscribedFields: ["comments", "messages"],
          missingFields: [],
        }],
      },
      "/api/meta/connection": {
        data: [{ id: "connection_1", igUserId: "ig_1", username: "creator", status: "CONNECTED", connectedAt: "2026-08-21T00:00:00.000Z" }],
      },
      "/api/facebook/connection": {
        data: [{ id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" }],
      },
      "/api/facebook/connection/health": {
        data: [{
          id: "fb_rec_1",
          pageId: "12345",
          pageName: "Acme Co",
          status: "CONNECTED",
          requiredFields: ["feed"],
          subscribedFields: ["feed"],
          missingFields: [],
        }],
      },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    const summary = await screen.findByRole("region", { name: "Workspace status" });
    await vi.waitFor(() => expect(summary.textContent).toContain("2 channels connected"));
    expect(summary.textContent).toContain("Live");
    expect(within(summary).getByRole("group", { name: "Mode status" })).toBeTruthy();
    expect(within(summary).getByRole("group", { name: "Channel status" })).toBeTruthy();
    expect(within(summary).getByRole("group", { name: "Incoming messages status" }).textContent).toContain("Incoming messages healthy");
    expect(screen.getByRole("button", { name: /Connections/ }).getAttribute("aria-pressed")).toBe("true");

    const instagramCard = screen.getByRole("region", { name: "Instagram" });
    const facebookCard = screen.getByRole("region", { name: "Facebook Pages" });
    expect(instagramCard.querySelector('[data-channel-health="instagram"]')).toBeTruthy();
    expect(facebookCard.querySelector('[data-channel-health="facebook"]')).toBeTruthy();
    // One status word per account, quiet when fine.
    expect(within(instagramCard).getByText("Connected").className).toContain("is-success");
    expect(screen.getByRole("region", { name: "Troubleshooting" })).toBeTruthy();
  });

  it("groups both channel managers into one accessible connections console", async () => {
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": {
        data: [{ id: "connection_1", igUserId: "ig_1", username: "creator", status: "CONNECTED", connectedAt: "2026-08-21T00:00:00.000Z" }],
      },
      "/api/facebook/connection": {
        data: [{ id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" }],
      },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    const consoleRegion = await screen.findByRole("region", { name: "Connections" });
    await within(consoleRegion).findByText("@creator");
    expect(consoleRegion.querySelectorAll("[data-channel-card]")).toHaveLength(2);
    expect(within(consoleRegion).getByRole("region", { name: "Instagram" })).toBeTruthy();
    expect(within(consoleRegion).getByRole("region", { name: "Facebook Pages" })).toBeTruthy();
    expect(within(consoleRegion).getByRole("link", { name: /Connect another account/ }).getAttribute("href")).toBe("/api/meta/oauth/start");
    expect(within(consoleRegion).getByRole("link", { name: /Connect another Page/ }).getAttribute("href")).toBe("/api/facebook/oauth/start");
    expect(consoleRegion.querySelector('[data-channel-card="instagram"]')).toBeTruthy();
    expect(consoleRegion.querySelector('[data-channel-card="facebook"]')).toBeTruthy();
    expect(consoleRegion.querySelector('a[href="/api/meta/oauth/start"]')).toBeTruthy();
    expect(consoleRegion.querySelector('a[href="/api/facebook/oauth/start"]')).toBeTruthy();
  });

  it("shows the Pages returned by Facebook after OAuth instead of auto-connecting the first", async () => {
    window.history.replaceState({}, "", "/settings?facebook=select-page");
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": { data: [] },
      "/api/facebook/oauth/pages": { data: [
        { id: "page_1", name: "Acme Co" },
        { id: "page_2", name: "Acme Studio" },
      ] },
      "/api/facebook/connection": { data: [] },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    const picker = await screen.findByLabelText("Choose Facebook Page");
    expect(picker.textContent).toContain("Acme Co");
    expect(picker.textContent).toContain("Acme Studio");
    expect(screen.getByRole("button", { name: "Connect selected Page" })).toBeTruthy();
  });

  it("lists connected Pages and offers a disconnect button", async () => {
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": { data: [] },
      "/api/facebook/connection": {
        data: [
          { id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z", avatarUrl: "/api/facebook/avatar?pageId=12345&profileId=12345" },
        ],
      },
      "/api/facebook/connection/health": { data: [{
        id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED",
        requiredFields: ["feed"], subscribedFields: ["feed"], missingFields: [],
      }] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    expect(await screen.findByText("Acme Co")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Acme Co profile photo" }).getAttribute("src"))
      .toBe("/api/facebook/avatar?pageId=12345&profileId=12345");
    const disconnectButtons = screen.getAllByRole("button", { name: "Disconnect" });
    expect(disconnectButtons).toHaveLength(1);
  });

  it("shows a reconnect prompt when the Facebook health check reports missing fields", async () => {
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": { data: [] },
      "/api/facebook/connection": {
        data: [
          { id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" },
        ],
      },
      "/api/facebook/connection/health": { data: [{
        id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED",
        requiredFields: ["feed"], subscribedFields: [], missingFields: ["feed"],
      }] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    expect(await screen.findByText("Some fields need a reconnect")).toBeTruthy();
    expect(screen.getByText(/Reconnect the Page/)).toBeTruthy();
  });

  it("says that a check did not get through instead of naming fields nobody looked at", async () => {
    stubFetch({
      "/api/meta/connection/health": { data: [] },
      "/api/meta/connection": { data: [] },
      "/api/facebook/connection": { data: [{ id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" }] },
      "/api/facebook/connection/health": { data: [{
        id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED",
        requiredFields: ["feed"], subscribedFields: [], missingFields: ["feed"], checkError: "The check did not get through",
      }] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    expect(await screen.findByText("Could not check right now")).toBeTruthy();
    expect(screen.getByText("The check did not get through. Reconnect the Page to refresh the subscription.")).toBeTruthy();
    expect(screen.queryByText("Some fields need a reconnect")).toBeNull();
  });

  it("shows a retry-able error instead of blanking the section when the initial load fails, and recovers on retry", async () => {
    let shouldFail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (shouldFail) throw new Error("network down");
        return { ok: true, json: async () => ({ data: [] }) } as unknown as Response;
      }),
    );

    await act(async () => { render(<SettingsScreen />); });

    expect(await screen.findByText(/Could not load your connections/)).toBeTruthy();
    // A failed load must not read as "nothing is connected".
    expect(screen.queryByText("No account connected")).toBeNull();
    expect(screen.queryByRole("region", { name: "Workspace pulse" })).toBeNull();

    shouldFail = false;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); });

    expect(await screen.findByText("No account connected")).toBeTruthy();
    expect(screen.queryByText(/Could not load your connections/)).toBeNull();
  });

  it("distinguishes a team-fetch network failure from an actual permissions error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/team/invitations")) throw new Error("network down");
        if (url.includes("/api/workspace/bootstrap")) {
          return { ok: true, json: async () => ({ data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } }) } as unknown as Response;
        }
        return { ok: true, json: async () => ({ data: [] }) } as unknown as Response;
      }),
    );

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Team/ }));

    expect(await screen.findByText(/Could not load team settings/)).toBeTruthy();
    // The permissions copy is reserved for an actual 403 from the API, not a
    // fetch that never got a response at all.
    expect(screen.queryByText("Only workspace owners and admins can manage the team.")).toBeNull();
  });

  it("shows webhook health separately for each connected Instagram account", async () => {
    stubFetch({
      "/api/meta/connection/health": {
        data: [
          { id: "connection_1", username: "creator_one", status: "CONNECTED", requiredFields: ["comments", "messages"], subscribedFields: ["comments", "messages"], missingFields: [] },
          { id: "connection_2", username: "creator_two", status: "CONNECTED", requiredFields: ["comments", "messages"], subscribedFields: ["comments"], missingFields: ["messages"] },
        ],
      },
      "/api/meta/connection": {
        data: [
          { id: "connection_1", igUserId: "ig_1", username: "creator_one", status: "CONNECTED", connectedAt: "2026-08-21T00:00:00.000Z" },
          { id: "connection_2", igUserId: "ig_2", username: "creator_two", status: "CONNECTED", connectedAt: "2026-08-21T00:00:00.000Z" },
        ],
      },
      "/api/facebook/connection": { data: [] },
      "/api/facebook/connection/health": { data: [] },
      "/api/workspace/bootstrap": { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: "configured" } },
    });

    await act(async () => { render(<SettingsScreen />); });

    const first = await screen.findByLabelText("Connection check for @creator_one");
    const second = await screen.findByLabelText("Connection check for @creator_two");
    expect(first.textContent).toContain("All caught up");
    expect(second.textContent).toContain("Some fields need a reconnect");
    // Each status sits in its own account row, and only the account with a
    // problem asks for a reconnect.
    expect(first.closest("#account-connection_1")).toBeTruthy();
    expect(second.closest("#account-connection_2")).toBeTruthy();
    expect(within(screen.getByText("@creator_two").closest("li")!).getByText("Needs reconnect")).toBeTruthy();
    expect(within(screen.getByText("@creator_one").closest("li")!).queryByText("Needs reconnect")).toBeNull();
    // Problems open their field list; a healthy account keeps it folded away.
    expect(within(second).getByRole("button", { name: /Some fields need a reconnect/ }).getAttribute("aria-expanded")).toBe("true");
    const healthy = within(first).getByRole("button", { name: /All caught up/ });
    expect(healthy.getAttribute("aria-expanded")).toBe("false");
    expect(within(first).queryByText("Comments")).toBeNull();
    fireEvent.click(healthy);
    expect(within(first).getByText("Comments")).toBeTruthy();
  });
});

type Handler = (url: string, init?: RequestInit) => { status?: number; body: unknown } | undefined;

/** Answers the always-on connection requests, then defers to `handler`. */
function stubSettingsFetch(handler: Handler, options: { connections?: unknown[]; pages?: unknown[]; mode?: string } = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const custom = handler(url, init);
    const reply = custom ?? (
      url.includes("/api/workspace/bootstrap") ? { body: { data: { email: "owner@example.com", role: "OWNER", plan: "free", mode: options.mode ?? "configured" } } }
        : url.includes("/health") ? { body: { data: [] } }
          : url.startsWith("/api/meta/connection") ? { body: { data: options.connections ?? [] } }
            : url.startsWith("/api/facebook/connection") ? { body: { data: options.pages ?? [] } }
              : undefined
    );
    if (!reply) throw new Error(`Unexpected fetch to ${url}`);
    const status = reply.status ?? 200;
    return { ok: status < 400, status, json: async () => reply.body } as unknown as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const creator = { id: "connection_1", igUserId: "ig_1", username: "creator", status: "CONNECTED", connectedAt: "2026-08-21T00:00:00.000Z" };

describe("SettingsScreen confirmations and team feedback", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/settings");
  });

  it("asks before disconnecting, names the account, and refreshes the shell afterwards", async () => {
    const fetchMock = stubSettingsFetch((_url, init) => (init?.method === "DELETE" ? { body: { ok: true } } : undefined), { connections: [creator] });
    const changed = vi.fn();
    window.addEventListener("linkar-workspace-change", changed);
    try {
      await act(async () => { render(<SettingsScreen />); });
      fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));

      // One click only opens the confirmation; nothing is deleted yet.
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
      const confirm = screen.getByRole("group", { name: "Confirm disconnecting @creator" });
      expect(confirm.textContent).toMatch(/automations stop replying to comments and messages\. They come back on when you connect the same account again/);
      expect(document.activeElement?.textContent).toBe("Cancel");

      fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("group", { name: /Confirm disconnecting/ })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Disconnect @creator" })); });

      expect(fetchMock).toHaveBeenCalledWith("/api/meta/connection", expect.objectContaining({ method: "DELETE", body: JSON.stringify({ id: "connection_1" }) }));
      expect(await screen.findByText("No account connected")).toBeTruthy();
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("linkar-workspace-change", changed);
    }
  });

  it("confirms a Facebook Page disconnect by name", async () => {
    const page = { id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" };
    const fetchMock = stubSettingsFetch((_url, init) => (init?.method === "DELETE" ? { body: { ok: true } } : undefined), { pages: [page] });

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Disconnect Acme Co" })); });

    expect(fetchMock).toHaveBeenCalledWith("/api/facebook/connection", expect.objectContaining({ method: "DELETE" }));
    expect(await screen.findByText("No Page connected")).toBeTruthy();
  });

  it("reports a sent invitation even when the team list then fails to refresh", async () => {
    let teamLoads = 0;
    stubSettingsFetch((url, init) => {
      if (!url.startsWith("/api/team/invitations")) return undefined;
      if (init?.method === "POST") return { status: 201, body: { id: "inv_1", email: "new@example.com", role: "MEMBER" } };
      teamLoads += 1;
      return teamLoads === 1 ? { body: { members: [{ email: "owner@example.com", role: "OWNER" }], invitations: [] } } : { status: 500, body: {} };
    });

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Team/ }));
    fireEvent.change(await screen.findByLabelText("Email address"), { target: { value: "new@example.com" } });
    await act(async () => { fireEvent.submit(screen.getByLabelText("Email address").closest("form")!); });

    expect(await screen.findByText("Invitation sent to new@example.com.")).toBeTruthy();
    expect(screen.getByText(/team list could not refresh/i)).toBeTruthy();
    expect(screen.queryByText("Could not send the invitation.")).toBeNull();
  });

  it("explains a full plan instead of a generic invitation failure", async () => {
    stubSettingsFetch((url, init) => {
      if (!url.startsWith("/api/team/invitations")) return undefined;
      if (init?.method === "POST") return { status: 409, body: { error: "limit_reached", capability: "members", used: 3, limit: 3 } };
      return { body: { members: [{ email: "owner@example.com", role: "OWNER" }], invitations: [] } };
    });

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Team/ }));
    fireEvent.change(await screen.findByLabelText("Email address"), { target: { value: "new@example.com" } });
    await act(async () => { fireEvent.submit(screen.getByLabelText("Email address").closest("form")!); });

    expect(await screen.findByText(/Your plan allows 3 people, and you have 3, counting open invitations/)).toBeTruthy();
  });

  it("revokes an invitation only after confirming, with a pending state", async () => {
    let finishRevoke: (() => void) | undefined;
    let revoked = false;
    const fetchMock = stubSettingsFetch((url, init) => {
      if (!url.startsWith("/api/team/invitations") || init?.method === "DELETE") return undefined;
      return { body: { members: [{ email: "owner@example.com", role: "OWNER" }], invitations: revoked ? [] : [{ id: "inv_1", email: "pending@example.com", role: "MEMBER", expiresAt: "2026-10-17T00:00:00.000Z" }] } };
    });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method !== "DELETE") return answer(input, init);
      await new Promise<void>((resolve) => { finishRevoke = resolve; });
      revoked = true;
      return { ok: true, status: 200, json: async () => ({ ok: true }) } as unknown as Response;
    });

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Team/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Revoke invitation for pending@example.com" }));
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Revoke invitation" }));
    expect((await screen.findAllByText("Revoking…")).length).toBeGreaterThan(0);
    expect((screen.getByRole("button", { name: "Revoke invitation for pending@example.com" }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => { finishRevoke?.(); });
    await vi.waitFor(() => expect(screen.queryByText("pending@example.com")).toBeNull());
  });

  const team = {
    members: [
      { id: "member_owner", email: "owner@example.com", role: "OWNER" },
      { id: "member_admin", email: "ada@example.com", role: "ADMIN" },
      { id: "member_member", email: "mo@example.com", role: "MEMBER" },
    ],
    invitations: [],
  };

  it("changes another member's role at once and says Saved quietly, but never the owner's or your own", async () => {
    let finishPatch: (() => void) | undefined;
    const fetchMock = stubSettingsFetch((url, init) => {
      if (url.startsWith("/api/team/invitations")) return { body: team };
      if (url.startsWith("/api/team/members/") && init?.method === "PATCH") return { body: { member: { id: "member_member", email: "mo@example.com", role: "ADMIN" } } };
      return undefined;
    });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === "PATCH") await new Promise<void>((resolve) => { finishPatch = resolve; });
      return answer(input, init);
    });

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Team/ }));
    const select = await screen.findByRole("combobox", { name: "Role for mo@example.com" }) as HTMLSelectElement;
    // The signed-in owner's own row is plain text, and so is any owner row.
    expect(screen.queryByRole("combobox", { name: "Role for owner@example.com" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "Role for ada@example.com" })).toBeTruthy();

    fireEvent.change(select, { target: { value: "ADMIN" } });
    // Optimistic: the new role shows while the request is still out.
    expect(select.value).toBe("ADMIN");
    expect(select.disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("/api/team/members/member_member", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ role: "ADMIN" }) }));

    await act(async () => { finishPatch?.(); });
    expect((await screen.findByText("Saved")).closest("[role=status]")).toBeTruthy();
    expect(select.value).toBe("ADMIN");
    expect(select.disabled).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("puts the role back and explains when the change is refused", async () => {
    stubSettingsFetch((url, init) => {
      if (url.startsWith("/api/team/invitations")) return { body: team };
      if (url.startsWith("/api/team/members/") && init?.method === "PATCH") return { status: 403, body: { error: "cannot_change_owner" } };
      return undefined;
    });

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Team/ }));
    const select = await screen.findByRole("combobox", { name: "Role for ada@example.com" }) as HTMLSelectElement;
    await act(async () => { fireEvent.change(select, { target: { value: "MEMBER" } }); });

    expect(await screen.findByText("The workspace owner’s role can’t be changed.")).toBeTruthy();
    expect(select.value).toBe("ADMIN");
    expect(screen.queryByText("Saved")).toBeNull();
  });

  const openTeam = async () => {
    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /^Team/ }));
  };

  it("shows the invitation's link to share, and says when no email went out", async () => {
    let invitations: unknown[] = [];
    const fetchMock = stubSettingsFetch((url, init) => {
      if (!url.startsWith("/api/team/invitations")) return undefined;
      if (init?.method !== "POST") return { body: { ...team, invitations } };
      invitations = [{ id: "inv_1", email: "new@example.com", role: "MEMBER", expiresAt: "2026-12-30T00:00:00.000Z" }];
      return { status: 201, body: { id: "inv_1", email: "new@example.com", role: "MEMBER", emailDelivered: false, link: `https://app.linkar.in/signup?invite=${fetchMock.mock.calls.length}` } };
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...window.navigator, clipboard: { writeText } });

    await openTeam();
    fireEvent.change(await screen.findByLabelText("Email address"), { target: { value: " new@example.com " } });
    await act(async () => { fireEvent.submit(screen.getByLabelText("Email address").closest("form")!); });

    const box = await screen.findByRole("group", { name: "Invitation link for new@example.com" });
    expect(box.textContent).toContain("We did not email it, so send it to them yourself.");
    expect(box.textContent).not.toContain("earlier link");
    const first = (within(box).getByLabelText("Invitation link") as HTMLInputElement).value;
    expect(first).toContain("/signup?invite=");
    // Ready for Enter, and in view.
    expect(document.activeElement).toBe(within(box).getByRole("button", { name: "Copy link" }));
    await act(async () => { fireEvent.click(within(box).getByRole("button", { name: "Copy link" })); });
    expect(writeText).toHaveBeenCalledWith(first);
    expect(within(box).getByRole("button", { name: "Copied" })).toBeTruthy();
    expect((screen.getByLabelText("Email address") as HTMLInputElement).value).toBe("");

    // Someone who lost theirs gets a new one, in place of the old.
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "New link for new@example.com" })); });
    const next = await screen.findByRole("group", { name: "Invitation link for new@example.com" });
    expect(next.textContent).toContain("Their earlier link no longer works.");
    expect((within(next).getByLabelText("Invitation link") as HTMLInputElement).value).not.toBe(first);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => init?.body)).toEqual([
      JSON.stringify({ email: "new@example.com", role: "MEMBER" }),
      JSON.stringify({ email: "new@example.com", role: "MEMBER" }),
    ]);
  });

  it("lets the link be copied by hand when the browser blocks copying", async () => {
    stubSettingsFetch((url, init) => (!url.startsWith("/api/team/invitations") ? undefined : init?.method === "POST"
      ? { status: 201, body: { id: "inv_1", emailDelivered: true, link: "https://app.linkar.in/signup?invite=abc" } }
      : { body: team }));
    vi.stubGlobal("navigator", { ...window.navigator, clipboard: { writeText: vi.fn().mockRejectedValue(new Error("blocked")) } });
    await openTeam();
    fireEvent.change(await screen.findByLabelText("Email address"), { target: { value: "new@example.com" } });
    await act(async () => { fireEvent.submit(screen.getByLabelText("Email address").closest("form")!); });
    const box = await screen.findByRole("group", { name: "Invitation link for new@example.com" });
    expect(box.textContent).toContain("We emailed it to them too.");
    await act(async () => { fireEvent.click(within(box).getByRole("button", { name: "Copy link" })); });
    expect(within(box).getByRole("status").textContent).toContain("Your browser did not let us copy it.");
  });

  it("removes a teammate after confirming, but offers it for nobody's own row or the owner's", async () => {
    let members = team.members;
    const fetchMock = stubSettingsFetch((url, init) => {
      if (url.startsWith("/api/team/invitations")) return { body: { members, invitations: [] } };
      if (url === "/api/team/members/member_member" && init?.method === "DELETE") {
        members = members.filter((member) => member.id !== "member_member");
        return { body: { ok: true } };
      }
      return undefined;
    });
    await openTeam();
    expect(await screen.findByRole("button", { name: "Remove mo@example.com" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove owner@example.com" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Remove mo@example.com" }));
    const confirm = screen.getByRole("group", { name: "Confirm removing mo@example.com" });
    expect(confirm.textContent).toContain("They lose access right away");
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    await act(async () => { fireEvent.click(within(confirm).getByRole("button", { name: "Remove from workspace" })); });

    expect(await screen.findByText("mo@example.com no longer has access.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove mo@example.com" })).toBeNull();
  });

  it("hands the workspace over only after confirming, and only to someone who has signed in", async () => {
    let handedOver = false;
    const fetchMock = stubSettingsFetch((url, init) => {
      if (url.startsWith("/api/team/invitations")) {
        return { body: { invitations: [], members: [
          { id: "member_owner", email: "owner@example.com", role: handedOver ? "ADMIN" : "OWNER", joined: true },
          { id: "member_admin", email: "ada@example.com", role: handedOver ? "OWNER" : "ADMIN", joined: true },
          { id: "member_member", email: "mo@example.com", role: "MEMBER", joined: false },
        ] } };
      }
      if (url === "/api/team/members/member_admin" && init?.method === "PATCH") {
        handedOver = true;
        return { body: { member: { id: "member_admin", email: "ada@example.com", role: "OWNER" } } };
      }
      return undefined;
    });
    await openTeam();
    const select = await screen.findByRole("combobox", { name: "Role for ada@example.com" }) as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual(["OWNER", "ADMIN", "MEMBER"]);
    expect([...(screen.getByRole("combobox", { name: "Role for mo@example.com" }) as HTMLSelectElement).options].map((option) => option.value)).toEqual(["ADMIN", "MEMBER"]);
    expect(screen.getByText("Has not signed in yet")).toBeTruthy();

    fireEvent.change(select, { target: { value: "OWNER" } });
    expect(select.value).toBe("ADMIN");
    const confirm = screen.getByRole("group", { name: "Confirm making ada@example.com the owner" });
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
    await act(async () => { fireEvent.click(within(confirm).getByRole("button", { name: "Make owner" })); });

    expect(fetchMock).toHaveBeenCalledWith("/api/team/members/member_admin", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ role: "OWNER" }) }));
    expect(await screen.findByText("ada@example.com owns this workspace now. You are an admin.")).toBeTruthy();
    // An admin can neither change the owner nor offer ownership.
    expect(screen.queryByRole("combobox", { name: "Role for ada@example.com" })).toBeNull();
  });

  it("explains a refused removal", async () => {
    stubSettingsFetch((url, init) => {
      if (url.startsWith("/api/team/invitations")) return { body: team };
      return init?.method === "DELETE" ? { status: 403, body: { error: "cannot_remove_owner" } } : undefined;
    });
    await openTeam();
    fireEvent.click(await screen.findByRole("button", { name: "Remove ada@example.com" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Remove from workspace" })); });
    expect((await screen.findByText("The owner can’t be removed. They can hand the workspace over first.")).getAttribute("role")).toBe("alert");
  });

  it("marks quiet-hours changes as unsaved and offers the browser's timezone the first time", async () => {
    stubSettingsFetch((url) => (url === "/api/workspace/messaging" ? { body: { data: null, timezone: null } } : undefined));
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ timeZone: "Asia/Dubai" } as Intl.ResolvedDateTimeFormatOptions);
    const zone = () => (screen.getByLabelText("Workspace timezone") as HTMLSelectElement).value;

    await act(async () => { render(<SettingsScreen />); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Delivery/ })); });
    // The clock that counts today, whatever device is looking at it.
    expect(zone()).toBe("Asia/Kolkata");
    expect(screen.getByLabelText("Workspace timezone").tagName).toBe("SELECT");
    expect(screen.getByText("Quiet hours disabled")).toBeTruthy();
    // No save bar while nothing has changed.
    expect(screen.queryByRole("region", { name: "Unsaved quiet hours" })).toBeNull();

    fireEvent.click(screen.getByRole("switch", { name: "Hold automated DMs during quiet hours" }));
    // Not "enabled" until it is actually saved.
    expect(screen.queryByText("Quiet hours enabled")).toBeNull();
    expect(screen.getByText("Quiet hours on, not saved yet")).toBeTruthy();
    expect(zone()).toBe("Asia/Dubai");
    const bar = screen.getByRole("region", { name: "Unsaved quiet hours" });
    expect(bar.textContent).toContain("Unsaved changes");

    // Discard puts back what the server holds.
    fireEvent.click(within(bar).getByRole("button", { name: "Discard" }));
    expect(screen.getByText("Quiet hours disabled")).toBeTruthy();
    expect(zone()).toBe("Asia/Kolkata");
    expect((screen.getByRole("switch", { name: "Hold automated DMs during quiet hours" }) as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole("region", { name: "Unsaved quiet hours" })).toBeNull();

    fireEvent.click(screen.getByRole("switch", { name: "Hold automated DMs during quiet hours" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save changes" })); });
    expect(await screen.findByText("Quiet hours enabled")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Unsaved quiet hours" }).textContent).toContain("Saved.");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("saves a timezone on its own and keeps it when quiet hours are switched off", async () => {
    let saved: Record<string, unknown> = { data: { startHour: 22, endHour: 7, timezone: "Asia/Dubai" }, timezone: "Asia/Dubai" };
    const sent: unknown[] = [];
    stubSettingsFetch((url, init) => {
      if (url !== "/api/workspace/messaging") return undefined;
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as { startHour?: number; timezone: string };
        sent.push(body);
        saved = { data: body.startHour === undefined ? null : body, timezone: body.timezone };
      }
      return { body: saved };
    });
    const zone = () => screen.getByLabelText("Workspace timezone") as HTMLSelectElement;

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Delivery/ }));
    await vi.waitFor(() => expect(zone().value).toBe("Asia/Dubai"));
    fireEvent.click(screen.getByRole("switch", { name: "Hold automated DMs during quiet hours" }));
    expect(zone().value).toBe("Asia/Dubai");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save changes" })); });
    expect(await screen.findByText("Quiet hours disabled")).toBeTruthy();

    // Still there to change: the daily limit and the charts follow it too.
    expect(zone().disabled).toBe(false);
    fireEvent.change(zone(), { target: { value: "Europe/London" } });
    expect(screen.getByText("Quiet hours disabled")).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save changes" })); });
    expect(sent).toEqual([{ timezone: "Asia/Dubai" }, { timezone: "Europe/London" }]);
  });

  it("says when incoming messages could not be checked, and is healthy only when every channel answered", async () => {
    const page = { id: "fb_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" };
    const healthy = (id: string) => ({ body: { data: [{ id, status: "CONNECTED", requiredFields: ["comments"], subscribedFields: ["comments"], missingFields: [] }] } });
    let pages: ReturnType<Handler> = { status: 502, body: { error: "Bad gateway" } };
    let instagram: ReturnType<Handler> = { status: 502, body: { error: "Bad gateway" } };
    stubSettingsFetch((url) => (url.startsWith("/api/facebook/connection/health") ? pages : url.startsWith("/api/meta/connection/health") ? instagram : undefined), { connections: [creator], pages: [page] });

    await act(async () => { render(<SettingsScreen />); });
    const status = await screen.findByRole("group", { name: "Incoming messages status" });
    await vi.waitFor(() => expect(status.textContent).toContain("Incoming messages couldn’t be checked"));

    instagram = healthy("connection_1");
    await act(async () => { fireEvent.click(within(status).getByRole("button", { name: "Check again" })); });
    expect(status.textContent).toContain("Incoming messages couldn’t be checked");

    pages = healthy("fb_1");
    await act(async () => { fireEvent.click(within(status).getByRole("button", { name: "Check again" })); });
    expect(status.textContent).toBe("Incoming messages healthy");
  });

  it("does not keep checking incoming messages for ever when no answer comes", async () => {
    vi.useFakeTimers();
    stubSettingsFetch(() => undefined, { connections: [creator] });
    const answered = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => String(input).includes("/connection/health") ? noAnswer(init) : answered(input, init));

    await act(async () => { render(<SettingsScreen />); });
    const status = screen.getByRole("group", { name: "Incoming messages status" });
    expect(status.textContent).toContain("Checking incoming messages");
    await act(() => vi.advanceTimersByTimeAsync(16_000));
    expect(status.textContent).toContain("Incoming messages couldn’t be checked");
    expect(within(status).getByRole("button", { name: "Check again" })).toBeTruthy();
  });

  it("never offers placeholder quiet hours when the stored ones did not load", async () => {
    let answer: ReturnType<Handler> = { status: 503, body: { error: "Unavailable" } };
    const fetchMock = stubSettingsFetch((url) => (url === "/api/workspace/messaging" ? answer : undefined));

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Delivery/ }));
    const hours = screen.getByRole("region", { name: "Messaging hours" });
    // Nothing to switch or save while it is still loading either.
    expect(within(hours).getByLabelText("Loading quiet hours").getAttribute("aria-busy")).toBe("true");
    expect(within(hours).queryByRole("switch")).toBeNull();

    const alert = await within(hours).findByRole("alert");
    expect(alert.textContent).toContain("Your quiet hours didn’t load. What was saved still applies.");
    expect(within(hours).queryByRole("switch")).toBeNull();
    expect(hours.textContent).not.toMatch(/disabled|UTC/);

    answer = { body: { data: { startHour: 21, endHour: 7, timezone: "Asia/Kolkata" } } };
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect((await within(hours).findByRole("switch") as HTMLInputElement).checked).toBe(true);
    expect((within(hours).getByLabelText("Start time") as HTMLSelectElement).value).toBe("21");
    expect((within(hours).getByLabelText("Workspace timezone") as HTMLSelectElement).value).toBe("Asia/Kolkata");
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
  });

  it("shows a member the quiet hours without a way to change them", async () => {
    stubSettingsFetch((url) => (url === "/api/workspace/messaging" ? { body: { data: { startHour: 21, endHour: 7, timezone: "Asia/Kolkata" } } }
      : url.includes("/api/workspace/bootstrap") ? { body: { data: { email: "member@example.com", role: "MEMBER", plan: "free", mode: "configured" } } } : undefined));

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Delivery/ }));
    const hours = screen.getByRole("region", { name: "Messaging hours" });
    expect((await within(hours).findByRole("switch") as HTMLInputElement).disabled).toBe(true);
    for (const label of ["Start time", "End time", "Workspace timezone"]) expect((within(hours).getByLabelText(label) as HTMLSelectElement).disabled).toBe(true);
    expect(hours.textContent).toContain("Only workspace owners and admins can change it.");
  });

  it("describes demo mode in plain language", async () => {
    stubSettingsFetch((url) => (url === "/api/workspace/messaging" ? { body: { data: null } } : undefined), { mode: "demo" });

    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Delivery/ }));

    expect(await screen.findByText(/Live delivery isn't set up for this workspace yet/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/DATABASE_URL|credentials/);
  });
});

describe("SettingsScreen layout", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/settings");
  });

  it("opens on the list of sections on phones and drills into one", async () => {
    stubSettingsFetch(() => undefined);
    const { container } = await act(async () => render(<SettingsScreen />));
    const root = container.querySelector(".prefs");
    // A bare /settings is the section list (phones show only that).
    expect(root?.getAttribute("data-view")).toBe("index");

    fireEvent.click(screen.getByRole("button", { name: /Delivery/ }));
    expect(root?.getAttribute("data-view")).toBe("section");
    expect(screen.getByRole("link", { name: "Settings" }).getAttribute("href")).toBe("/settings");
  });

  it("treats a section link or an OAuth return as a section page", async () => {
    window.history.replaceState({}, "", "/settings?meta=connected");
    stubSettingsFetch(() => undefined);
    const { container } = await act(async () => render(<SettingsScreen />));
    expect(container.querySelector(".prefs")?.getAttribute("data-view")).toBe("section");
  });

  it("groups the nav into Workspace and Account, with one selected item", async () => {
    window.history.replaceState({}, "", "/settings?section=billing");
    stubSettingsFetch((url) => (url === "/api/billing"
      ? { body: { data: { catalog: [], canManage: true, billingConfigured: true, entitlementPlanKey: "free", deliveriesUsed: 0, subscription: null } } }
      : url.startsWith("/api/team") ? { status: 500, body: {} } : undefined));
    await act(async () => { render(<SettingsScreen />); });

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(nav.querySelector(".prefs-nav-tile")).toBeTruthy();
    expect(within(nav).getAllByRole("button").map((button) => button.querySelector(".prefs-nav-name")?.textContent))
      .toEqual(["Connections", "Delivery", "Team", "Claude", "General", "Billing", "Policies", "Security"]);
    expect(within(nav).getAllByRole("button").filter((button) => button.getAttribute("aria-pressed") === "true")).toHaveLength(1);
    expect(within(nav).getByRole("button", { name: /Billing/ }).classList.contains("is-active")).toBe(true);
    // A team that fails to load only leaves the seat meter out of Billing.
    expect(await screen.findByRole("heading", { name: "Plan and usage" })).toBeTruthy();
    expect(screen.queryByText(/Could not load team settings/)).toBeNull();
  });

  const claudeKeys = (url: string, init?: RequestInit) => {
    if (url !== "/api/workspace/mcp-keys") return undefined;
    const key = { id: "key_1", label: "Claude on my computer", canWrite: true, tokenPrefix: "lkapp_test00", createdAt: "2026-12-23T10:00:00.000Z", expiresAt: "2027-03-23T10:00:00.000Z", lastUsedAt: null, status: "ACTIVE", owner: { email: "owner@example.com", you: true } };
    return init?.method === "POST"
      ? { status: 201, body: { data: { key, token: "lkapp_test-key" } } }
      : { body: { data: { address: "https://app.example.com/api/mcp", days: [30, 90, 365], seesAll: true, keys: [] } } };
  };

  it("opens Claude from the list of sections, with its own Help topic", async () => {
    stubSettingsFetch(claudeKeys);
    await act(async () => { render(<SettingsScreen />); });
    expect(screen.getByRole("link", { name: "Need help?" }).getAttribute("href")).toBe("/help?topic=connecting-instagram");

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Claude/ })); });
    expect(push).toHaveBeenCalledWith("/settings?section=claude", { scroll: false });
    expect(screen.getByRole("region", { name: "Claude" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Make a key" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Need help?" }).getAttribute("href")).toBe("/help?topic=claude");
  });

  it("asks before another section takes a new key away that was not copied yet", async () => {
    window.history.replaceState({}, "", "/settings?section=claude");
    stubSettingsFetch(claudeKeys);
    await act(async () => { render(<SettingsScreen />); });
    await act(async () => { fireEvent.submit((await screen.findByRole("button", { name: "Make a key" })).closest("form")!); });
    expect(screen.getByRole("group", { name: "Your key is ready" })).toBeTruthy();

    // Its own button in the list changes nothing, so there is nothing to ask.
    const stay = answerConfirm(false);
    fireEvent.click(screen.getByRole("button", { name: /^Claude/ }));
    expect(stay).not.toHaveBeenCalled();

    push.mockReset();
    fireEvent.click(screen.getByRole("button", { name: /Security/ }));
    expect(stay).toHaveBeenCalledWith("You have not copied your new key yet, and it is not shown again. Leave without it?");
    expect(push).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Your key is ready" })).toBeTruthy();

    answerConfirm(true);
    fireEvent.click(screen.getByRole("button", { name: /Security/ }));
    expect(push).toHaveBeenCalledWith("/settings?section=security", { scroll: false });
    expect(screen.queryByRole("group", { name: "Your key is ready" })).toBeNull();
  });

  it("keeps sign-in and account links under Security", async () => {
    window.history.replaceState({}, "", "/settings?section=security");
    stubSettingsFetch(() => undefined);
    await act(async () => { render(<SettingsScreen />); });

    const security = screen.getByRole("region", { name: "Security" });
    expect(within(security).getByRole("link", { name: "Change password" }).getAttribute("href")).toBe("/profile");
    expect(within(security).getByRole("link", { name: "Manage sessions" }).getAttribute("href")).toBe("/profile");
    expect(within(security).getByRole("link", { name: /^Delete your data/ }).getAttribute("href")).toBe("/data-deletion");
  });

  it("marks the signed-in person in the member list", async () => {
    window.history.replaceState({}, "", "/settings?section=team");
    stubSettingsFetch((url) => (url.startsWith("/api/team/invitations")
      ? { body: { members: [{ email: "owner@example.com", role: "OWNER" }, { email: "helper@example.com", role: "MEMBER" }], invitations: [] } }
      : undefined));
    await act(async () => { render(<SettingsScreen />); });

    const members = await screen.findByRole("region", { name: /Members/ });
    await vi.waitFor(() => expect(within(screen.getByText("owner@example.com").closest("li")!).getByText("You")).toBeTruthy());
    expect(within(screen.getByText("helper@example.com").closest("li")!).queryByText("You")).toBeNull();
    expect(within(members).getByText("Owner")).toBeTruthy();
    // No pending invitations, so no empty group for them.
    expect(screen.queryByRole("region", { name: /Pending invitations/ })).toBeNull();
  });
});

describe("SettingsScreen Facebook Page picker failures", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.history.replaceState({}, "", "/settings");
  });

  const edge502 = () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError("Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"); } }) as unknown as Response;
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

  it("shows a readable message with Retry when the Page list fails, not a JSON error", async () => {
    window.history.replaceState({}, "", "/settings?facebook=select-page");
    const base = stubSettingsFetch(() => undefined).getMockImplementation()!;
    let failing = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("/api/facebook/oauth/pages")) return failing ? edge502() : ok({ data: [{ id: "page_1", name: "Acme Co" }] });
      return base(input, init);
    }));
    await act(async () => { render(<SettingsScreen />); });

    const alert = await screen.findByText(/Could not load your Facebook Pages/);
    expect(alert.textContent).not.toMatch(/JSON|token/);
    failing = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    const picker = await screen.findByLabelText("Choose Facebook Page");
    await vi.waitFor(() => expect(picker.textContent).toContain("Acme Co"));
    expect(screen.queryByText(/Could not load your Facebook Pages/)).toBeNull();
  });

  it("says so when the Page list gets no answer, and does not load for ever", async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/settings?facebook=select-page");
    const base = stubSettingsFetch(() => undefined).getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => String(input).startsWith("/api/facebook/oauth/pages") ? noAnswer(init) : base(input, init)));
    await act(async () => { render(<SettingsScreen />); });
    await act(() => vi.advanceTimersByTimeAsync(16_000));

    const alert = screen.getByText(/Could not reach Linkar to load your Facebook Pages\. Check your connection and try again\./);
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("does not report a connected Page as failed when the refresh after it fails", async () => {
    window.history.replaceState({}, "", "/settings?facebook=select-page");
    const base = stubSettingsFetch(() => undefined).getMockImplementation()!;
    let connected = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/facebook/oauth/pages")) return ok({ data: [{ id: "page_1", name: "Acme Co" }] });
      if (url.startsWith("/api/facebook/oauth/select")) {
        connected = true;
        return ok({ data: { pageId: "page_1" } });
      }
      // The Page is saved, but the refreshes after it hit an outage.
      if (connected && url.startsWith("/api/facebook/connection")) return edge502();
      return base(input, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => { render(<SettingsScreen />); });

    const connect = await screen.findByRole("button", { name: "Connect selected Page" });
    await vi.waitFor(() => expect((screen.getByLabelText("Choose Facebook Page") as HTMLSelectElement).value).toBe("page_1"));
    await act(async () => { fireEvent.click(connect); });
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/facebook/connection/health"))).toBe(true));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Connect selected Page" }).hasAttribute("disabled")).toBe(false));
    expect(screen.queryByText(/Could not connect/)).toBeNull();
    expect(screen.queryByText(/Could not load/)).toBeNull();
  });
});

describe("SettingsScreen connect banners and Reconnect links", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.replaceState({}, "", "/settings");
  });

  async function renderAt(search: string, options: Parameters<typeof stubSettingsFetch>[1] = {}, handler: Handler = () => undefined) {
    window.history.replaceState({}, "", `/settings${search}`);
    const fetchMock = stubSettingsFetch(handler, options);
    await act(async () => { render(<SettingsScreen />); });
    return fetchMock;
  }

  function banner(): string {
    return screen.getAllByRole("status").map((node) => node.textContent ?? "").join(" ");
  }

  it.each([
    ["limit-reached", /no room for another Instagram account/],
    ["plan-required", /plan does not include this/],
    ["unavailable", /could not check your sign-in just now/],
  ])("explains ?meta=%s instead of a generic status line", async (state, copy) => {
    await renderAt(`?meta=${state}`);
    expect(banner()).toMatch(copy);
    expect(banner()).not.toContain("Connection status updated.");
  });

  it("keeps internal details and review wording out of the Instagram banners", async () => {
    await renderAt("?meta=token-exchange");
    expect(banner()).toMatch(/Instagram could not finish signing in/);
    expect(banner()).not.toContain("{callbackUrl}");
    expect(banner()).not.toMatch(/Callback address/);
    cleanup();

    await renderAt("?meta=connected");
    expect(banner()).toMatch(/Instagram is connected/);
    expect(banner()).not.toMatch(/review testing/);
  });

  it.each([
    ["limit-reached", /no room for another Facebook Page/],
    ["plan-required", /plan does not include this/],
    ["forbidden", /Only workspace owners and admins can connect Facebook Pages/],
    ["unavailable", /could not check your sign-in just now/],
  ])("explains ?facebook=%s instead of a generic status line", async (state, copy) => {
    await renderAt(`?facebook=${state}`);
    expect(banner()).toMatch(copy);
    expect(banner()).not.toContain("Facebook connection status updated.");
  });

  it("names the account that came back, and the one still waiting when another one did", async () => {
    await renderAt("?meta=connected&name=shop.main&back=2");
    expect(banner()).toMatch(/@shop\.main is connected\. 2 automations that stopped when it was disconnected are back on\./);
    cleanup();

    await renderAt("?meta=different-account&name=my.other&wanted=shop.main");
    expect(banner()).toMatch(/signed you in as @my\.other, so nothing was changed\. To reconnect @shop\.main, press Reconnect again/);
    expect(banner()).not.toContain("Connection status updated.");
  });

  it("carries on what came back with a Page to the banner", async () => {
    await renderAt("?facebook=select-page", {}, (url, init) => {
      if (url.startsWith("/api/facebook/oauth/pages")) return { body: { data: [{ id: "page_1", name: "Acme Co" }] } };
      if (url.startsWith("/api/facebook/oauth/select") && init?.method === "POST") return { body: { connected: true, restored: 1, overLimit: 0 } };
      return undefined;
    });
    const connect = await screen.findByRole("button", { name: "Connect selected Page" });
    await vi.waitFor(() => expect((screen.getByLabelText("Choose Facebook Page") as HTMLSelectElement).value).toBe("page_1"));
    await act(async () => { fireEvent.click(connect); });
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/settings?facebook=connected&back=1"));
    cleanup();

    await renderAt("?facebook=connected&back=1");
    expect(banner()).toMatch(/ready to reply to comments\. The automation that stopped when it was disconnected is back on\./);
  });

  it("says a Page needs full control when none was found", async () => {
    await renderAt("?facebook=no-pages");
    expect(banner()).toMatch(/no Facebook Page you fully manage/);
    expect(banner()).toMatch(/full control of a Page/);
  });

  it("sends the account being reconnected with each Reconnect link", async () => {
    const page = { id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" };
    await renderAt("", { connections: [creator], pages: [page] });

    const instagramRow = (await screen.findByText("@creator")).closest("li")!;
    const facebookRow = screen.getByText("Acme Co").closest("li")!;
    expect(within(instagramRow).getByRole("link", { name: "Reconnect" }).getAttribute("href")).toBe("/api/meta/oauth/start?reconnect=connection_1");
    expect(within(facebookRow).getByRole("link", { name: "Reconnect" }).getAttribute("href")).toBe("/api/facebook/oauth/start?reconnect=fb_rec_1");
  });

  it("explains a full plan when connecting the chosen Page is refused", async () => {
    await renderAt("?facebook=select-page", {}, (url, init) => {
      if (url.startsWith("/api/facebook/oauth/pages")) return { body: { data: [{ id: "page_1", name: "Acme Co" }] } };
      if (url.startsWith("/api/facebook/oauth/select") && init?.method === "POST") return { status: 409, body: { error: "limit_reached", capability: "facebook", used: 1, limit: 1 } };
      return undefined;
    });

    const connect = await screen.findByRole("button", { name: "Connect selected Page" });
    await vi.waitFor(() => expect((screen.getByLabelText("Choose Facebook Page") as HTMLSelectElement).value).toBe("page_1"));
    await act(async () => { fireEvent.click(connect); });

    const alert = await screen.findByText(/no room for another Facebook Page/);
    expect(alert.closest("[role=alert]")).toBeTruthy();
    expect(alert.textContent).not.toMatch(/limit_reached|Limit reached/);
  });

  it("hides the Facebook Connect and Reconnect links from members, who cannot connect Pages", async () => {
    const page = { id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" };
    stubSettingsFetch((url) => (url.includes("/api/workspace/bootstrap")
      ? { body: { data: { email: "member@example.com", role: "MEMBER", plan: "free", mode: "configured" } } }
      : undefined), { pages: [page] });
    await act(async () => { render(<SettingsScreen />); });

    const facebookCard = await screen.findByRole("region", { name: "Facebook Pages" });
    await within(facebookCard).findByText("Acme Co");
    expect(within(facebookCard).queryByRole("link", { name: "Reconnect" })).toBeNull();
    expect(within(facebookCard).queryByRole("link", { name: /Connect another Page/ })).toBeNull();
    expect(facebookCard.querySelector('a[href^="/api/facebook/oauth/start"]')).toBeNull();
  });

  it("hides the empty-state Facebook Connect link from members and says who can connect", async () => {
    stubSettingsFetch((url) => (url.includes("/api/workspace/bootstrap")
      ? { body: { data: { email: "member@example.com", role: "MEMBER", plan: "free", mode: "configured" } } }
      : undefined));
    await act(async () => { render(<SettingsScreen />); });

    const facebookCard = await screen.findByRole("region", { name: "Facebook Pages" });
    await within(facebookCard).findByText("No Page connected");
    expect(within(facebookCard).queryByRole("link", { name: /Connect a Facebook Page/ })).toBeNull();
    expect(facebookCard.textContent).toMatch(/Only workspace owners and admins can connect a Facebook Page/);
  });
});
