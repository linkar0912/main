// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// signOut answers the way auth-js does: { error }.
const mocks = vi.hoisted(() => ({ checkSignedInPerson: vi.fn(), redirect: vi.fn(), verifyOtp: vi.fn(), signOut: vi.fn(async () => ({ error: null })), host: "app.linkar.in" }));

vi.mock("@/src/lib/env", () => ({
  getServerEnv: () => ({ publicSiteUrl: "https://linkar.in", appUrl: "https://app.linkar.in", adminUrl: "https://admin.linkar.in" }),
}));
vi.mock("@/src/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/auth/session")>()),
  checkSignedInPerson: mocks.checkSignedInPerson,
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    mocks.redirect(path);
    throw new Error("NEXT_REDIRECT");
  },
  // The marketing header marks the current page.
  usePathname: () => "/login",
  unstable_rethrow: () => {},
}));
// No remembered plan intent unless a test sets the pricing query itself.
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers({ host: mocks.host }),
}));
vi.mock("@/src/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({ auth: { verifyOtp: mocks.verifyOtp, signOut: mocks.signOut } }),
}));

const { default: LoginPage, metadata: loginMetadata } = await import("./page");
const { POST: logout } = await import("@/app/api/auth/logout/route");
const { applicationOriginForPath } = await import("@/src/lib/site-routing");
const { contentSecurityPolicy } = await import("@/src/lib/security/headers");
const { default: SignupPage, metadata: signupMetadata } = await import("@/app/signup/page");
const { default: ConfirmPage } = await import("@/app/auth/confirm/page");

/** checkSignedInPerson's answer for someone signed in, who can open the app unless `denied`. */
const signedIn = (email: string, denied?: string) => ({
  person: { userId: "u1", email, issuedAt: null, signedInAt: null },
  access: denied ? { denied } : { workspaceId: "w1", email },
  authUnavailable: false,
});

