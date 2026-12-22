// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navigation = vi.hoisted(() => ({ pathname: "/dashboard" }));

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));

vi.mock("next/navigation", () => ({ usePathname: () => navigation.pathname, useRouter: () => router }));

const { AppShell } = await import("./app-shell");
const { watchSession } = await import("@/src/lib/client/session");
const { invalidateWorkspaceResource, notifyWorkspaceChanged } = await import("@/src/lib/client/workspace-data");
const { contactEdits } = await import("@/src/lib/client/contact-edits");
const { OnboardingScreen } = await import("./onboarding/onboarding-screen");
const {
  deferOnboarding,
  ONBOARDING_DEFERRED_KEY,
  ONBOARDING_IDENTITY_KEY,
  ONBOARDING_NOT_REQUIRED_KEY,
  readOnboardingDeferral,
  rememberOnboardingNotRequired,
} = await import("@/src/lib/onboarding/redirect");
const { renderToString } = await import("react-dom/server");

const requiredOnboarding = { required: true, flow: "owner", invite: false, planCard: false, goals: [], displayName: null };

function stubShellFetch(role = "MEMBER", igAvatarUrl: string | null = null, platformOwner = false) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/workspace/bootstrap")) {
      return {
        ok: true,
        json: async () => ({ data: { email: "alex.rivera@example.com", role, plan: "free", igAvatarUrl, platformOwner } }),
      } as Response;
    }
    if (url.includes("/api/contacts")) {
      return { ok: true, json: async () => ({ data: { count: 3 } }) } as Response;
    }
    if (url.includes("/api/meta/connection") || url.includes("/api/facebook/connection")) {
      return { ok: true, json: async () => ({ data: [] }) } as Response;
    }
    throw new Error(`Unexpected fetch to ${url}`);
  }));
}

