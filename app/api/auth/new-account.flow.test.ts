// A new account from sign-up to the first password that works, through the real
// route handlers and the real Supabase client, against accounts that follow
// Supabase Auth's own rules (supabase-auth-fixture.ts).
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import { FakeBrowser, startAccountsFixture, type AccountsFixture } from "@/src/lib/auth/supabase-auth-fixture";

const env = vi.hoisted(() => ({
  appUrl: "http://localhost:3000", adminUrl: "http://localhost:3000", publicSiteUrl: "http://localhost:3000",
  authSessionSecret: "test-secret-at-least-32-characters", trustedProxyHops: 1, redisUrl: undefined, platformOwnerUserIds: [] as string[],
  supabaseUrl: "", supabasePublishableKey: "publishable", supabaseServiceRoleKey: "secret",
}));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => env }));
vi.mock("next/headers", () => ({ cookies: async () => FakeBrowser.current!.store(), headers: async () => FakeBrowser.current!.headers() }));
let repository = createMemoryRepository();
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));
vi.mock("@/src/lib/auth/seat-limit", () => ({ teamSeatLimit: async () => null }));

const { POST: signup } = await import("./signup/route");
const { POST: resend } = await import("./resend-confirmation/route");
const { POST: confirm } = await import("./confirm/route");
const { POST: reset } = await import("./reset-password/route");
const { POST: login } = await import("./login/route");

let supabase: AccountsFixture;
beforeAll(async () => {
  supabase = await startAccountsFixture();
  env.supabaseUrl = supabase.url;
});
afterAll(() => supabase.close());
let visitors = 0;
beforeEach(() => {
  supabase.reset();
  repository = createMemoryRepository();
});

const EMAIL = "mira@example.com";
/** A person at one browser, on a network of their own. */
function person() {
  const browser = new FakeBrowser();
  const from = { "cf-connecting-ip": `198.51.100.${(visitors += 1)}` };
  const plain = (url: string, init: RequestInit) => new Request(url, init);
  return {
    browser,
    signUp: (password: string) => browser.post(signup, plain, "/api/auth/signup", { email: EMAIL, password, next: "/automations" }, from),
    resend: () => browser.post(resend, plain, "/api/auth/resend-confirmation", { email: EMAIL, from: "signup" }, from),
    /** Opens the newest email, as its page does. */
    openLink: () => {
      const { tokenHash, type } = supabase.emails.at(-1)!;
      return browser.post(confirm, plain, "/api/auth/confirm", { token_hash: tokenHash, type, next: "/automations" }, from);
    },
    choosePassword: (password: string, next?: string) =>
      browser.post(reset, (url, init) => new NextRequest(url, init as ConstructorParameters<typeof NextRequest>[1]), "/api/auth/reset-password", { password, ...(next ? { next } : {}) }, from),
    signIn: (password: string) => browser.post(login, plain, "/api/auth/login", { email: EMAIL, password, next: "/automations" }, from),
  };
}

describe("a new account", () => {
  it("opens with the password typed at sign-up when the link is opened in the same browser", async () => {
    const mira = person();
    expect((await mira.signUp("the-password-mira-typed")).searchParams.get("sent")).toBe("1");
    expect((await mira.openLink()).pathname).toBe("/automations");
    expect((await person().signIn("the-password-mira-typed")).pathname).toBe("/automations");
  });

  it("only opens with the password chosen after confirming when somebody had signed up with the address before", async () => {
    await person().signUp("typed-by-somebody-else");
    const mira = person();
    await mira.signUp("the-password-mira-typed");

    const choose = await mira.openLink();
    expect(choose.pathname).toBe("/reset-password");
    // From the moment the address is confirmed, not only once a password is chosen.
    expect(supabase.opensWith(EMAIL, "typed-by-somebody-else")).toBe(false);
    expect((await person().signIn("typed-by-somebody-else")).searchParams.get("error")).toBe("invalid");

    const next = choose.searchParams.get("next")!;
    expect((await mira.choosePassword("the-password-mira-chose", next)).pathname).toBe("/automations");
    expect((await person().signIn("the-password-mira-chose")).pathname).toBe("/automations");
    expect((await person().signIn("typed-by-somebody-else")).searchParams.get("error")).toBe("invalid");
  });

  it("does not leave somebody who signed up twice with a password that is not theirs", async () => {
    const mira = person();
    await mira.signUp("the-first-password");
    await mira.signUp("the-second-password");
    expect((await mira.openLink()).pathname).toBe("/reset-password");
    expect(supabase.opensWith(EMAIL, "the-first-password")).toBe(false);
  });

  it("asks for a password when the link is opened on another device, and keeps the person signed in there", async () => {
    await person().signUp("typed-on-the-phone");
    const laptop = person();
    const choose = await laptop.openLink();
    expect(choose.pathname).toBe("/reset-password");
    await laptop.choosePassword("chosen-on-the-laptop", choose.searchParams.get("next")!);
    expect(supabase.liveSessions(supabase.accounts[0].id)).toBe(1);
    expect((await person().signIn("chosen-on-the-laptop")).pathname).toBe("/automations");
  });
});

describe("signing up again with an account from before", () => {
  it("leads to a new password through the email, also after asking for it once more", async () => {
    const account = supabase.newAccount({ email: EMAIL, password: "forgotten-long-ago", confirmedAt: "2026-10-01T08:00:00Z" });
    await repository.ensureWorkspace("workspace_mira", EMAIL, account.id);
    const mira = person();
    expect((await mira.signUp("a-new-password-typed")).searchParams.get("sent")).toBe("1");
    expect((await mira.resend()).searchParams.get("notice")).toBe("resent");
    expect(supabase.emails.map(({ type }) => type)).toEqual(["recovery", "recovery"]);

    expect((await mira.openLink()).pathname).toBe("/reset-password");
    expect((await mira.choosePassword("chosen-by-mira-now")).searchParams.get("reset")).toBe("1");
    expect(supabase.liveSessions(account.id)).toBe(0);
    expect((await person().signIn("chosen-by-mira-now")).pathname).toBe("/automations");
  });
});
