// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/src/lib/env", () => ({ getServerEnv: () => ({ publicSiteUrl: "https://linkar.in" }) }));
vi.mock("@/src/components/marketing/marketing-header", () => ({ MarketingHeader: () => null }));
vi.mock("@/src/components/marketing/marketing-footer", () => ({ MarketingFooter: () => null }));
vi.mock("@/src/lib/auth/session", async () => ({ safeNextPath: (value: unknown) => (typeof value === "string" && value.startsWith("/") ? value : "/dashboard") }));

const { default: ConfirmPage } = await import("./page");
afterEach(cleanup);

describe("the page a link from an email opens", () => {
  it.each([
    [{ type: "recovery" }, "Reset your password", /choose a new password/],
    // Sent by the owner console: this link is not about the password.
    [{ type: "recovery", next: "/admin/security" }, "Confirm it’s you", /Your password stays as it is/],
    [{ type: "signup", next: "/automations" }, "Confirm your email", /confirm your email address/],
  ])("says what it is for: %o", async (params, title, text) => {
    render(await ConfirmPage({ searchParams: Promise.resolve({ token_hash: "hash", ...params }) }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(title);
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
  });
});