describe("AppShell", () => {
  beforeEach(() => {
    vi.stubGlobal("scrollTo", vi.fn());
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.style.overflow = "";
    navigation.pathname = "/dashboard";
    window.sessionStorage.clear();
  });

  it("resets workspace pages to the top after route changes", () => {
    stubShellFetch();
    const scrollTo = vi.mocked(window.scrollTo);

    const view = render(<AppShell><main>Dashboard</main></AppShell>);
    scrollTo.mockClear();

    navigation.pathname = "/settings";
    view.rerender(<AppShell><main>Settings</main></AppShell>);

    expect(scrollTo).toHaveBeenCalledWith({ top: 0, left: 0, behavior: "instant" });
  });

  it("names the open workspace and offers the others to someone in more than one", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => ({
      ok: true,
      json: async () => ({
        data: String(input).includes("/api/workspace/bootstrap")
          ? { email: "alex.rivera@example.com", role: "MEMBER", plan: "free", platformOwner: false, workspaceId: "ws_b", workspaces: [{ id: "ws_a", name: "Alex's shop", open: true }, { id: "ws_b", name: "Priya's bakery", open: true }] }
          : [],
      }),
    } as Response)));
    render(<AppShell><main>Workspace</main></AppShell>);

    expect((await within(screen.getByRole("complementary", { name: "Workspace sidebar" })).findByText("Priya's bakery")).className).toBe("sidebar-workspace");
    fireEvent.click(await screen.findByRole("button", { name: "Account menu" }));
    expect(screen.getAllByRole("menuitemradio").map((item) => [item.textContent, item.getAttribute("aria-checked")])).toEqual([["Alex's shop", "false"], ["Priya's bakery", "true"]]);
  });

  it("leaves the scroll alone for a section in the address, and on Back", async () => {
    stubShellFetch();
    const scrollTo = vi.mocked(window.scrollTo);
    const open = (path: string) => {
      navigation.pathname = path.split("#")[0];
      window.history.pushState(null, "", path);
      view.rerender(<AppShell><section id="tracked-links">{path}</section></AppShell>);
    };
    const view = render(<AppShell><main>Dashboard</main></AppShell>);
    await screen.findByText("Dashboard");

    try {
      scrollTo.mockClear();
      open("/insights#tracked-links");
      expect(scrollTo).not.toHaveBeenCalled();
      // Nothing by that name on the page.
      open("/contacts#gone");
      expect(scrollTo).toHaveBeenCalledOnce();

      scrollTo.mockClear();
      window.history.replaceState(null, "", "/automations");
      window.dispatchEvent(new PopStateEvent("popstate"));
      navigation.pathname = "/automations";
      view.rerender(<AppShell><main>List</main></AppShell>);
      expect(scrollTo).not.toHaveBeenCalled();

      // The next link starts at the top again.
      open("/automations/1");
      open("/automations");
      expect(scrollTo).toHaveBeenCalledTimes(2);
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("shows the signed-in user's actual workspace role", async () => {
    stubShellFetch("MEMBER");

    render(<AppShell><main>Workspace</main></AppShell>);

    // The account menu moved to the top bar; its head names the role.
    fireEvent.click(await screen.findByRole("button", { name: "Account menu" }));
    expect(await screen.findByText("Member · Free plan")).toBeTruthy();
    expect(screen.queryByText(/^Owner/)).toBeNull();
    expect(screen.getByRole("menuitem", { name: "My profile" }).getAttribute("href")).toBe("/profile");
    expect(screen.queryByTitle("Open my profile")).toBeNull();
  });

  it("shows only the profile picture as the account button, with the plan in plain words inside", async () => {
    stubShellFetch("OWNER");
    render(<AppShell><main>Workspace</main></AppShell>);

    const account = await screen.findByRole("button", { name: "Account menu" });
    expect(account.closest("header")?.className).toContain("app-topbar");
    // Avatar only: no plan sticker, name or caret in the button.
    expect(account.querySelector(".plan-tag")).toBeNull();
    expect(account.querySelector("svg.lucide-chevron-down")).toBeNull();
    expect(account.textContent?.trim()).toMatch(/^.?$/);
    expect(account.querySelector(".avatar")).toBeTruthy();

    fireEvent.click(account);
    const menu = document.getElementById("account-menu") as HTMLElement;
    expect(menu.querySelector(".plan-tag")).toBeNull();
    expect(menu.textContent).toContain("Owner · Free plan");
    const rows = Array.from(menu.querySelectorAll(".menu-item")).map((row) => row.textContent?.trim());
    expect(rows).toEqual(["My profile", "Settings", "Billing", "Dark mode", "Help", "Sign out"]);
    expect(screen.getByRole("menuitem", { name: "Billing" }).getAttribute("href")).toBe("/settings?section=billing");
    const theme = screen.getByRole("menuitemcheckbox", { name: "Dark mode" });
    expect(theme.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(theme);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(theme.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(theme);
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it("opens the command palette from the search field, ⌘K, Ctrl K and /", async () => {
    stubShellFetch();
    render(<AppShell><main><input aria-label="Page field" /></main></AppShell>);
    await screen.findByRole("button", { name: "Account menu" });

    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    // The palette is loaded on demand (next/dynamic), so the first open waits for it.
    expect(await screen.findByRole("dialog", { name: "Search Linkar" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox")));
    fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search Linkar" })).toBeNull());

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.getByRole("dialog", { name: "Search Linkar" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search Linkar" })).toBeNull());

    // "/" opens it, except while typing in a field.
    fireEvent.keyDown(screen.getByLabelText("Page field"), { key: "/" });
    expect(screen.queryByRole("dialog", { name: "Search Linkar" })).toBeNull();
    fireEvent.keyDown(document.body, { key: "/" });
    expect(screen.getByRole("dialog", { name: "Search Linkar" })).toBeTruthy();
  });

  it("finds pages from the palette and opens them with the keyboard", async () => {
    stubShellFetch();
    router.push.mockClear();
    render(<AppShell><main>Workspace</main></AppShell>);
    await screen.findByRole("button", { name: "Account menu" });

    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "billing" } });
    const first = screen.getAllByRole("option")[0];
    expect(first.textContent).toContain("Billing");
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(first.id);

    fireEvent.keyDown(input, { key: "Enter" });
    expect(router.push).toHaveBeenCalledWith("/settings?section=billing");
  });

  it("lists every way to create from the + menu", async () => {
    stubShellFetch();
    render(<AppShell><main>Workspace</main></AppShell>);
    await screen.findByRole("button", { name: "Account menu" });

    fireEvent.click(screen.getByRole("button", { name: "More ways to create" }));
    const menu = document.getElementById("create-menu") as HTMLElement;
    expect(within(menu).getByRole("menuitem", { name: /^New automation/ }).getAttribute("href")).toBe("/automations/new");
    expect(within(menu).getByRole("menuitem", { name: /^Quick automation/ }).getAttribute("href")).toBe("/quick-automation");
    expect(within(menu).getByRole("menuitem", { name: /^From a template/ }).tagName).toBe("BUTTON");
    expect(within(menu).getByRole("menuitem", { name: /^New tracked link/ }).getAttribute("href")).toBe("/insights?new=link#tracked-links");
    expect(within(menu).getByRole("menuitem", { name: /^New broadcast/ }).getAttribute("href")).toBe("/automations/broadcasts#new-broadcast");
  });

  it("drives the + menu from the keyboard: arrows wrap, Home/End jump, letters jump, Tab closes", async () => {
    stubShellFetch();
    render(<AppShell><main>Workspace</main></AppShell>);
    await screen.findByRole("button", { name: "Account menu" });

    const caret = screen.getByRole("button", { name: "More ways to create" });
    expect(caret.getAttribute("aria-haspopup")).toBe("menu");
    fireEvent.keyDown(caret, { key: "ArrowDown" });
    const menu = screen.getByRole("menu", { name: "More ways to create" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items.every((item) => item.tabIndex === -1)).toBe(true);
    expect(document.activeElement).toBe(items[0]);
    const press = (key: string) => fireEvent.keyDown(document.activeElement as HTMLElement, { key });

    press("ArrowUp");
    expect(document.activeElement).toBe(items[items.length - 1]);
    press("ArrowDown");
    expect(document.activeElement).toBe(items[0]);
    press("End");
    expect(document.activeElement).toBe(items[items.length - 1]);
    press("Home");
    press("ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    press("f");
    expect(document.activeElement?.textContent).toMatch(/^From a template/);
    press("n");
    expect(document.activeElement?.textContent).toMatch(/^New tracked link/);
    press("Tab");
    await waitFor(() => expect(document.getElementById("create-menu")).toBeNull());
    expect(caret.getAttribute("aria-expanded")).toBe("false");
  });

  it("renders the Linkar mark beside the wordmark in the sidebar", async () => {
    stubShellFetch();

    render(<AppShell><main>Workspace</main></AppShell>);

    await screen.findByRole("button", { name: "Account menu" });
    expect(document.querySelector(".sidebar-brand svg.brand-mark")).toBeTruthy();
    expect(screen.getAllByText("Linkar").length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Linkar" }).getAttribute("href")).toBe("/dashboard");
  });

  it("shows the connected Instagram avatar on the identity card", async () => {
    stubShellFetch("OWNER", "https://cdn.instagram.com/dp.jpg");

    render(<AppShell><main>Workspace</main></AppShell>);

    // The picture is the whole account button (named "Account menu").
    const account = await screen.findByRole("button", { name: "Account menu" });
    expect(account.querySelector("img.avatar")?.getAttribute("src")).toBe("https://cdn.instagram.com/dp.jpg");
  });

  it("keeps primary navigation focused on automations, insights, and quick setup", async () => {
    stubShellFetch();
    render(<AppShell><main>Workspace</main></AppShell>);

    await screen.findByRole("button", { name: "Account menu" });
    const navigation = screen.getByRole("navigation", { name: "Workspace sections" });
    expect(within(navigation).getByRole("link", { name: "Quick automation" }).getAttribute("href")).toBe("/quick-automation");
    expect(within(navigation).getByRole("link", { name: "Insights" }).getAttribute("href")).toBe("/insights");
    expect(within(navigation).queryByRole("link", { name: "Sequences" })).toBeNull();
    expect(within(navigation).queryByRole("link", { name: "Broadcasts" })).toBeNull();
  });

  it("keeps pricing out of the account destinations", async () => {
    stubShellFetch();
    render(<AppShell><main>Workspace</main></AppShell>);

    await screen.findByRole("button", { name: "Account menu" });
    const account = screen.getByRole("navigation", { name: "Account" });
    expect(within(account).queryByRole("link", { name: "Pricing" })).toBeNull();
  });

  it("keeps the signed-in footer compact without duplicate resource links", async () => {
    stubShellFetch();
    render(<AppShell><main>Workspace</main></AppShell>);

    await screen.findByRole("button", { name: "Account menu" });
    expect(screen.queryByRole("navigation", { name: "Workspace resources" })).toBeNull();
    // The copyright footer was dropped: the sidebar account block is the only chrome.
    expect(document.querySelector(".app-footer")).toBeNull();
  });

  it("shows the operator-console link only to an allowlisted platform owner", async () => {
    stubShellFetch("OWNER", null, true);
    render(<AppShell><main>Workspace</main></AppShell>);

    expect((await screen.findByRole("link", { name: "Admin" })).getAttribute("href")).toBe("/admin");

    cleanup();
    stubShellFetch("OWNER", null, false);
    render(<AppShell><main>Workspace</main></AppShell>);
    await screen.findByRole("button", { name: "Account menu" });
    expect(screen.queryByRole("link", { name: "Admin" })).toBeNull();
  });

  it("closes the mobile drawer with Escape and restores page scrolling", async () => {
    stubShellFetch();
    render(<AppShell><main>Workspace</main></AppShell>);

    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    const sidebar = screen.getByLabelText("Workspace sidebar");
    expect(sidebar.getAttribute("data-open")).toBe("true");
    expect(document.body.style.overflow).toBe("hidden");
    expect(document.activeElement).toBe(sidebar);

    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => {
      expect(screen.getByLabelText("Workspace sidebar").getAttribute("data-open")).toBe("false");
    });
    expect(document.body.style.overflow).toBe("");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open navigation" }));
  });

  it("makes the page inert while open and restores focus when the scrim closes it", async () => {
    stubShellFetch();
    render(<AppShell><main>Workspace</main></AppShell>);

    const menuButton = screen.getByRole("button", { name: "Open navigation" });
    fireEvent.click(menuButton);

    const mainContent = document.querySelector(".main-content");
    expect(mainContent?.hasAttribute("inert")).toBe(true);
    fireEvent.click(document.querySelector(".scrim") as HTMLElement);

    await waitFor(() => expect(document.activeElement).toBe(menuButton));
    expect(mainContent?.hasAttribute("inert")).toBe(false);
  });

  it("gives the open drawer a visible close button of its own", async () => {
    stubShellFetch();
    render(<AppShell><main>Workspace</main></AppShell>);

    const menuButton = screen.getByRole("button", { name: "Open navigation" });
    fireEvent.click(menuButton);
    // The scrim is pointer-only; the labelled button is the one way out for keyboards.
    expect(screen.getAllByRole("button", { name: "Close navigation" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Close navigation" }));

    await waitFor(() => {
      expect(screen.getByLabelText("Workspace sidebar").getAttribute("data-open")).toBe("false");
    });
    expect(document.activeElement).toBe(menuButton);
    expect(screen.queryByRole("button", { name: "Close navigation" })).toBeNull();
  });

  it("gives page content one main landmark and a skip link to it", async () => {
    stubShellFetch();
    render(<AppShell><div>Workspace</div></AppShell>);

    const main = screen.getByRole("main");
    expect(main.id).toBe("main-content");
    const skip = screen.getByRole("link", { name: "Skip to content" });
    expect(skip.getAttribute("href")).toBe("#main-content");
    // First in the tab order, ahead of the sidebar.
    expect(document.querySelector("a[href], button")).toBe(skip);
    await screen.findByRole("button", { name: "Account menu" });
    await waitFor(() => expect(main.textContent).toContain("Workspace"));
  });

  it("follows the menu button pattern for the account menu and returns focus to its button on Escape", async () => {
    stubShellFetch();
    render(<AppShell><main>Workspace</main></AppShell>);
    await screen.findByRole("button", { name: "Account menu" });

    const toggle = screen.getByRole("button", { name: "Account menu" });
    expect(toggle.getAttribute("aria-haspopup")).toBe("menu");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // Enter and Space reach the button as a click: it opens on the first row.
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe("account-menu");
    const menu = screen.getByRole("menu", { name: "Account menu" });
    expect(menu.id).toBe("account-menu");
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "My profile" }));
    const rows = [
      ...within(menu).getAllByRole("menuitem"),
      ...within(menu).getAllByRole("menuitemcheckbox"),
    ].map((row) => row.textContent?.trim());
    expect(rows.sort()).toEqual(["Billing", "Dark mode", "Help", "My profile", "Settings", "Sign out"]);

    const press = (key: string) => fireEvent.keyDown(document.activeElement as HTMLElement, { key });
    press("ArrowDown");
    press("ArrowDown");
    press("ArrowDown");
    expect(document.activeElement).toBe(within(menu).getByRole("menuitemcheckbox", { name: "Dark mode" }));
    press("s");
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Sign out" }));
    press("s");
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Settings" }));
    press("ArrowUp");
    press("ArrowUp");
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Sign out" }));

    press("Escape");
    await waitFor(() => expect(document.getElementById("account-menu")).toBeNull());
    expect(document.activeElement).toBe(toggle);

    // Arrow Up on the button opens on the last row.
    fireEvent.keyDown(toggle, { key: "ArrowUp" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Sign out" }));
  });

  it("re-reads the workspace identity when another screen reports a change", async () => {
    let plan = "free";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/workspace/bootstrap")) {
        return { ok: true, json: async () => ({ data: { email: "alex.rivera@example.com", role: "OWNER", plan, platformOwner: false } }) } as Response;
      }
      throw new Error(`Unexpected fetch to ${url}`);
    }));
    render(<AppShell><main>Workspace</main></AppShell>);
    fireEvent.click(await screen.findByRole("button", { name: "Account menu" }));
    expect(await screen.findByText("Owner · Free plan")).toBeTruthy();

    plan = "growth";
    await act(async () => { notifyWorkspaceChanged(); });

    expect(await screen.findByText("Owner · Growth plan")).toBeTruthy();
  });

  it("sends someone who still needs onboarding there, and leaves everyone else alone", async () => {
    router.replace.mockClear();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/workspace/bootstrap")) {
        return { ok: true, json: async () => ({ data: { email: "new.owner@example.com", role: "OWNER", plan: "free", onboarding: { required: true, flow: "owner", invite: false, planCard: false, goals: [], displayName: null } } }) } as Response;
      }
      return { ok: true, json: async () => ({ data: [] }) } as Response;
    }));
    render(<AppShell><p>Home content</p></AppShell>);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/onboarding"));
    // The page underneath never flashes before the redirect lands.
    expect(screen.queryByText("Home content")).toBeNull();
  });

  it("holds the page behind a skeleton until the onboarding decision, then remembers it for this tab", async () => {
    let answer: ((response: Response) => void) | undefined;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes("/api/workspace/bootstrap")) return new Promise<Response>((resolve) => { answer = resolve; });
      return Promise.resolve({ ok: true, json: async () => ({ data: [] }) } as Response);
    }));
    render(<AppShell><p>Home content</p></AppShell>);

    // The page (and its own requests) waits while the redirect is undecided.
    expect(screen.queryByText("Home content")).toBeNull();
    expect(screen.getByRole("region", { name: "Loading Home" })).toBeTruthy();
    await act(async () => {
      answer?.({ ok: true, json: async () => ({ data: { email: "owner@example.com", role: "OWNER", plan: "free", onboarding: { ...requiredOnboarding, required: false } } }) } as Response);
    });
    expect(await screen.findByText("Home content")).toBeTruthy();
    expect(window.sessionStorage.getItem(ONBOARDING_NOT_REQUIRED_KEY)).toBe("1");

    // Next time in this tab the page shows at once, without waiting.
    cleanup();
    invalidateWorkspaceResource("bootstrap");
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    render(<AppShell><p>Home content</p></AppShell>);
    expect(screen.getByText("Home content")).toBeTruthy();
  });

  it("holds the page on a client-side arrival from /onboarding while the URL has not caught up yet", async () => {
    router.replace.mockClear();
    // Next commits the new URL after the first render, so the shell mounts
    // with the router on /dashboard and window.location still on /onboarding.
    window.history.pushState({}, "", "/onboarding");
    const pageMounts = vi.fn();
    function HomePage() {
      useEffect(() => pageMounts(), []);
      return <p>Home content</p>;
    }
    let answer: ((response: Response) => void) | undefined;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes("/api/workspace/bootstrap")) return new Promise<Response>((resolve) => { answer = resolve; });
      return Promise.resolve({ ok: true, json: async () => ({ data: [] }) } as Response);
    }));
    try {
      render(<AppShell><HomePage /></AppShell>);
      expect(screen.getByRole("region", { name: "Loading Home" })).toBeTruthy();
      // The commit moves the URL on; the bootstrap answers after that.
      window.history.pushState({}, "", "/dashboard");
      await act(async () => {
        answer?.({ ok: true, json: async () => ({ data: { email: "new.owner@example.com", role: "OWNER", plan: "free", onboarding: requiredOnboarding } }) } as Response);
      });
      await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/onboarding"));
      // The page never mounted, so none of its own requests went out.
      expect(pageMounts).not.toHaveBeenCalled();
      expect(screen.queryByText("Home content")).toBeNull();
    } finally {
      window.history.pushState({}, "", "/");
    }
  });

  it("drops another account's deferral on this tab and still sends a new account into onboarding", async () => {
    router.replace.mockClear();
    stubShellFetch("OWNER");
    render(<AppShell><p>Home content</p></AppShell>);
    await screen.findByRole("button", { name: "Account menu" });
    // That account's onboarding could not load, so it was deferred.
    deferOnboarding();
    contactEdits.change("contact_1", () => ({ notes: { value: "Half a note", base: "" } }));
    cleanup();
    render(<AppShell><p>Home content</p></AppShell>);
    await screen.findByRole("button", { name: "Account menu" });
    expect(contactEdits.get("contact_1").notes?.value).toBe("Half a note");
    cleanup();

    invalidateWorkspaceResource("bootstrap");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/workspace/bootstrap")) {
        return { ok: true, json: async () => ({ data: { email: "someone.else@example.com", role: "OWNER", plan: "free", onboarding: requiredOnboarding } }) } as Response;
      }
      return { ok: true, json: async () => ({ data: [] }) } as Response;
    }));
    render(<AppShell><p>Home content</p></AppShell>);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/onboarding"));
    expect(readOnboardingDeferral()).toBeNull();
    expect(contactEdits.get("contact_1")).toEqual({});
  });

  it("shows the page when the bootstrap fails, and never redirects on an error", async () => {
    router.replace.mockClear();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 502, json: async () => ({}) }) as Response));
    render(<AppShell><p>Home content</p></AppShell>);
    expect(await screen.findByText("Home content")).toBeTruthy();
    expect(await screen.findByText("Account unavailable")).toBeTruthy();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("offers a way to sign in when a screen finds the session ended, and takes it back once signed in", async () => {
    window.history.replaceState(null, "", "/contacts?status=NEW");
    let signedIn = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => signedIn
      ? Response.json({ data: String(input).includes("bootstrap") ? { email: "alex.rivera@example.com", role: "OWNER", plan: "free" } : [] })
      : Response.json({ error: "Unauthorized" }, { status: 401 })));
    // The shell started listening when its module loaded; this test's fetch came later.
    watchSession();
    render(<AppShell><p>Contacts</p></AppShell>);

    const link = await screen.findByRole("link", { name: "Sign in" });
    expect(link.getAttribute("href")).toBe("/login?next=%2Fcontacts%3Fstatus%3DNEW");

    signedIn = true;
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(await screen.findByRole("button", { name: "Account menu" })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull());
  });

  it("hydrates server-rendered page content as it is", async () => {
    stubShellFetch("OWNER");
    const consoleError = vi.spyOn(console, "error");
    const container = document.createElement("div");
    container.innerHTML = renderToString(<AppShell><p>Home content</p></AppShell>);
    expect(container.textContent).toContain("Home content");
    document.body.appendChild(container);
    render(<AppShell><p>Home content</p></AppShell>, { container, hydrate: true });
    expect(screen.getByText("Home content")).toBeTruthy();
    await screen.findByRole("button", { name: "Account menu" });
    expect(screen.getByText("Home content")).toBeTruthy();
    expect(consoleError.mock.calls.filter((call) => /hydrat/i.test(String(call[0])))).toEqual([]);
  });

  it("does not bounce back to onboarding after its load failed and Go to Home was pressed", async () => {
    router.push.mockClear();
    router.replace.mockClear();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 502, json: async () => ({}) }) as Response));
    render(<OnboardingScreen />);
    fireEvent.click(await screen.findByRole("button", { name: "Go to Home" }));
    expect(router.push).toHaveBeenCalledWith("/dashboard");
    expect(readOnboardingDeferral()).not.toBeNull();
    cleanup();

    // The bootstrap still says onboarding is required (only /api/onboarding is failing).
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/workspace/bootstrap")) {
        return { ok: true, json: async () => ({ data: { email: "new.owner@example.com", role: "OWNER", plan: "free", onboarding: requiredOnboarding } }) } as Response;
      }
      return { ok: true, json: async () => ({ data: [] }) } as Response;
    }));
    render(<AppShell><p>Home content</p></AppShell>);
    expect(screen.getByText("Home content")).toBeTruthy();
    await screen.findByRole("button", { name: "Account menu" });
    await act(async () => { await Promise.resolve(); });
    expect(router.replace).not.toHaveBeenCalledWith("/onboarding");
    expect(screen.getByText("Home content")).toBeTruthy();
  });

  it("re-reads the shell payload on window focus at most once a minute, and never for a hidden tab", async () => {
    let now = Date.parse("2026-10-16T10:00:00.000Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    stubShellFetch("OWNER");
    const fetchMock = vi.mocked(fetch);
    const bootstrapCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/workspace/bootstrap")).length;
    render(<AppShell><main>Workspace</main></AppShell>);
    await screen.findByRole("button", { name: "Account menu" });
    expect(bootstrapCalls()).toBe(1);

    // Five focus events within a minute of the last answer: nothing new.
    for (let index = 0; index < 5; index += 1) {
      now += 10_000;
      await act(async () => { window.dispatchEvent(new Event("focus")); });
    }
    expect(bootstrapCalls()).toBe(1);

    // A minute on, a burst of focus events shares one request.
    now += 20_000;
    await act(async () => {
      for (let index = 0; index < 5; index += 1) window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(bootstrapCalls()).toBe(2));

    // A hidden tab never refreshes on focus.
    now += 120_000;
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(bootstrapCalls()).toBe(2);
    hidden.mockRestore();
  });

  it("keeps the focus refresh throttled while the bootstrap answers 502, and keeps the identity it had", async () => {
    let now = Date.parse("2026-10-16T10:00:00.000Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let failing = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/workspace/bootstrap")) {
        return failing
          ? { ok: false, status: 502, json: async () => { throw new Error("Bad gateway page"); } } as unknown as Response
          : { ok: true, json: async () => ({ data: { email: "alex.rivera@example.com", role: "OWNER", plan: "free" } }) } as Response;
      }
      return { ok: true, json: async () => ({ data: [] }) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    const bootstrapCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/workspace/bootstrap")).length;
    render(<AppShell><main>Workspace</main></AppShell>);
    await screen.findByRole("button", { name: "Account menu" });
    expect(bootstrapCalls()).toBe(1);

    // The origin starts failing; a minute later the person switches windows 5 times in 50 s.
    failing = true;
    now += 61_000;
    for (let index = 0; index < 5; index += 1) {
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await act(async () => { await Promise.resolve(); });
      now += 10_000;
    }
    expect(bootstrapCalls()).toBe(2);
    expect(screen.getByRole("button", { name: "Account menu" })).toBeTruthy();
    expect(screen.queryByText("Account unavailable")).toBeNull();
  });

  it("asks again about onboarding only when the shell mounts, never from a focus or workspace-change refresh", async () => {
    router.replace.mockClear();
    let now = Date.parse("2026-10-16T10:00:00.000Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    window.history.replaceState(null, "", "/automations/new");
    navigation.pathname = "/automations/new";
    let plan = "free";
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/workspace/bootstrap")) {
        return { ok: true, json: async () => ({ data: { email: "new.owner@example.com", role: "OWNER", plan, onboarding: requiredOnboarding } }) } as Response;
      }
      return { ok: true, json: async () => ({ data: [] }) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    const bootstrapCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/workspace/bootstrap")).length;
    try {
      // Onboarding could not load at T, so this tab deferred it; they went on to build an automation.
      deferOnboarding();
      render(<AppShell><p>Builder with unsaved edits</p></AppShell>);
      await screen.findByRole("button", { name: "Account menu" });
      expect(screen.getByText("Builder with unsaved edits")).toBeTruthy();

      // 31 minutes on the deferral has run out, and they come back to the window.
      now += 31 * 60_000;
      plan = "growth";
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await waitFor(() => expect(bootstrapCalls()).toBe(2));
      // The refresh still updates the identity...
      fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
      expect(await screen.findByText("Owner · Growth plan")).toBeTruthy();
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
      // ...but the edits on screen are never thrown away by a redirect.
      expect(router.replace).not.toHaveBeenCalledWith("/onboarding");
      expect(screen.getByText("Builder with unsaved edits")).toBeTruthy();

      // Nor by a workspace change (a billing change or a new connection).
      await act(async () => { notifyWorkspaceChanged(); });
      await waitFor(() => expect(bootstrapCalls()).toBe(3));
      expect(router.replace).not.toHaveBeenCalledWith("/onboarding");
      expect(screen.getByText("Builder with unsaved edits")).toBeTruthy();

      // The next shell mount (a new page in the app, or a full load) asks again.
      cleanup();
      render(<AppShell><p>Home content</p></AppShell>);
      await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/onboarding"));
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("keeps the newer identity when an older shell request answers last", async () => {
    const answers: Array<(plan: string) => void> = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes("/api/workspace/bootstrap")) {
        return new Promise<Response>((resolve) => {
          answers.push((plan) => resolve({ ok: true, json: async () => ({ data: { email: "alex.rivera@example.com", role: "OWNER", plan } }) } as Response));
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ data: [] }) } as Response);
    }));
    render(<AppShell><main>Workspace</main></AppShell>);
    await waitFor(() => expect(answers).toHaveLength(1));

    // An upgrade lands while the first read is still out, so the shell asks again.
    await act(async () => { notifyWorkspaceChanged(); });
    expect(answers).toHaveLength(2);
    await act(async () => { answers[1]("growth"); });
    // The first, older request answers last, with the plan from before the upgrade.
    await act(async () => { answers[0]("free"); });

    fireEvent.click(await screen.findByRole("button", { name: "Account menu" }));
    expect(await screen.findByText("Owner · Growth plan")).toBeTruthy();
    expect(screen.queryByText("Owner · Free plan")).toBeNull();
  });

  it("clears this tab's onboarding flags on sign-out, so the next account starts clean", async () => {
    stubShellFetch("OWNER");
    render(<AppShell><main>Workspace</main></AppShell>);
    fireEvent.click(await screen.findByRole("button", { name: "Account menu" }));
    deferOnboarding();
    rememberOnboardingNotRequired(true);
    contactEdits.change("contact_1", () => ({ notes: { value: "Half a note", base: "" } }));
    expect(window.sessionStorage.getItem(ONBOARDING_IDENTITY_KEY)).not.toBeNull();

    fireEvent.submit(screen.getByRole("menuitem", { name: "Sign out" }).closest("form") as HTMLFormElement);

    for (const key of [ONBOARDING_DEFERRED_KEY, ONBOARDING_NOT_REQUIRED_KEY, ONBOARDING_IDENTITY_KEY]) {
      expect(window.sessionStorage.getItem(key), key).toBeNull();
    }
    expect(contactEdits.get("contact_1")).toEqual({});
  });

  it("does not redirect when the bootstrap carries no onboarding requirement", async () => {
    router.replace.mockClear();
    stubShellFetch("OWNER");
    render(<AppShell><p>Home content</p></AppShell>);
    await screen.findByRole("button", { name: "Account menu" });
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.getByText("Home content")).toBeTruthy();
  });

  describe("with a plan picked on /pricing", () => {
    const finished = { required: false, flow: "owner", invite: false, planCard: true, goals: [], displayName: null };

    function stubIntent(onboarding: unknown) {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/workspace/bootstrap")) {
          return { ok: true, json: async () => ({ data: { email: "buyer@example.com", role: "OWNER", plan: "free", onboarding, planIntent: { plan: "growth", interval: "ANNUAL" } } }) } as Response;
        }
        return { ok: true, json: async () => ({ data: [] }) } as Response;
      }));
    }

    beforeEach(() => {
      router.replace.mockClear();
      invalidateWorkspaceResource("bootstrap");
    });
    afterEach(() => {
      window.history.replaceState(null, "", "/");
      invalidateWorkspaceResource("bootstrap");
    });

    it("hands Home over to that plan's checkout in Billing once signed in", async () => {
      window.history.replaceState(null, "", "/dashboard");
      stubIntent(finished);
      render(<AppShell><p>Home content</p></AppShell>);
      await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/settings?section=billing&plan=growth&interval=annual"));
      expect(router.replace).toHaveBeenCalledTimes(1);

      // A later refresh of the shell payload never redirects a second time.
      await act(async () => { notifyWorkspaceChanged(); });
      expect(router.replace).toHaveBeenCalledTimes(1);
    });

    it("sends a new owner through onboarding first", async () => {
      window.history.replaceState(null, "", "/automations");
      stubIntent({ ...finished, required: true });
      render(<AppShell><p>Home content</p></AppShell>);
      await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/onboarding"));
      expect(router.replace).toHaveBeenCalledTimes(1);
    });

    it("leaves a deep link alone", async () => {
      window.history.replaceState(null, "", "/contacts");
      navigation.pathname = "/contacts";
      stubIntent(finished);
      render(<AppShell><p>Contacts content</p></AppShell>);
      await screen.findByRole("button", { name: "Account menu" });
      await act(async () => { await Promise.resolve(); });
      expect(router.replace).not.toHaveBeenCalled();
    });
  });
});
