// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let search = "";
vi.mock("next/navigation", () => ({ usePathname: () => "/insights", useSearchParams: () => new URLSearchParams(search) }));

const { InsightsScreen } = await import("./insights-screen");

/** Sections brought into view, in order. */
let shown: string[];
let answerInsights: () => void;

beforeEach(() => {
  search = "";
  shown = [];
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value(this: HTMLElement) { shown.push(this.id); } });
  const insights = new Promise<void>((resolve) => { answerInsights = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).startsWith("/api/insights")) {
      await insights;
      return Response.json({ journey: { commented: 0, openingSent: 0, optedIn: 0, followed: 0, linkSent: 0 } });
    }
    return Response.json({ data: [] });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  window.history.replaceState(null, "", "/");
});

const load = () => act(async () => { answerInsights(); });

describe("a link to one section of a page", () => {
  it("shows that section again once what is above it has loaded", async () => {
    window.history.replaceState(null, "", "/insights#tracked-links");
    render(<InsightsScreen />);
    await screen.findByText(/No tracked links yet/);
    expect(shown).toEqual([]);
    await load();
    await waitFor(() => expect(shown).toEqual(["tracked-links"]));
  });

  it("leaves the page where it is when the person has moved by then", async () => {
    window.history.replaceState(null, "", "/insights#tracked-links");
    render(<InsightsScreen />);
    await screen.findByText(/No tracked links yet/);
    fireEvent.wheel(window);
    await load();
    await screen.findByText("Nothing to show yet");
    expect(shown).toEqual([]);
  });

  it("scrolls nowhere without a section in the address", async () => {
    window.history.replaceState(null, "", "/insights");
    render(<InsightsScreen />);
    await load();
    await screen.findByText("Nothing to show yet");
    expect(shown).toEqual([]);
  });
});

describe("New tracked link", () => {
  it("opens with the form ready, and again when chosen again", async () => {
    search = "new=link";
    window.history.replaceState(null, "", "/insights?new=link#tracked-links");
    render(<InsightsScreen />);
    const slug = await screen.findByPlaceholderText("summer-sale");
    await waitFor(() => expect(document.activeElement).toBe(slug));
    expect(screen.getByRole("button", { name: "Cancel" }).getAttribute("aria-expanded")).toBe("true");
    // Out of the address, or the second time would change nothing.
    expect(window.location.href).toMatch(/\/insights#tracked-links$/);
  });

  it("stays closed on Manage links", async () => {
    window.history.replaceState(null, "", "/insights#tracked-links");
    render(<InsightsScreen />);
    expect((await screen.findByRole("button", { name: "New link" })).getAttribute("aria-expanded")).toBe("false");
  });
});
