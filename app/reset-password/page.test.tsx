// @vitest-environment jsdom
import { AuthRetryableFetchError } from "@supabase/supabase-js";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRecoveryProof } from "@/src/lib/auth/recovery-proof";

const SECRET = "test-secret-at-least-32-characters";
const mocks = vi.hoisted(() => ({ proof: undefined as string | undefined, getClaims: vi.fn(), getUser: vi.fn() }));

vi.mock("@/src/lib/env", () => ({ getServerEnv: () => ({ publicSiteUrl: "https://linkar.in", authSessionSecret: SECRET }) }));
vi.mock("next/navigation", () => ({ usePathname: () => "/reset-password" }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (mocks.proof ? { value: mocks.proof } : undefined) }) }));
vi.mock("@/src/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({ auth: { getClaims: mocks.getClaims, getUser: mocks.getUser } }),
}));

const { default: ResetPasswordPage } = await import("./page");
const open = async (query: Record<string, string | string[]> = {}) => render(await ResetPasswordPage({ searchParams: Promise.resolve(query) }));

describe("the page to choose a password", () => {
  beforeEach(() => {
    mocks.proof = createRecoveryProof("user_1", SECRET);
    mocks.getClaims.mockReset().mockResolvedValue({ data: { claims: { sub: "user_1", aal: "aal1" } }, error: null });
    mocks.getUser.mockReset().mockResolvedValue({ data: { user: { id: "user_1", factors: [] } }, error: null });
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    vi.stubGlobal("IntersectionObserver", undefined);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("resets a password after a reset link", async () => {
    await open();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Set a new password");
    expect(screen.getByText(/sign in again on every device/)).toBeTruthy();
    expect(screen.queryByLabelText("Authenticator code")).toBeNull();
  });

  it("says why it is asked for after confirming a new account, and where it leads", async () => {
    mocks.proof = createRecoveryProof("user_1", SECRET, new Date(), { setup: true });
    await open({ next: "/workspaces?invite=raw" });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Choose your password");
    expect(screen.getByText(/Your email address is confirmed/)).toBeTruthy();
    expect(screen.queryByText(/sign in again on every device/)).toBeNull();
    expect(document.querySelector<HTMLInputElement>('input[name="next"]')?.value).toBe("/workspaces?invite=raw");
  });

  it("asks an account with an authenticator for its code", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: { id: "user_1", factors: [{ id: "f", status: "verified", factor_type: "totp" }] } }, error: null });
    await open();
    expect(screen.getByLabelText("Authenticator code").getAttribute("required")).not.toBeNull();
    cleanup();
    await open({ error: "code" });
    expect(screen.getByRole("alert").textContent).toBe("Enter the current six-digit code from your authenticator app.");
    expect(screen.getByLabelText("Authenticator code").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText("New password").getAttribute("aria-invalid")).toBeNull();
  });

  it("names what is wrong with a password", async () => {
    for (const [error, text] of [["password", /at least 12 characters/], ["long", /72 characters or fewer/], ["weak", /easy to guess/], ["same", /different from your current one/]] as const) {
      await open({ error });
      expect(screen.getByRole("alert").textContent, error).toMatch(text);
      cleanup();
    }
  });

  it("explains a page that was open too long, and offers nothing to an ordinary session", async () => {
    mocks.proof = undefined;
    await open({ error: "expired" });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("This page has expired");
    expect(screen.getByRole("link", { name: "Request a reset link" }).getAttribute("href")).toBe("/forgot-password");
    expect(document.querySelector("form")).toBeNull();
    cleanup();
    await open({ error: ["constructor", "x"] });
    expect(document.querySelector("form")).toBeNull();
  });

  it("does not call the link used up when the sign-in service is not answering", async () => {
    mocks.getClaims.mockResolvedValue({ data: null, error: new AuthRetryableFetchError("fetch failed", 0) });
    await open({ next: "/automations" });
    expect(screen.getByText(/not answering just now, and nothing has changed/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Try again" }).getAttribute("href")).toBe("/reset-password?next=%2Fautomations");
  });
});
