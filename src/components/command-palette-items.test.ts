// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  ADMIN_RECENT_KEY,
  adminPages,
  filterItems,
  forgetRecent,
  groupBySection,
  isPaletteShortcut,
  isTypingTarget,
  matchScore,
  moveActive,
  readRecent,
  rememberRecent,
  RECENT_LIMIT,
  workspaceActions,
  workspacePages,
  WORKSPACE_RECENT_KEY,
  type PaletteItem,
} from "./command-palette-items";
import { automationItem, contactItem, conversationItem } from "./command-palette-sources";

const item = (label: string, extra: Partial<PaletteItem> = {}): PaletteItem => ({ id: `page:${label}`, section: "Pages", kind: "page", label, href: `/${label}`, ...extra });

describe("palette matching", () => {
  it("needs every word of the query and prefers labels that start with it", () => {
    const items = [item("Delivery", { keywords: "messaging hours" }), item("Help"), item("Billing", { hint: "Settings", keywords: "plan payment" })];
    expect(filterItems(items, "plan").map((entry) => entry.label)).toEqual(["Billing"]);
    expect(filterItems(items, "settings bill").map((entry) => entry.label)).toEqual(["Billing"]);
    expect(filterItems(items, "zzz")).toEqual([]);
    expect(matchScore(item("Insights"), "ins")).toBeLessThan(matchScore(item("Quick insights tour"), "ins"));
    expect(matchScore(item("Contacts"), "contacts")).toBe(0);
  });

  it("ignores case, accents and the @ of a handle", () => {
    expect(matchScore(item("@Café.Studio"), "cafe")).toBeGreaterThanOrEqual(0);
    expect(matchScore(item("@meera.styles"), "meera")).toBe(1);
  });

  it("keeps the original order on ties and honours the limit", () => {
    const items = [item("Alpha one"), item("Alpha two"), item("Alpha three")];
    expect(filterItems(items, "alpha", 2).map((entry) => entry.label)).toEqual(["Alpha one", "Alpha two"]);
  });

  it("groups by section in first-seen order", () => {
    const groups = groupBySection([item("A"), { ...item("B"), section: "Actions" }, item("C")]);
    expect(groups.map((group) => [group.section, group.items.length])).toEqual([["Pages", 2], ["Actions", 1]]);
  });
});

describe("palette keyboard", () => {
  it("wraps arrow keys and jumps with Home/End", () => {
    expect(moveActive(-1, 3, "ArrowDown")).toBe(0);
    expect(moveActive(2, 3, "ArrowDown")).toBe(0);
    expect(moveActive(0, 3, "ArrowUp")).toBe(2);
    expect(moveActive(1, 3, "End")).toBe(2);
    expect(moveActive(1, 3, "Home")).toBe(0);
    expect(moveActive(0, 0, "ArrowDown")).toBe(-1);
  });

  it("opens on ⌘K / Ctrl K anywhere and on / outside text fields", () => {
    const input = document.createElement("input");
    const checkbox = Object.assign(document.createElement("input"), { type: "checkbox" });
    const textarea = document.createElement("textarea");
    const key = (init: Partial<KeyboardEvent>) => ({ key: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: document.body, isComposing: false, ...init }) as KeyboardEvent;
    expect(isPaletteShortcut(key({ key: "k", metaKey: true }))).toBe(true);
    expect(isPaletteShortcut(key({ key: "K", ctrlKey: true, target: input }))).toBe(true);
    expect(isPaletteShortcut(key({ key: "/" }))).toBe(true);
    expect(isPaletteShortcut(key({ key: "/", target: input }))).toBe(false);
    expect(isPaletteShortcut(key({ key: "/", target: textarea }))).toBe(false);
    expect(isPaletteShortcut(key({ key: "/", target: checkbox }))).toBe(true);
    expect(isPaletteShortcut(key({ key: "k" }))).toBe(false);
    expect(isPaletteShortcut(key({ key: "k", metaKey: true, isComposing: true }))).toBe(false);
    expect(isTypingTarget(document.createElement("select"))).toBe(true);
    expect(isTypingTarget(document.createElement("button"))).toBe(false);
  });
});

