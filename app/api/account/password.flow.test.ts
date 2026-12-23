// Changing a password from the profile page, through the real route and the
// real Supabase client, against accounts that follow Supabase Auth's own rules
// (supabase-auth-fixture.ts).
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import { sessionCookies, sessionStorageKey } from "@/src/lib/auth/session-cookie-fixtures";
import { sessionHasEnded } from "@/src/lib/auth/session-cutoff";
import { FAKE_AUTHENTICATOR_CODE, FakeBrowser, startAccountsFixture, type AccountsFixture } from "@/src/lib/auth/supabase-auth-fixture";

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
const emailFailures = vi.hoisted(() => vi.fn());
const endKeysOfPerson = vi.hoisted(() => vi.fn<(userId: string) => Promise<void>>());
vi.mock("@/src/lib/workspace-mcp/keys", () => ({ endKeysOfPerson }));
vi.mock("@/src/lib/auth/auth-email-failures", async (original) => ({ ...(await original<typeof import("@/src/lib/auth/auth-email-failures")>()), noteAuthEmailFailure: emailFailures }));

const { GET, POST } = await import("./route");
const { POST: confirm } = await import("../auth/confirm/route");
const { POST: reset } = await import("../auth/reset-password/route");
const { logger } = await import("@/src/lib/logger");

let supabase: AccountsFixture;
beforeAll(async () => {
  supabase = await startAccountsFixture();
  env.supabaseUrl = supabase.url;
});
afterAll(() => supabase.close());
let networks = 0;
beforeEach(() => {
  supabase.reset();
  repository = createMemoryRepository();
  emailFailures.mockReset();
  endKeysOfPerson.mockReset().mockResolvedValue(undefined);
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
});

const plain = (url: string, init: RequestInit) => new Request(url, init);
const NOW = "the-password-of-today";
const NEXT = "the-password-from-now-on";

type Account = Parameters<AccountsFixture["newAccount"]>[0];
async function signedIn(details: Partial<Account> = {}) {
  const account = supabase.newAccount({ email: "mira@example.com", password: NOW, confirmedAt: "2026-10-01T08:00:00Z", ...details });
  await repository.ensureWorkspace(`workspace_${account.id}`, account.email, account.id);
  const browser = new FakeBrowser();
  const from = { "cf-connecting-ip": `198.51.100.${(networks += 1)}` };
  for (const { name, value } of sessionCookies(sessionStorageKey(supabase.url), supabase.openSession(account))) browser.jar.set(name, { value, path: "/" });
  const post = (fields: Record<string, string>) => browser.post(POST, plain, "/api/account", fields, from);
  return {
    account,
    browser,
    post,
    change: (fields: { currentPassword?: string; newPassword?: string; code?: string } = {}) => post({ action: "change-password", currentPassword: NOW, newPassword: NEXT, ...fields }),
    openLink: () => {
      const { tokenHash, type } = supabase.emails.at(-1)!;
      return browser.post(confirm, plain, "/api/auth/confirm", { token_hash: tokenHash, type }, from);
    },
    choosePassword: (password: string) => browser.post(reset, (url, init) => new NextRequest(url, init as ConstructorParameters<typeof NextRequest>[1]), "/api/auth/reset-password", { password }, from),
    profile: async () => {
      const response = await browser.open(GET, plain, "/api/account", from);
      return { status: response.status, data: (await response.json()).data };
    },
  };
}

