// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { beforeRouter } from "./before-router";

const goBack = () => window.dispatchEvent(new PopStateEvent("popstate", { state: null }));

describe("hearing Back before the router", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("adds its listener in the script that runs before the app, because Chrome asks in the order they were added", async () => {
    const add = vi.spyOn(window, "addEventListener");
    vi.resetModules();
    await import("@/instrumentation-client");
    expect(add.mock.calls.filter(([type]) => type === "popstate")).toHaveLength(1);
  });

  it("asks a window that covers the page first, and can keep the press from the router", () => {
    const asked: string[] = [];
    const router = () => asked.push("router");
    window.addEventListener("popstate", router);
    const form = beforeRouter((event) => { asked.push("form"); event.stopImmediatePropagation(); });
    const layer = beforeRouter(() => asked.push("window"), { ahead: true });
    goBack();
    expect(asked).toEqual(["window", "form"]);

    form();
    layer();
    goBack();
    expect(asked).toEqual(["window", "form", "router"]);
    window.removeEventListener("popstate", router);
  });
});
