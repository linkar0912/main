// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionEnded, watchSession } from "@/src/lib/client/session";
import { WORKSPACE_CHANGE_EVENT } from "@/src/lib/client/workspace-data";
import { SignedOutNotice } from "./signed-out-notice";
import { useUnsavedChangesGuard } from "./unsaved-changes";

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let next: () => Response;

function Shell({ unsaved = false }: { unsaved?: boolean }) {
  useUnsavedChangesGuard(unsaved, "Leave without saving?");
  return useSessionEnded() ? <SignedOutNotice /> : <p>Signed in</p>;
}

/** Any screen's own request, with the answer the server gives. */
async function ask(url: string, response: Response) {
  next = () => response;
  await act(async () => {
    await fetch(url);
    // The reason is read from a copy of the answer.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => next()));
  watchSession();
  window.history.replaceState(null, "", "/automations/auto_1/edit?step=review");
});

afterEach(async () => {
  // Signed in again, for the next test.
  await ask("/api/automations", answer(200, { data: [] }));
  cleanup();
  vi.unstubAllGlobals();
});

describe("an ended session", () => {
  it("is said once, with a way to sign in and come back to the same page", async () => {
    render(<Shell />);
    await ask("/api/insights?days=14", answer(401, { error: "Unauthorized" }));

    expect(screen.getByRole("alert").textContent).toContain("You’ve been signed out. Sign in again to carry on.");
    const link = screen.getByRole("link", { name: "Sign in" });
    expect(link.getAttribute("href")).toBe("/login?next=%2Fautomations%2Fauto_1%2Fedit%3Fstep%3Dreview");
    expect(link.hasAttribute("target")).toBe(false);
  });

  it("keeps unsaved work: signing in opens in a new tab", async () => {
    render(<Shell unsaved />);
    await ask("/api/automations/auto_1", answer(401, { error: "unauthorized" }));

    expect(screen.getByRole("alert").textContent).toContain("Your changes are still here: sign in, then come back to this tab and save.");
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("target")).toBe("_blank");
  });

  it("asks again when the tab is back in front, and goes once an answer comes", async () => {
    render(<Shell unsaved />);
    await ask("/api/automations/auto_1", answer(401, { error: "Unauthorized" }));
    const lookAgain = vi.fn();
    window.addEventListener(WORKSPACE_CHANGE_EVENT, lookAgain);
    act(() => { window.dispatchEvent(new Event("focus")); });
    window.removeEventListener(WORKSPACE_CHANGE_EVENT, lookAgain);
    expect(lookAgain).toHaveBeenCalledOnce();

    await ask("/api/workspace/bootstrap", answer(200, { data: {} }));
    expect(screen.getByText("Signed in")).toBeTruthy();
  });

  it("is not guessed from other refusals", async () => {
    render(<Shell />);
    await ask("/api/billing/verify", answer(401, { error: "invalid_signature" }));
    await ask("https://graph.example.com/api/me", answer(401, { error: "Unauthorized" }));
    await ask("/api/broadcasts", answer(403, { error: "forbidden" }));
    expect(screen.getByText("Signed in")).toBeTruthy();
  });
});
