// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrivateMemory, forgetPrivateMemory } from "@/src/lib/client/private-memory";
import { useSessionEnded, watchSession } from "@/src/lib/client/session";
import { WORKSPACE_CHANGE_EVENT } from "@/src/lib/client/workspace-data";
import { SignedOutNotice } from "./signed-out-notice";
import { useUnsavedChangesGuard } from "./unsaved-changes";

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let next: () => Response;
/** What GET /api/account says when it is asked whether the sign-in really ended. */
let account: () => Promise<Response>;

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
  account = async () => answer(401, { error: "Unauthorized" });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/account" ? account() : next()));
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

  it("keeps a reply that is only half typed, also on another page than the inbox", async () => {
    const drafts = createPrivateMemory("");
    render(<Shell />);
    await ask("/api/inbox", answer(401, { error: "Unauthorized" }));
    expect(screen.getByRole("link", { name: "Sign in" }).hasAttribute("target")).toBe(false);

    act(() => { drafts.change("contact_1", () => "Yes, we ship to"); });
    expect(screen.getByRole("alert").textContent).toContain("What you typed is still here: sign in, then come back to this tab.");
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("target")).toBe("_blank");

    act(() => { forgetPrivateMemory(); });
    expect(screen.getByRole("alert").textContent).toContain("Sign in again to carry on.");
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

  it("is not said while the sign-in only could not be checked", async () => {
    render(<Shell />);
    account = async () => answer(503, { error: "account_unavailable", retryable: true });
    await ask("/api/insights?days=14", answer(401, { error: "Unauthorized" }));
    account = async () => { throw new TypeError("Failed to fetch"); };
    await ask("/api/insights?days=14", answer(401, { error: "Unauthorized" }));
    expect(screen.getByText("Signed in")).toBeTruthy();

    account = async () => answer(401, { error: "Unauthorized" });
    await ask("/api/insights?days=14", answer(401, { error: "Unauthorized" }));
    expect(screen.getByRole("alert").textContent).toContain("You’ve been signed out.");
  });

  it("is looked up once when a whole screen is refused at the same time", async () => {
    render(<Shell />);
    const asked = vi.fn(async () => answer(401, { error: "Unauthorized" }));
    account = asked;
    next = () => answer(401, { error: "Unauthorized" });
    await act(async () => {
      await Promise.all([fetch("/api/insights"), fetch("/api/automations"), fetch("/api/contacts")]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(asked).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("is not guessed from other refusals", async () => {
    render(<Shell />);
    await ask("/api/billing/verify", answer(401, { error: "invalid_signature" }));
    await ask("https://graph.example.com/api/me", answer(401, { error: "Unauthorized" }));
    await ask("/api/broadcasts", answer(403, { error: "forbidden" }));
    expect(screen.getByText("Signed in")).toBeTruthy();
  });
});
