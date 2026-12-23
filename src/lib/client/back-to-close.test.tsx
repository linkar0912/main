// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navigateFromLayer, replaceAddress, useBackToClose, useNarrowScreen } from "./back-to-close";

const wait = (ms = 40) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const goBack = async () => { window.history.back(); await wait(); };
const at = () => window.location.pathname;
const depth = () => (window.history.state as { linkarLayer?: number } | null)?.linkarLayer ?? 0;

function Layer({ open = true, onClose = () => undefined }: { open?: boolean; onClose?: () => void }) {
  useBackToClose(open, onClose);
  return null;
}

describe("Back closes what covers the page", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/previous");
    window.history.pushState({ page: "inbox" }, "", "/inbox");
  });

  afterEach(async () => {
    cleanup();
    await wait();
  });

  it("closes the open window first, then leaves the page", async () => {
    const onClose = vi.fn();
    const { rerender } = render(<Layer onClose={() => { onClose(); rerender(<Layer open={false} />); }} />);
    await wait();
    expect([at(), depth()]).toEqual(["/inbox", 1]);

    await goBack();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect([at(), depth()]).toEqual(["/inbox", 0]);
    expect(window.history.state).toEqual({ page: "inbox" });

    await goBack();
    expect(at()).toBe("/previous");
  });

  it("needs no extra Back after the window was closed with its own button", async () => {
    const onClose = vi.fn();
    const { rerender } = render(<Layer onClose={onClose} />);
    await wait();
    rerender(<Layer open={false} onClose={onClose} />);
    await wait();
    expect([at(), depth()]).toEqual(["/inbox", 0]);
    expect(onClose).not.toHaveBeenCalled();

    await goBack();
    expect(at()).toBe("/previous");
  });

  it("closes the top one of two, and does not go past the page however often it is opened", async () => {
    const closed: string[] = [];
    const both = (conversation: boolean, contact: boolean) => (
      <>
        <Layer open={conversation} onClose={() => { closed.push("conversation"); rerender(both(false, false)); }} />
        <Layer open={contact} onClose={() => { closed.push("contact"); rerender(both(true, false)); }} />
      </>
    );
    const { rerender } = render(both(true, true));
    await wait();
    expect(depth()).toBe(2);
    await goBack();
    expect(closed).toEqual(["contact"]);
    expect([at(), depth()]).toEqual(["/inbox", 1]);

    for (let again = 0; again < 3; again++) {
      rerender(both(true, true));
      await wait();
      rerender(both(true, false));
      await wait();
    }
    await goBack();
    expect(closed).toEqual(["contact", "conversation"]);
    await goBack();
    expect(at()).toBe("/previous");
  });

  it("adds nothing when one person's window replaces another's, or in React's double mount", async () => {
    const entries = window.history.length;
    const { rerender } = render(<StrictMode><Layer key="a" /></StrictMode>);
    await wait();
    rerender(<StrictMode><Layer key="b" /></StrictMode>);
    await wait();
    expect(depth()).toBe(1);
    expect(window.history.length).toBe(entries + 1);
  });

  it("works when a window is closed and another opened at once", async () => {
    const onClose = vi.fn();
    const { rerender } = render(<Layer key="a" />);
    await wait();
    rerender(<Layer key="a" open={false} />);
    await wait(0);
    rerender(<Layer key="b" onClose={onClose} />);
    await wait(80);
    expect(depth()).toBe(1);
    await goBack();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(at()).toBe("/inbox");
  });

  it("lets a link in the window navigate, and Back from there shows the page it was opened on", async () => {
    // Next.js drops a navigation still under way when the history moves.
    let pending: ReturnType<typeof setTimeout> | undefined;
    const drop = () => clearTimeout(pending);
    window.addEventListener("popstate", drop);
    const router = {
      push: (href: string) => { pending = setTimeout(() => window.history.pushState({}, "", href), 30); },
      replace: (href: string) => { pending = setTimeout(() => window.history.replaceState({}, "", href), 30); },
    };
    const { rerender } = render(<Layer />);
    await wait();
    rerender(<Layer open={false} />);
    navigateFromLayer(router, "/automations/new");
    await wait(120);
    expect(at()).toBe("/automations/new");

    await goBack();
    expect([at(), depth()]).toEqual(["/inbox", 0]);
    await goBack();
    expect(at()).toBe("/previous");

    navigateFromLayer(router, "/settings");
    await wait(60);
    expect(at()).toBe("/settings");
    await goBack();
    expect(at()).toBe("/previous");
    window.removeEventListener("popstate", drop);
  });

  it("only closes the window for a link to the page it is open on", async () => {
    const router = { push: vi.fn(), replace: vi.fn() };
    const { rerender } = render(<Layer />);
    await wait();
    navigateFromLayer(router, "/inbox");
    rerender(<Layer open={false} />);
    await wait();
    expect([at(), depth()]).toEqual(["/inbox", 0]);
    expect(router.replace).not.toHaveBeenCalled();
    await goBack();
    expect(at()).toBe("/previous");
  });

  it("steps over entries a navigation or Forward left behind", async () => {
    const { unmount } = render(<Layer />);
    await wait();
    window.history.pushState({}, "", "/contacts");
    unmount();
    await wait();
    expect(at()).toBe("/contacts");

    await goBack();
    await wait();
    expect([at(), depth()]).toEqual(["/inbox", 0]);
    window.history.forward();
    await wait(80);
    expect([at(), depth()]).toEqual(["/inbox", 0]);
  });

  it("tidies a followed link before the window's own entry, so Back does not follow it again", async () => {
    window.history.pushState({}, "", "/inbox?contact=1");
    const onClose = vi.fn();
    render(<Layer onClose={onClose} />);
    replaceAddress("/inbox?tab=all");
    await wait();
    expect([window.location.search, depth()]).toEqual(["?tab=all", 1]);
    await goBack();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect([window.location.search, depth()]).toEqual(["?tab=all", 0]);

    // Somewhere else by now: that page's address is left alone.
    replaceAddress("/inbox");
    window.history.pushState({}, "", "/contacts?q=asha");
    await wait();
    expect(at() + window.location.search).toBe("/contacts?q=asha");
  });

  it("is only for screens where a window covers the page", async () => {
    let narrow = false;
    let changed = () => undefined as void;
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() { return query.includes("max-width: 900px") && narrow; },
      addEventListener: (_: string, listener: () => void) => { changed = listener; },
      removeEventListener: () => undefined,
    }));
    function Window() {
      useBackToClose(useNarrowScreen(), () => undefined);
      return null;
    }
    render(<Window />);
    await wait();
    expect(depth()).toBe(0);
    narrow = true;
    act(() => changed());
    await wait();
    expect(depth()).toBe(1);
    narrow = false;
    act(() => changed());
    await wait();
    expect([at(), depth()]).toEqual(["/inbox", 0]);
    vi.unstubAllGlobals();
  });
});
