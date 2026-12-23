// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { RouterContext } from "next/dist/shared/lib/router-context.shared-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pageLoad } from "@/src/lib/client/back-to-close";
import { answerConfirm } from "@/src/test/answer-confirm";
import { phoneMatchMedia, pressBack, settled, useRouter } from "@/src/test/next-navigation";
import { AppShell } from "./app-shell";
import { useUnsavedChangesGuard } from "./unsaved-changes";

vi.mock("next/navigation", () => import("@/src/test/next-navigation"));

function Page({ unsaved = false }: { unsaved?: boolean }) {
  useUnsavedChangesGuard(unsaved, "Leave without saving?");
  return <p>The page</p>;
}

/** next/link only follows a click where it finds a router, outside Next's own build in this context. */
function App({ unsaved }: { unsaved?: boolean }) {
  return <RouterContext.Provider value={useRouter() as never}><AppShell><Page unsaved={unsaved} /></AppShell></RouterContext.Provider>;
}

const at = () => window.location.pathname + window.location.search;
const search = () => screen.queryByRole("dialog", { name: "Search Linkar" });
const menu = () => screen.getByLabelText("Workspace sidebar");
const isMenuOpen = () => menu().getAttribute("data-open") === "true";

async function openSearch() {
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByRole("dialog", { name: "Search Linkar" });
  await settled();
}
async function openMenu() {
  fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
  await settled();
  expect(isMenuOpen()).toBe(true);
}
async function choose(words: string) {
  fireEvent.change(screen.getByRole("combobox"), { target: { value: words } });
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
  await settled(120);
}
async function follow(name: string) {
  fireEvent.click(within(menu()).getByRole("link", { name }));
  await settled(120);
}

describe("Back on a phone", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", phoneMatchMedia);
    vi.stubGlobal("scrollTo", vi.fn());
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => Response.json({
      data: String(input).includes("/api/workspace/bootstrap") ? { email: "alex.rivera@example.com", role: "OWNER", plan: "free", platformOwner: false } : [],
    })));
    window.history.pushState({}, "", "/insights");
    window.history.pushState({}, "", "/dashboard");
  });
  afterEach(async () => {
    cleanup();
    await settled();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("closes the search window instead of leaving it open over the previous page", async () => {
    render(<App />);
    await openSearch();
    await pressBack();
    expect([search(), at()]).toEqual([null, "/dashboard"]);
    await pressBack();
    expect(at()).toBe("/insights");
  });

  it("returns from a page found by search to the page it was opened on", async () => {
    render(<App />);
    await openSearch();
    await choose("billing");
    expect([search(), at()]).toEqual([null, "/settings?section=billing"]);
    await pressBack();
    expect([search(), at()]).toEqual([null, "/dashboard"]);
    await pressBack();
    expect(at()).toBe("/insights");
  });

  it("does not stop a page load that was started from search", async () => {
    const load = vi.spyOn(pageLoad, "replace").mockImplementation(() => undefined);
    const back = vi.spyOn(window.history, "back");
    render(<App />);
    await openSearch();
    await choose("connect instagram add");
    expect(load).toHaveBeenCalledWith("/api/meta/oauth/start");
    expect([search(), back.mock.calls.length]).toEqual([null, 0]);
  });

  it("needs no extra press after an export was started from search, and says why one was refused", async () => {
    const answer = globalThis.fetch;
    const load = vi.spyOn(pageLoad, "replace").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/contacts/export"
      ? new Response("Too many exports. Try again in a few minutes.", { status: 429 })
      : answer(input)));
    render(<App />);
    await openSearch();
    await choose("export contacts");
    expect([search(), at(), load.mock.calls.length]).toEqual([null, "/dashboard", 0]);
    expect(screen.getByRole("alert").textContent).toContain("Too many exports. Try again in a few minutes.");
    await pressBack();
    expect(at()).toBe("/insights");
  });

  it("closes the open menu first", async () => {
    render(<App />);
    await openMenu();
    await pressBack();
    expect([isMenuOpen(), at()]).toEqual([false, "/dashboard"]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open navigation" }));
    await pressBack();
    expect(at()).toBe("/insights");
  });

  it("needs no extra press after the menu was closed with its own button", async () => {
    render(<App />);
    await openMenu();
    fireEvent.click(screen.getByRole("button", { name: "Close navigation" }));
    await settled();
    expect([isMenuOpen(), at()]).toEqual([false, "/dashboard"]);
    await pressBack();
    expect(at()).toBe("/insights");
  });

  it("returns from a page opened in the menu to the page it was opened on", async () => {
    render(<App />);
    await openMenu();
    await follow("Contacts");
    expect([isMenuOpen(), at()]).toEqual([false, "/contacts"]);
    await pressBack();
    expect([isMenuOpen(), at()]).toEqual([false, "/dashboard"]);
    await pressBack();
    expect(at()).toBe("/insights");
  });

  it("leaves no extra entry when the page that is open is chosen again", async () => {
    render(<App />);
    await openMenu();
    await follow("Home");
    expect([isMenuOpen(), at()]).toEqual([false, "/dashboard"]);
    await pressBack();
    expect(at()).toBe("/insights");
  });

  it("asks about unsaved work before a page is opened from the menu", async () => {
    const confirm = answerConfirm(false);
    render(<App unsaved />);
    await openMenu();
    await follow("Contacts");
    expect(confirm).toHaveBeenCalledWith("Leave without saving?");
    expect([isMenuOpen(), at()]).toEqual([true, "/dashboard"]);

    answerConfirm(true);
    await follow("Contacts");
    expect([isMenuOpen(), at()]).toEqual([false, "/contacts"]);
  });

  it("closes the menu without a question over unsaved work, which stays", async () => {
    const confirm = answerConfirm(false);
    render(<App unsaved />);
    await openMenu();
    await pressBack();
    expect([isMenuOpen(), at()]).toEqual([false, "/dashboard"]);
    expect(confirm).not.toHaveBeenCalled();
    await pressBack();
    expect(confirm).toHaveBeenCalledWith("Leave without saving?");
    expect(at()).toBe("/dashboard");
  });
});