describe("recent picks", () => {
  const OWNER = "maya@acme.test";
  afterEach(() => window.localStorage.clear());

  it("keeps the newest five, without duplicates, under Recent", () => {
    for (const label of ["One", "Two", "Three", "Four", "Five", "Six", "Two"]) rememberRecent("test.recent", OWNER, item(label));
    const recent = readRecent("test.recent", OWNER);
    expect(recent).toHaveLength(RECENT_LIMIT);
    expect(recent.map((entry) => entry.label)).toEqual(["Two", "Six", "Five", "Four", "Three"]);
    expect(recent.every((entry) => entry.section === "Recent")).toBe(true);
  });

  it("opens a remembered pick on the other host with a full page load, even one saved before it was marked", () => {
    // Saved by an older build: no external flag.
    window.localStorage.setItem(ADMIN_RECENT_KEY, JSON.stringify({ owner: OWNER, items: [
      { id: "page:/dashboard", kind: "page", label: "Back to workspace", href: "/dashboard" },
      { id: "page:/admin/users", kind: "page", label: "Users", href: "/admin/users" },
    ] }));
    window.localStorage.setItem(WORKSPACE_RECENT_KEY, JSON.stringify({ owner: OWNER, items: [
      { id: "page:/admin", kind: "page", label: "Owner console", href: "/admin" },
      { id: "page:/contacts", kind: "page", label: "Contacts", href: "/contacts" },
      { id: "action:export-contacts", kind: "action", label: "Export contacts", href: "/api/contacts/export", external: true },
    ] }));
    expect(readRecent(ADMIN_RECENT_KEY, OWNER).map((entry) => [entry.href, Boolean(entry.external)])).toEqual([["/dashboard", true], ["/admin/users", false]]);
    expect(readRecent(WORKSPACE_RECENT_KEY, OWNER).map((entry) => [entry.href, Boolean(entry.external)])).toEqual([["/admin", true], ["/contacts", false], [undefined, false]]);
    // The export used to be a page load of its own.
    expect(readRecent(WORKSPACE_RECENT_KEY, OWNER).at(-1)).toMatchObject({ id: "action:export-contacts", action: "export-contacts" });
  });

  it("survives corrupt storage", () => {
    window.localStorage.setItem("test.recent", "{not json");
    expect(readRecent("test.recent", OWNER)).toEqual([]);
    window.localStorage.setItem("test.recent", JSON.stringify({ owner: OWNER, items: [{ id: 1 }, { id: "x", label: "No target" }] }));
    expect(readRecent("test.recent", OWNER)).toEqual([]);
  });

  it("belongs to the person who picked it", () => {
    rememberRecent("test.recent", OWNER, item("Priya Shah"));
    expect(readRecent("test.recent", "someone@else.test")).toEqual([]);
    // Nobody known yet: nothing is shown, and nothing is stored under no name.
    expect(readRecent("test.recent", "")).toEqual([]);
    rememberRecent("test.recent", "", item("Ravi"));
    expect(readRecent("test.recent", OWNER).map((entry) => entry.label)).toEqual(["Priya Shah"]);

    rememberRecent("test.recent", "someone@else.test", item("Contacts"));
    expect(window.localStorage.getItem("test.recent")).not.toContain("Priya");
  });

  it("does not show a list from before it was kept per person", () => {
    window.localStorage.setItem("test.recent", JSON.stringify([{ id: "contact:1", kind: "contact", label: "Priya Shah", href: "/contacts?contact=1" }]));
    expect(readRecent("test.recent", OWNER)).toEqual([]);
  });

  it("is gone after signing out", () => {
    rememberRecent(WORKSPACE_RECENT_KEY, OWNER, item("Priya Shah"));
    rememberRecent(ADMIN_RECENT_KEY, OWNER, item("Acme"));
    forgetRecent();
    expect(window.localStorage.length).toBe(0);
  });
});

describe("palette contents", () => {
  it("lists every workspace destination and Settings section, and the owner console only for owners", () => {
    const hrefs = workspacePages().map((page) => page.href);
    for (const href of ["/dashboard", "/activity", "/contacts", "/automations", "/quick-automation", "/insights", "/settings", "/settings?section=claude", "/settings?section=billing", "/help"]) {
      expect(hrefs).toContain(href);
    }
    expect(hrefs).not.toContain("/admin");
    expect(workspacePages({ platformOwner: true }).map((page) => page.href)).toContain("/admin");
  });

  it("finds Claude by its name and by what people call it", () => {
    for (const query of ["claude", "ai assistant", "connect claude", "key"]) {
      expect(filterItems(workspacePages(), query)[0], query).toMatchObject({ label: "Claude", href: "/settings?section=claude" });
    }
    // The connected accounts stay the first answer to this one.
    expect(filterItems(workspacePages(), "connect")[0]?.label).toBe("Connections");
  });

  it("crosses between the workspace and the owner console with a full page load", () => {
    // Each lives on its own host; router.push would fetch the other host's
    // page from this one and trip the CSP connect-src.
    expect(workspacePages({ platformOwner: true }).find((page) => page.href === "/admin")?.external).toBe(true);
    expect(adminPages().find((page) => page.label === "Back to workspace")).toMatchObject({ href: "/dashboard", external: true });
    expect(workspacePages({ platformOwner: true }).filter((page) => page.external).map((page) => page.href)).toEqual(["/admin"]);
    expect(adminPages().filter((page) => page.external).map((page) => page.href)).toEqual(["/dashboard"]);
  });

  it("offers the + menu items plus connecting accounts and exporting contacts", () => {
    const labels = workspaceActions().map((action) => action.label);
    expect(labels).toEqual(expect.arrayContaining(["New automation", "Quick automation", "From a template", "New tracked link", "New broadcast", "Connect Instagram", "Export contacts"]));
    expect(workspaceActions().find((action) => action.label === "Connect Instagram")?.external).toBe(true);
    // Nothing the server would refuse: a member connects and exports nothing, and exporting takes a plan that has it.
    const ids = (options: Parameters<typeof workspaceActions>[0]) => workspaceActions(options).map((action) => action.id);
    expect(ids({ canManage: false })).not.toContain("action:connect-instagram");
    expect(ids({ canManage: false })).not.toContain("action:export-contacts");
    expect(ids({ canExport: false })).toContain("action:connect-instagram");
    expect(ids({ canExport: false })).not.toContain("action:export-contacts");
  });

  it("gives the owner console its own pages", () => {
    expect(adminPages().map((page) => page.label)).toEqual(expect.arrayContaining(["Overview", "Workspaces", "Users", "Audit log", "Back to workspace"]));
  });

  it("turns API rows into plain-language results", () => {
    expect(automationItem({ id: "a1", name: "Price reply", status: "ACTIVE", provider: "INSTAGRAM" })).toMatchObject({ label: "Price reply", hint: "Live · Instagram", href: "/automations/a1" });
    expect(contactItem({ id: "c1", instagramUsername: "meera.styles", leadStatus: "CUSTOMER" })).toMatchObject({ label: "@meera.styles", hint: "Customer", href: "/contacts?contact=c1" });
    expect(contactItem({ id: "c2" })).toBeNull();
    expect(conversationItem({ id: "c1", username: "meera.styles", preview: "Is this in stock?" })).toMatchObject({ label: "@meera.styles", hint: "Is this in stock?", href: "/activity?contact=c1" });
  });
});
