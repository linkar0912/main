// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BILLING_PLANS } from "@/src/lib/billing/catalog";
import { clearWorkspaceDataCache } from "@/src/lib/client/workspace-data";
import { facebookPagesWaiting } from "./marketing/facebook-availability";

vi.mock("@/src/lib/facebook/availability", () => import("@/src/test/facebook-waiting"));
const query = { current: "" };
vi.mock("next/navigation", () => ({
  usePathname: () => "/automations/new",
  useSearchParams: () => new URLSearchParams(query.current),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
const identity: { facebookPages: boolean | null } = { facebookPages: false };
vi.mock("./app-shell", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./app-shell")>()),
  useAccountIdentity: () => ({ email: "me@acme.test", plan: "free", role: "OWNER", supportEmail: "", mode: "configured", onboarding: null, limits: null, ...identity }),
}));

const { AutomationBuilder } = await import("./automation-builder");
const { BillingSettings } = await import("./billing-settings");
const { DashboardScreen } = await import("./dashboard-screen");
const { HelpScreen } = await import("./help-screen");
const { SettingsScreen } = await import("./settings-screen");
const { TemplatePickerModal } = await import("./template-picker-modal");
const { workspaceActions } = await import("./command-palette-items");

const WAITING = facebookPagesWaiting!;
let pages: object[];

beforeEach(() => {
  identity.facebookPages = false;
  query.current = "";
  pages = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/workspace/bootstrap") return Response.json({ data: { email: "me@acme.test", role: "OWNER", plan: "free", mode: "configured" } });
    if (url === "/api/facebook/connection") return Response.json({ data: pages });
    if (url === "/api/billing") return Response.json({ data: { catalog: Object.values(BILLING_PLANS), canManage: true, billingConfigured: true, entitlementPlanKey: "free", deliveriesUsed: 0, subscription: null } });
    if (url === "/api/meta/connection") return Response.json({ data: [{ id: "ig_1", igUserId: "ig_1", username: "studio", status: "CONNECTED", connectedAt: "2026-12-01T10:00:00.000Z" }] });
    return Response.json({ data: [] });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearWorkspaceDataCache();
});

/** The screens as they were: for workspaces with a Page, and once Meta approves. */
const offered = () => { identity.facebookPages = true; };

describe("the builder", () => {
  it("has no channel to choose in a new workspace, and says why", async () => {
    render(<AutomationBuilder variant="classic" />);
    expect((await screen.findByTestId("instagram-account-used")).textContent).toContain("@studio");
    expect(screen.queryByRole("radio", { name: /Facebook Page/ })).toBeNull();
    expect(screen.queryByRole("radio", { name: /^Instagram/ })).toBeNull();
    expect(screen.getByText(WAITING)).toBeTruthy();
  });

  it("shows neither until it is known", async () => {
    identity.facebookPages = null;
    render(<AutomationBuilder variant="classic" />);
    await screen.findByTestId("instagram-account-used");
    expect(screen.queryByRole("radio", { name: /Facebook Page/ })).toBeNull();
    expect(screen.queryByText(WAITING)).toBeNull();
  });

  it("keeps the choice for a workspace that has a Page or had one", async () => {
    offered();
    render(<AutomationBuilder variant="classic" />);
    await screen.findByTestId("instagram-account-used");
    expect(screen.getByRole("radio", { name: /Facebook Page/ })).toBeTruthy();
    expect(screen.queryByText(WAITING)).toBeNull();
  });

  // A link kept from before, with a Page in its address.
  it("sends nobody to Settings for a Page that cannot be connected", async () => {
    render(<AutomationBuilder variant="classic" initialName="Prices" initialFacebookPageId="123" />);
    expect(await screen.findByText(WAITING)).toBeTruthy();
    expect(screen.queryByRole("link", { name: /connect a facebook page/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    expect((await screen.findByRole("alert")).textContent).toBe("Choose Instagram for now.");

    fireEvent.click(screen.getByRole("radio", { name: /^Instagram/ }));
    expect(await screen.findByTestId("instagram-account-used")).toBeTruthy();
  });
});

describe("Settings", () => {
  it("says why a Page cannot be connected, without a button that ends in a refusal", async () => {
    render(<SettingsScreen />);
    expect((await screen.findByText(WAITING)).closest("[data-channel-card]")?.getAttribute("data-channel-card")).toBe("facebook");
    expect(screen.queryByRole("link", { name: /Connect a Facebook Page/ })).toBeNull();
  });

  it("keeps the button where Pages are offered", async () => {
    offered();
    render(<SettingsScreen />);
    expect((await screen.findByRole("link", { name: /Connect a Facebook Page/ })).getAttribute("href")).toBe("/api/facebook/oauth/start");
    expect(screen.queryByText(WAITING)).toBeNull();
  });

  it("explains a connect link that was refused", async () => {
    query.current = "facebook=waiting-for-meta";
    render(<SettingsScreen />);
    await waitFor(() => expect(document.querySelector(".notice-banner")?.textContent).toBe(WAITING));
  });
});

describe("Billing", () => {
  const plans = () => screen.findByLabelText("Creator limits");

  it("counts no Pages in a plan that cannot use them, and says why", async () => {
    render(<BillingSettings usage={{ instagram: 1, facebook: 0 }} />);
    expect((await plans()).textContent).toMatch(/2 Instagram accounts/);
    expect((await plans()).textContent).not.toMatch(/Facebook/);
    expect(screen.queryByRole("progressbar", { name: /Facebook Pages/ })).toBeNull();
    expect(screen.getByText(WAITING, { exact: false })).toBeTruthy();
  });

  it("counts them where Pages are offered", async () => {
    offered();
    render(<BillingSettings usage={{ instagram: 1, facebook: 1 }} />);
    expect((await plans()).textContent).toMatch(/2 \+ 2 Instagram \+ Facebook/);
    expect(screen.getByRole("progressbar", { name: /Facebook Pages/ })).toBeTruthy();
    expect(screen.queryByText(WAITING, { exact: false })).toBeNull();
  });
});

describe("other places", () => {
  it("Help says that new Pages have to wait and connected ones go on", () => {
    render(<HelpScreen supportEmail="" />);
    fireEvent.click(screen.getByText("Can I connect a Facebook Page?"));
    expect(screen.getByText(WAITING, { exact: false }).textContent).toMatch(/already connected keep replying/);
    fireEvent.click(screen.getByText("What's the fastest way to get value out of it?"));
    expect(screen.getByText(/Three steps/).textContent).not.toMatch(/Facebook/);
  });

  it("start with Instagram: templates, Home and the search window", async () => {
    render(<TemplatePickerModal onClose={() => undefined} />);
    expect(screen.queryByRole("group", { name: "Automation channel" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Write your own comment campaign/ })).toBeTruthy();
    cleanup();

    await act(async () => { render(<DashboardScreen initialAutomations={[]} />); });
    expect(screen.getByRole("heading", { name: "Connect your Instagram account" })).toBeTruthy();

    const ids = (facebookPages: boolean) => workspaceActions({ facebookPages }).map((action) => action.id);
    expect(ids(false)).not.toContain("action:connect-facebook");
    expect(ids(true)).toContain("action:connect-facebook");
  });

  it("offer both where Pages are offered", async () => {
    offered();
    render(<TemplatePickerModal onClose={() => undefined} />);
    expect(screen.getByRole("group", { name: "Automation channel" })).toBeTruthy();
    cleanup();
    await act(async () => { render(<DashboardScreen initialAutomations={[]} />); });
    expect(screen.getByRole("heading", { name: "Connect Instagram or a Facebook Page" })).toBeTruthy();
  });
});