describe("changing the password", () => {
  it("saves the new one, signs the other devices out and leaves this one signed in", async () => {
    const mira = await signedIn();
    supabase.openSession(mira.account);
    expect((await mira.change()).href).toBe("http://localhost:3000/profile?accountSaved=password");
    expect(supabase.opensWith("mira@example.com", NEXT)).toBe(true);
    expect(supabase.liveSessions(mira.account.id)).toBe(1);
    expect((await mira.profile()).status).toBe(200);
    expect(endKeysOfPerson.mock.calls).toEqual([[mira.account.id]]);
  });

  it("refuses every earlier sign-in from then on, before the keys end, so that none of them makes another key", async () => {
    const tenMinutesAgo = Math.floor(Date.now() / 1_000) - 600;
    vi.useFakeTimers({ toFake: ["Date"], now: tenMinutesAgo * 1_000 });
    const mira = await signedIn({ authenticator: { id: "factor-1", code: FAKE_AUTHENTICATOR_CODE, status: "verified" } });
    vi.useRealTimers();
    const refuses = async (seconds: number) => sessionHasEnded({ issuedAt: seconds, signedInAt: seconds }, (await repository.getPlatformUserControlState(mira.account.id))!);
    let refusedWhenKeysEnd = false;
    endKeysOfPerson.mockImplementation(async () => { refusedWhenKeysEnd = await refuses(tenMinutesAgo); });

    expect((await mira.change({ code: FAKE_AUTHENTICATOR_CODE })).searchParams.get("accountSaved")).toBe("password");
    expect(refusedWhenKeysEnd).toBe(true);
    expect(await refuses(Math.floor(Date.now() / 1_000))).toBe(false);
    expect((await mira.profile()).status).toBe(200);
  });

  it("is saved also when the earlier sign-ins could not be refused, which goes in the log", async () => {
    const mira = await signedIn();
    vi.spyOn(repository, "revokeUserSessions").mockRejectedValue(new Error("database is away"));
    expect((await mira.change()).searchParams.get("accountSaved")).toBe("password");
    expect(logger.error).toHaveBeenCalledWith("Sessions from before a new password last until their token expires", expect.objectContaining({ error: "database is away" }));
    expect(endKeysOfPerson).toHaveBeenCalled();
  });

  it("is saved also when the keys for Claude could not be ended, which goes in the log", async () => {
    endKeysOfPerson.mockRejectedValue(new Error("database is away"));
    expect((await (await signedIn()).change()).searchParams.get("accountSaved")).toBe("password");
    expect(logger.error).toHaveBeenCalledWith("Keys from before a new password still work", expect.objectContaining({ error: "database is away" }));
  });

  it("changes nothing when the current password is wrong, and stops after five tries", async () => {
    const mira = await signedIn();
    const before = [...mira.browser.jar];
    for (let i = 0; i < 5; i += 1) expect((await mira.change({ currentPassword: `guess-${i}` })).searchParams.get("accountError")).toBe("current");
    expect((await mira.change()).searchParams.get("accountError")).toBe("locked");
    expect([...mira.browser.jar]).toEqual(before);
    expect(supabase.opensWith("mira@example.com", NOW)).toBe(true);
    expect(supabase.liveSessions(mira.account.id)).toBe(1);
    expect(endKeysOfPerson).not.toHaveBeenCalled();
  });

  it("asks an account with an authenticator for its code, and stays at the same level of sign-in", async () => {
    const owner = await signedIn({ authenticator: { id: "factor-1", code: FAKE_AUTHENTICATOR_CODE, status: "verified" } });
    const before = [...owner.browser.jar];
    expect((await owner.change()).searchParams.get("accountError")).toBe("code");
    expect((await owner.change({ code: "000000" })).searchParams.get("accountError")).toBe("code");
    expect([...owner.browser.jar]).toEqual(before);
    expect(supabase.liveSessions(owner.account.id)).toBe(1);

    expect((await owner.change({ code: "123 456" })).searchParams.get("accountSaved")).toBe("password");
    expect(supabase.opensWith("mira@example.com", NEXT)).toBe(true);
    expect((await owner.profile()).data).toMatchObject({ authenticator: true });
  });

  it.each([
    ["one that is too short", { newPassword: "too-short" }, "password"],
    ["one that is too long to store", { newPassword: "é".repeat(40) }, "long"],
    ["the same one again", { newPassword: NOW }, "same"],
  ])("says what is wrong with %s, and keeps this device signed in", async (_, fields, error) => {
    const mira = await signedIn();
    const before = [...mira.browser.jar];
    expect((await mira.change(fields)).searchParams.get("accountError")).toBe(error);
    expect([...mira.browser.jar]).toEqual(before);
    expect(supabase.liveSessions(mira.account.id)).toBe(1);
  });

  it.each([
    ["/user", 422, "weak_password", "weak"],
    ["/token", 429, "over_request_rate_limit", "unavailable"],
    ["/token", 500, "unexpected_failure", "unavailable"],
  ])("does not blame the current password when %s answers %s", async (path, status, code, error) => {
    const mira = await signedIn();
    supabase.refuseWhen((request) => request.path === path && request.method !== "GET", status, code);
    expect((await mira.change()).searchParams.get("accountError")).toBe(error);
    expect(supabase.opensWith("mira@example.com", NOW)).toBe(true);
  });
});

describe("someone without a password they know", () => {
  it("who signs in with Google sets one through an email", async () => {
    const mira = await signedIn({ password: null, providers: ["google"] });
    expect((await mira.profile()).data).toMatchObject({ hasPassword: false, authenticator: false });
    expect((await mira.post({ action: "password-link" })).searchParams.get("accountSaved")).toBe("password-link");
    expect(supabase.emails).toMatchObject([{ to: "mira@example.com", type: "recovery", redirectTo: "http://localhost:3000/auth/confirm?type=recovery" }]);
    expect((await mira.openLink()).pathname).toBe("/reset-password");
    expect((await mira.choosePassword(NEXT)).searchParams.get("reset")).toBe("1");
    expect(supabase.opensWith("mira@example.com", NEXT)).toBe(true);
  });

  it("is told when the email could not be sent, and cannot ask for more than three an hour", async () => {
    const mira = await signedIn();
    supabase.refuse("/recover", 500, "unexpected_failure");
    expect((await mira.post({ action: "password-link" })).searchParams.get("accountError")).toBe("email-unavailable");
    expect(emailFailures).toHaveBeenCalledWith("password reset", expect.objectContaining({ status: 500 }));
    await mira.post({ action: "password-link" });
    await mira.post({ action: "password-link" });
    expect((await mira.post({ action: "password-link" })).searchParams.get("accountError")).toBe("email-locked");
  });
});

it("the profile says how somebody signs in, and an outage is not a missing account", async () => {
  const mira = await signedIn();
  expect(await mira.profile()).toMatchObject({ status: 200, data: { hasPassword: true, authenticator: false, role: "OWNER" } });
  // The first question only checks the session.
  let asked = 0;
  supabase.refuseWhen(({ path }) => path === "/user" && (asked += 1) > 1, 500, "unexpected_failure");
  expect((await mira.profile()).status).toBe(503);
  supabase.refuse("/user", 500, "unexpected_failure");
  expect((await mira.profile()).status).toBe(503);
});
