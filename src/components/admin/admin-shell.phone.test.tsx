// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { RouterContext } from "next/dist/shared/lib/router-context.shared-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { phoneMatchMedia, pressBack, settled, useRouter } from "@/src/test/next-navigation";
import { AdminShell } from "./admin-shell";

vi.mock("next/navigation", () => import("@/src/test/next-navigation"));

/** next/link only follows a click where it finds a router, outside Next's own build in this context. */
function Console() {
  return <RouterContext.Provider value={useRouter() as never}><AdminShell owner={{ email: "owner@example.com" }}><p>The page</p></AdminShell></RouterContext.Provider>;
}

const at = () => window.location.pathname;
const menu = () => screen.getByLabelText("Operator sidebar");
const isMenuOpen = () => menu().getAttribute("data-open") === "true";

async function openMenu() {
  fireEvent.click(screen.getByRole("button", { name: "Open operator navigation" }));
  await settled();
  expect(isMenuOpen()).toBe(true);
}
async function follow(name: string) {
  fireEvent.click(within(menu()).getByRole("link", { name }));
  await settled(120);
}

describe("Back on a phone in the owner console", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", phoneMatchMedia);
    vi.stubGlobal("scrollTo", vi.fn());
    window.history.pushState({}, "", "/admin/audit");
    window.history.pushState({}, "", "/admin");
  });
  afterEach(async () => {
    cleanup();
    await settled();
    vi.unstubAllGlobals();
  });

  it("closes the open menu first", async () => {
    render(<Console />);
    await openMenu();
    await pressBack();
    expect([isMenuOpen(), at()]).toEqual([false, "/admin"]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open operator navigation" }));
    await pressBack();
    expect(at()).toBe("/admin/audit");
  });

  it("returns from a page opened in the menu to the page it was opened on", async () => {
    render(<Console />);
    await openMenu();
    await follow("Users");
    expect([isMenuOpen(), at()]).toEqual([false, "/admin/users"]);
    await pressBack();
    expect([isMenuOpen(), at()]).toEqual([false, "/admin"]);
    await pressBack();
    expect(at()).toBe("/admin/audit");
  });

  it("needs no extra press after the menu was closed or the open page was chosen again", async () => {
    render(<Console />);
    await openMenu();
    fireEvent.click(screen.getByRole("button", { name: "Close operator navigation" }));
    await settled();
    await openMenu();
    await follow("Overview");
    expect([isMenuOpen(), at()]).toEqual([false, "/admin"]);
    await pressBack();
    expect(at()).toBe("/admin/audit");
  });
});
