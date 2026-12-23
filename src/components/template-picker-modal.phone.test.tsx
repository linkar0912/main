// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { phoneMatchMedia, pressBack, settled } from "@/src/test/next-navigation";
import { TemplatePickerModal } from "./template-picker-modal";
import { Presence } from "./ui/use-presence";

vi.mock("next/navigation", () => import("@/src/test/next-navigation"));
// next/link needs the app's router; the picker handles plain clicks itself.
vi.mock("next/link", () => ({ default: "a" }));
// Facebook Pages are offered here; facebook-offer.test.tsx has the workspaces where they are not.
vi.mock("./facebook-offer", () => ({ useFacebookOffer: () => ({ offered: true, waiting: null }) }));

/** The app frame: it stays when the page behind the picker changes. */
function Frame() {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" onClick={() => setOpen(true)}>New</button>
    <Presence>{open ? <TemplatePickerModal onClose={() => setOpen(false)} /> : null}</Presence>
  </>;
}
const openPicker = async () => {
  fireEvent.click(screen.getByRole("button", { name: "New" }));
  await settled();
};
const picker = () => screen.queryByRole("dialog", { name: "Choose a template" });
const at = () => window.location.pathname;

describe("the template picker on a phone", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", phoneMatchMedia);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [] }))));
    window.history.pushState({}, "", "/insights");
    window.history.pushState({}, "", "/dashboard");
    render(<Frame />);
  });
  afterEach(async () => {
    cleanup();
    await settled();
    vi.unstubAllGlobals();
  });

  it("closes on Back instead of staying open over the previous page", async () => {
    await openPicker();
    await pressBack();
    expect(picker()).toBeNull();
    expect(at()).toBe("/dashboard");
    await pressBack();
    expect(at()).toBe("/insights");
  });

  it("opens the chosen template, and Back returns to the page it was opened on", async () => {
    await openPicker();
    fireEvent.click(screen.getByRole("button", { name: "Start from scratch" }));
    await settled();
    expect(picker()).toBeNull();
    expect(at() + window.location.search).toBe("/automations/new?type=classic");
    await pressBack();
    expect([at(), picker()]).toEqual(["/dashboard", null]);
    await pressBack();
    expect(at()).toBe("/insights");
  });

  it("reaches Settings from the Facebook tab", async () => {
    await openPicker();
    fireEvent.click(screen.getByRole("button", { name: "Facebook" }));
    fireEvent.click(await screen.findByRole("link", { name: "Connect one in Settings" }));
    await settled();
    expect([at(), picker()]).toEqual(["/settings", null]);
  });
});