describe("auth pages", () => {
  beforeEach(() => {
    mocks.checkSignedInPerson.mockReset().mockResolvedValue({ person: null, authUnavailable: false });
    mocks.redirect.mockReset();
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    vi.stubGlobal("IntersectionObserver", undefined);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    mocks.host = "app.linkar.in";
  });

  it("sends an already signed-in visitor on to their destination", async () => {
    mocks.checkSignedInPerson.mockResolvedValue(signedIn("a@example.com"));
    await expect(LoginPage({ searchParams: Promise.resolve({ next: "/automations" }) })).rejects.toThrow("NEXT_REDIRECT");
    expect(mocks.redirect).toHaveBeenCalledWith("/automations");
  });

  it("shows a signed-in visitor their invitation instead of dropping it", async () => {
    mocks.checkSignedInPerson.mockResolvedValue(signedIn("a@example.com"));
    for (const page of [LoginPage, SignupPage]) {
      await expect(page({ searchParams: Promise.resolve({ invite: "raw-token", next: "/automations" }) })).rejects.toThrow("NEXT_REDIRECT");
      expect(mocks.redirect).toHaveBeenLastCalledWith("/workspaces?invite=raw-token&next=%2Fautomations");
    }
  });

  it("tells someone who cannot open the app why, instead of asking them to sign in again", async () => {
    mocks.checkSignedInPerson.mockResolvedValue(signedIn("a@example.com", "person-suspended"));
    await expect(LoginPage({ searchParams: Promise.resolve({ next: "/automations" }) })).rejects.toThrow("NEXT_REDIRECT");
    expect(mocks.redirect).toHaveBeenLastCalledWith("/workspaces?next=%2Fautomations");
  });

  it("still offers the owner console's own form to an account without a workspace", async () => {
    mocks.host = "admin.linkar.in";
    mocks.checkSignedInPerson.mockResolvedValue(signedIn("owner@example.com", "no-workspace"));
    render(await LoginPage({ searchParams: Promise.resolve({ next: "/admin" }) }));
    expect(screen.getByRole("form", { name: "Sign in to Linkar" })).toBeTruthy();
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  // Nothing was submitted on a page load, so the notice does not mention a password.
  const SESSION_CHECK_NOTICE = "We could not check your sign-in just now, so signing in may not work yet. Try again in a minute.";

  it("still shows the form when the session check fails, with a notice that sign-in may not work yet", async () => {
    mocks.checkSignedInPerson.mockRejectedValue(Object.assign(new Error("Timed out fetching a new connection from the connection pool."), { code: "P2024" }));
    render(await LoginPage({ searchParams: Promise.resolve({ next: "/automations" }) }));

    expect(mocks.redirect).not.toHaveBeenCalled();
    const form = screen.getByRole("form", { name: "Sign in to Linkar" });
    expect(form.querySelector<HTMLInputElement>('input[name="next"]')?.value).toBe("/automations");
    const notice = screen.getByRole("alert");
    expect(notice.textContent).toBe(SESSION_CHECK_NOTICE);
    // The notice sits above the form.
    expect(notice.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the same notice when Supabase Auth could not answer the session check", async () => {
    mocks.checkSignedInPerson.mockResolvedValue({ person: null, authUnavailable: true });
    render(await LoginPage({ searchParams: Promise.resolve({ next: "/automations" }) }));

    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe(SESSION_CHECK_NOTICE);
    expect(screen.getByRole("form", { name: "Sign in to Linkar" })).toBeTruthy();
  });

  it("keeps a more specific error from the last attempt over the notice", async () => {
    mocks.checkSignedInPerson.mockRejectedValue(new Error("database unreachable"));
    render(await LoginPage({ searchParams: Promise.resolve({ error: "locked" }) }));
    expect(screen.getByRole("alert").textContent).toBe("Too many attempts. Wait fifteen minutes before trying again.");
  });

  it("says the password was not checked when the login route could not reach Supabase Auth", async () => {
    render(await LoginPage({ searchParams: Promise.resolve({ error: "unavailable" }) }));
    expect(screen.getByRole("alert").textContent).toBe("We could not reach the sign-in service, so your password was not checked. Try again in a minute.");
    expect(screen.getByRole("form", { name: "Sign in to Linkar" })).toBeTruthy();
  });

  it("shows no notice when the session check simply finds no session", async () => {
    render(await LoginPage({ searchParams: Promise.resolve({}) }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps owner-console sign-in on the console host, whatever next it was given", async () => {
    mocks.host = "admin.linkar.in";
    for (const next of [undefined, "/dashboard", "/onboarding", "/administrator"]) {
      render(await LoginPage({ searchParams: Promise.resolve(next === undefined ? {} : { next }) }));
      const form = screen.getByRole("form", { name: "Sign in to Linkar" });
      expect(form.querySelector<HTMLInputElement>('input[name="next"]')?.value, String(next)).toBe("/admin");
      cleanup();
    }
    render(await LoginPage({ searchParams: Promise.resolve({ next: "/admin/system?tab=jobs" }) }));
    expect(screen.getByRole("form", { name: "Sign in to Linkar" }).querySelector<HTMLInputElement>('input[name="next"]')?.value)
      .toBe("/admin/system?tab=jobs");
  });

  it("sends a signed-in owner on the console host to the console, not the workspace", async () => {
    mocks.host = "admin.linkar.in";
    mocks.checkSignedInPerson.mockResolvedValue(signedIn("owner@example.com"));
    await expect(LoginPage({ searchParams: Promise.resolve({ next: "/dashboard" }) })).rejects.toThrow("NEXT_REDIRECT");
    expect(mocks.redirect).toHaveBeenCalledWith("/admin");
  });

  it("leaves next alone on the app host", async () => {
    render(await LoginPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByRole("form", { name: "Sign in to Linkar" }).querySelector<HTMLInputElement>('input[name="next"]')?.value).toBe("/dashboard");
  });

  it("signs the owner out and back in without leaving the console origin", async () => {
    // Sign out on admin.linkar.in lands on its own login page, carrying next=/admin.
    const response = await logout(new Request("http://127.0.0.1:3000/api/auth/logout", { method: "POST", headers: { "x-forwarded-host": "admin.linkar.in" } }));
    expect(mocks.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(response.status).toBe(303);
    const login = new URL(response.headers.get("location") ?? "");
    expect(login.href).toBe("https://admin.linkar.in/login?next=%2Fadmin");

    // That page, and a bookmarked one with no next or a workspace next, post a
    // next the login route answers on the console origin, success or error.
    mocks.host = login.host;
    const env = { appUrl: "https://app.linkar.in", adminUrl: "https://admin.linkar.in" };
    const formAction = contentSecurityPolicy({ production: true, publicSite: false }).split(";").map((part) => part.trim().split(/\s+/)).find(([name]) => name === "form-action")?.slice(1) ?? [];
    for (const params of [Object.fromEntries(login.searchParams), {}, { next: "/dashboard" }]) {
      render(await LoginPage({ searchParams: Promise.resolve(params) }));
      const next = screen.getByRole("form", { name: "Sign in to Linkar" }).querySelector<HTMLInputElement>('input[name="next"]')?.value ?? "";
      const destination = applicationOriginForPath(next, env);
      expect(destination, JSON.stringify(params)).toBe(login.origin);
      expect(formAction).toContain("'self'");
      cleanup();
    }
  });

  it("signs a workspace member out to the app host's login page", async () => {
    const response = await logout(new Request("http://127.0.0.1:3000/api/auth/logout", { method: "POST", headers: { "x-forwarded-host": "app.linkar.in" } }));
    expect(response.headers.get("location")).toBe("https://app.linkar.in/login");
  });

  it("explains an expired confirmation link and offers to resend it", async () => {
    render(await LoginPage({ searchParams: Promise.resolve({ verify: "invalid" }) }));
    expect(screen.getByRole("alert").textContent).toMatch(/confirmation link is invalid or has expired/i);
    const form = screen.getByRole("form", { name: "Resend confirmation email" });
    expect(form.getAttribute("action")).toBe("/api/auth/resend-confirmation");
  });

  it("names a cancelled OAuth sign-in as cancelled", async () => {
    render(await LoginPage({ searchParams: Promise.resolve({ error: "cancelled" }) }));
    expect(screen.getByRole("alert").textContent).toMatch(/Sign-in was cancelled/);
  });

  it("says which sign-in did not finish and what else to try", async () => {
    render(await LoginPage({ searchParams: Promise.resolve({ error: "oauth" }) }));
    expect(screen.getByRole("alert").textContent).toBe("Signing in with Google or Facebook did not finish. Try again, or use your email and password.");
  });

  it("explains each way a Google or Facebook sign-in can stop", async () => {
    const copy: Record<string, string> = {
      "oauth-unavailable": "We could not finish signing you in just now. Try again in a minute.",
      "oauth-confirm": "Check your inbox. We sent a link to confirm your email address. Open it, then sign in again.",
      "oauth-blocked": "This account cannot sign in. Contact support if you think this is a mistake.",
      "oauth-signup-disabled": "New accounts cannot be created right now. Try again later, or sign in with an existing account.",
      "oauth-no-email": "Facebook did not share your email address, so we could not sign you in. Try again and allow access to your email, or continue with Google or your email and password.",
      "invite-mismatch": "That invitation was sent to a different email address, has expired, or was already used. Continue with the account the invitation was sent to, or ask for a new invitation.",
    };
    for (const [error, text] of Object.entries(copy)) {
      render(await LoginPage({ searchParams: Promise.resolve({ error, next: "/automations", invite: "raw-token" }) }));
      expect(screen.getByRole("alert").textContent, error).toBe(text);
      expect(text, error).not.toMatch(/\u2014|\bpayloads?\b|\brecipients?\b|\bwebhooks?\b/i);
      // The invitation stays on the form, so the next attempt can still accept it.
      expect(screen.getByRole("form", { name: "Sign in to Linkar" }).querySelector<HTMLInputElement>('input[name="invite"]')?.value, error).toBe("raw-token");
      cleanup();
    }
  });

  it("carries an invite through the login form, OAuth links and the signup link", async () => {
    render(await LoginPage({ searchParams: Promise.resolve({ next: "/automations", invite: "raw-token" }) }));
    const form = screen.getByRole("form", { name: "Sign in to Linkar" });
    expect(form.querySelector<HTMLInputElement>('input[name="invite"]')?.value).toBe("raw-token");
    expect(screen.getByRole("link", { name: "Create an account" }).getAttribute("href"))
      .toBe("/signup?next=%2Fautomations&invite=raw-token");
    expect(screen.getByRole("link", { name: /Continue with Google/ }).getAttribute("href")).toContain("invite=raw-token");
  });

  it("shows the Terms and Privacy consent line above the sign-in actions", async () => {
    render(await LoginPage({ searchParams: Promise.resolve({}) }));
    const notice = document.querySelector("[data-auth-legal]");
    expect(notice?.textContent).toMatch(/By continuing you agree to the Terms and Privacy Policy/);
    expect(notice?.querySelector("a")?.getAttribute("href")).toBe("https://linkar.in/terms");
  });

  it("keeps the auth pages out of search indexes with their own titles", () => {
    expect(loginMetadata.robots).toEqual({ index: false, follow: false });
    expect(String(loginMetadata.title)).toMatch(/^Sign in · /);
    expect(signupMetadata.robots).toEqual({ index: false, follow: false });
  });

  it("links password rules to the signup password field", async () => {
    render(await SignupPage({ searchParams: Promise.resolve({}) }));
    const password = document.querySelector<HTMLInputElement>('input[name="password"]');
    expect(password?.getAttribute("aria-describedby")).toBe("signup-password-rules");
    expect(document.getElementById("signup-password-rules")?.textContent).toMatch(/12 characters/);
  });

  it("opens for an address that repeats a value or names something that is no message", async () => {
    for (const params of [{ error: ["locked", "invalid"] }, { next: ["/automations", "/admin"] }, { error: "constructor" }, { error: "toString", notice: "valueOf" }, { invite: ["a", "b"], email: ["x", "y"] }]) {
      for (const [page, form] of [[LoginPage, "Sign in to Linkar"], [SignupPage, "Create your account"]] as const) {
        render(await page({ searchParams: Promise.resolve(params) }));
        expect(screen.getByRole("form", { name: form }), JSON.stringify(params)).toBeTruthy();
        // The first value counts, and a made-up code shows no message.
        if (Array.isArray(params.error)) expect(screen.getByRole("alert").textContent).toMatch(/^Too many/);
        else expect(screen.queryByRole("alert"), JSON.stringify(params)).toBeNull();
        if (Array.isArray(params.next)) expect(document.querySelector<HTMLInputElement>('input[name="next"]')?.value).toBe("/automations");
        cleanup();
      }
    }
  });

  it("tells somebody who had an account already what the email is for", async () => {
    render(await SignupPage({ searchParams: Promise.resolve({ sent: "1", email: "known@example.com" }) }));
    expect(screen.getByRole("heading", { name: "Check your email" })).toBeTruthy();
    expect(screen.getByText(/Did you already have an account with this address\?/).textContent).toContain("the link lets you choose a new password");
    expect(screen.getByRole("link", { name: "sign in" }).getAttribute("href")).toBe("/login?next=%2Fautomations");
  });

  it("keeps a confirmation link usable when it could not be checked", async () => {
    render(await ConfirmPage({ searchParams: Promise.resolve({ token_hash: "hash", type: "signup", next: "/automations", error: "unavailable" }) }));
    expect(screen.getByRole("alert").textContent).toBe("We could not check your link just now. It still works: try again in a minute.");
    expect(document.querySelector<HTMLInputElement>('input[name="token_hash"]')?.value).toBe("hash");
  });

  it("offers resend and start over on the signup confirmation screen", async () => {
    render(await SignupPage({ searchParams: Promise.resolve({ sent: "1", email: "new@example.com", invite: "raw-token" }) }));
    const form = screen.getByRole("form", { name: "Resend confirmation email" });
    expect(form.querySelector<HTMLInputElement>('input[name="email"]')?.value).toBe("new@example.com");
    expect(form.querySelector<HTMLInputElement>('input[name="invite"]')?.value).toBe("raw-token");
    expect(screen.getByRole("link", { name: "Start over" }).getAttribute("href")).toBe("/signup?next=%2Fautomations&invite=raw-token");
  });

  it("does not verify an email token on page load; it asks for a click that POSTs", async () => {
    render(await ConfirmPage({ searchParams: Promise.resolve({ token_hash: "hash", type: "signup", next: "/automations" }) }));
    expect(mocks.verifyOtp).not.toHaveBeenCalled();
    const form = document.querySelector("form");
    expect(form?.getAttribute("method")).toBe("post");
    expect(form?.getAttribute("action")).toBe("/api/auth/confirm");
    expect(form?.querySelector<HTMLInputElement>('input[name="token_hash"]')?.value).toBe("hash");
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
  });

  it("says that an owner's link from the console leaves the password alone", async () => {
    render(await ConfirmPage({ searchParams: Promise.resolve({ token_hash: "hash", type: "recovery", next: "/admin/security" }) }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Confirm it’s you");
    expect(screen.getByText(/Your password stays as it is/)).toBeTruthy();

    cleanup();
    render(await ConfirmPage({ searchParams: Promise.resolve({ token_hash: "hash", type: "recovery" }) }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Reset your password");
  });

  it("has a field on sign-up that people neither see nor reach, and explains itself when something filled it", async () => {
    render(await SignupPage({ searchParams: Promise.resolve({}) }));
    const field = screen.getByRole("form", { name: "Create your account" }).querySelector<HTMLInputElement>('input[name="website"]')!;
    expect(field.closest(".sr-only")?.getAttribute("aria-hidden")).toBe("true");
    expect(field.tabIndex).toBe(-1);
    expect(field.autocomplete).toBe("off");
    expect(field.value).toBe("");

    cleanup();
    render(await SignupPage({ searchParams: Promise.resolve({ error: "filled", email: "new@example.com" }) }));
    expect(screen.getByRole("alert").textContent).toBe("Something in your browser filled in a field that stays empty. Reload this page and type your details yourself, or continue with Google.");
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("new@example.com");
  });

  it("tells a returning customer that checkout follows sign-in, unless they were invited", async () => {
    render(await LoginPage({ searchParams: Promise.resolve({ plan: "growth", interval: "annual" }) }));
    expect(screen.getByRole("status").textContent).toBe("You picked the Growth plan, billed yearly. Sign in and we will take you to checkout.");

    cleanup();
    render(await LoginPage({ searchParams: Promise.resolve({ plan: "growth", interval: "annual", invite: "raw-token" }) }));
    expect(screen.queryByText(/You picked the/)).toBeNull();

    cleanup();
    render(await LoginPage({ searchParams: Promise.resolve({ plan: "free" }) }));
    expect(screen.queryByText(/You picked the/)).toBeNull();
  });

  it("carries the picked plan through a signup confirmation link opened in another browser", async () => {
    render(await ConfirmPage({ searchParams: Promise.resolve({ token_hash: "hash", type: "signup", next: "/automations", plan: "agency", interval: "annual" }) }));
    const form = document.querySelector("form");
    expect(form?.querySelector<HTMLInputElement>('input[name="plan"]')?.value).toBe("agency");
    expect(form?.querySelector<HTMLInputElement>('input[name="interval"]')?.value).toBe("annual");

    cleanup();
    render(await ConfirmPage({ searchParams: Promise.resolve({ token_hash: "hash", type: "signup", plan: "agency", interval: "annual", invite: "raw-token" }) }));
    expect(document.querySelector('input[name="plan"]')).toBeNull();

    cleanup();
    render(await ConfirmPage({ searchParams: Promise.resolve({ token_hash: "hash", type: "recovery", plan: "agency" }) }));
    expect(document.querySelector('input[name="plan"]')).toBeNull();
  });
});
