// Supabase limits every calling address, and for Supabase all visitors are
// this server. These run the real routes, the real proxy and the real Supabase
// client against accounts that enforce Supabase's default limits
// (supabase-auth-fixture.ts): one person must not use up what everyone shares.
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import { sessionCookies, sessionStorageKey } from "@/src/lib/auth/session-cookie-fixtures";
import { FakeBrowser, startAccountsFixture, type AccountsFixture } from "@/src/lib/auth/supabase-auth-fixture";
import { forgetRefreshes } from "@/src/lib/supabase/token-refresh";

const env = vi.hoisted(() => ({
  appUrl: "http://localhost:3000", adminUrl: "http://localhost:3000", publicSiteUrl: "http://localhost:3000",
  authSessionSecret: "test-secret-at-least-32-characters", trustedProxyHops: 1, redisUrl: undefined, platformOwnerUserIds: [] as string[],
  supabaseUrl: "", supabasePublishableKey: "sb_publishable_test", supabaseServiceRoleKey: "service", supabaseIpForwardingKey: undefined as string | undefined,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => env }));
vi.mock("next/headers", () => ({ cookies: async () => FakeBrowser.current!.store(), headers: async () => FakeBrowser.current!.headers() }));
let repository = createMemoryRepository();
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));
vi.mock("@/src/lib/auth/seat-limit", () => ({ teamSeatLimit: async () => null }));

const { POST: login } = await import("./login/route");
const { POST: confirm } = await import("./confirm/route");
const { POST: account } = await import("../account/route");
const { getValidatedSession } = await import("@/src/lib/auth/session");
const { proxy } = await import("@/proxy");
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
  supabase.limitCalls();
  forgetRefreshes();
  repository = createMemoryRepository();
  env.supabaseIpForwardingKey = undefined;
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
});

const plain = (url: string, init: RequestInit) => new Request(url, init);
const next = (url: string, init: RequestInit) => new NextRequest(url, init as ConstructorParameters<typeof NextRequest>[1]);
const PASSWORD = "a-password-that-works";

/** Someone with an account and a workspace, at one browser on a network of their own. */
async function customer(email: string, { signedIn }: { signedIn?: "fresh" | "expired" } = {}) {
  const account = supabase.newAccount({ email, password: PASSWORD, confirmedAt: "2026-10-01T08:00:00Z" });
  await repository.ensureWorkspace(`workspace_${account.id}`, email, account.id);
  const visitor = stranger();
  if (signedIn) {
    for (const { name, value } of sessionCookies(sessionStorageKey(supabase.url), supabase.openSession(account, { expired: signedIn === "expired" }))) visitor.browser.jar.set(name, { value, path: "/" });
  }
  return { ...visitor, account, email };
}
/** Someone nobody knows, on a network of their own. */
function stranger() {
  const browser = new FakeBrowser();
  const from = { "cf-connecting-ip": `198.51.100.${(networks += 1)}` };
  return {
    browser,
    openPage: (path = "/dashboard") => browser.open(proxy, next, path, { ...from, "sec-fetch-dest": "document" }),
    askApi: () => browser.open(async (request: Request) => Response.json({ signedIn: (await getValidatedSession(request)) !== null }), plain, "/api/dashboard", from).then((response) => response.json()),
    signIn: (email: string, password = PASSWORD) => browser.post(login, plain, "/api/auth/login", { email, password, next: "/automations" }, from),
    openLink: (tokenHash: string, type: string) => browser.post(confirm, plain, "/api/auth/confirm", { token_hash: tokenHash, type }, from),
    changePassword: (currentPassword: string) => browser.post(account, plain, "/api/account", { action: "change-password", currentPassword, newPassword: "a-new-password-of-mine" }, from),
  };
}
const asked = (path: string) => supabase.requests.filter((request) => request.path.startsWith(path)).length;

/** What must keep working for everybody else, whatever one person does. */
async function everyoneElseIsFine() {
  const returning = await customer("returning@example.com", { signedIn: "expired" });
  expect((await returning.openPage()).status).toBe(200);
  const other = await customer("other@example.com");
  expect((await other.signIn("other@example.com")).pathname).toBe("/automations");
}

describe("everyone else can still sign in, and stays signed in", () => {
  it("while one person tries passwords on the change-password form", async () => {
    const guesser = await customer("guesser@example.com", { signedIn: "fresh" });
    const answers: (string | null)[] = [];
    for (let i = 0; i < 60; i += 1) answers.push((await guesser.changePassword(`guess-${i}`)).searchParams.get("accountError"));
    expect(answers.slice(0, 5)).toEqual(Array(5).fill("current"));
    expect(new Set(answers.slice(5))).toEqual(new Set(["locked"]));
    expect(asked("/token?grant_type=password")).toBe(5);
    await everyoneElseIsFine();
  });

  it("while one visitor tries many addresses on the sign-in form", async () => {
    const visitor = stranger();
    const answers: (string | null)[] = [];
    for (let i = 0; i < 60; i += 1) answers.push((await visitor.signIn(`somebody-${i}@example.com`, "a-guess-of-mine")).searchParams.get("error"));
    expect(answers.filter((answer) => answer === "busy")).toHaveLength(45);
    await everyoneElseIsFine();
  });

  it("while one visitor sends sessions that are not real", async () => {
    const visitor = stranger();
    const account = supabase.newAccount({ email: "made-up@example.com" });
    const statuses: number[] = [];
    for (let i = 0; i < 60; i += 1) {
      visitor.browser.jar.clear();
      const session = { ...supabase.openSession(account, { expired: true }), refresh_token: `made-up-${i}` };
      for (const { name, value } of sessionCookies(sessionStorageKey(supabase.url), session)) visitor.browser.jar.set(name, { value, path: "/" });
      statuses.push((await visitor.openPage()).status);
    }
    expect(statuses.filter((status) => status === 307)).toHaveLength(15);
    expect(statuses.filter((status) => status === 503)).toHaveLength(45);
    await everyoneElseIsFine();
  });
});

it("a real confirmation link works while one visitor tries made-up ones", async () => {
  const visitor = stranger();
  const answers: (string | null)[] = [];
  for (let i = 0; i < 40; i += 1) {
    const back = await visitor.openLink(`made-up-${i}`, "signup");
    answers.push(back.searchParams.get("error") ?? back.searchParams.get("verify"));
  }
  expect(answers.filter((answer) => answer === "locked")).toHaveLength(25);

  supabase.newAccount({ email: "new@example.com", password: PASSWORD, confirmationToken: "a-real-link" });
  supabase.newAccount({ email: "forgot@example.com", password: PASSWORD, confirmedAt: "2026-10-01T08:00:00Z", recoveryToken: "a-real-reset-link" });
  expect((await stranger().openLink("a-real-link", "signup")).pathname).toBe("/reset-password");
  expect((await stranger().openLink("a-real-reset-link", "recovery")).href).toBe("http://localhost:3000/reset-password");
});

it("a page and everything it loads refresh an expired session once", async () => {
  const mira = await customer("mira@example.com", { signedIn: "expired" });
  const page = mira.openPage();
  const loads = Array.from({ length: 6 }, () => mira.askApi());
  expect((await page).status).toBe(200);
  expect(await Promise.all(loads)).toEqual(Array(6).fill({ signedIn: true }));
  expect(asked("/token?grant_type=refresh_token")).toBe(1);
  expect(await mira.askApi()).toEqual({ signedIn: true });
  expect(asked("/token?grant_type=refresh_token")).toBe(1);
});

describe("naming the visitor to Supabase", () => {
  it("happens only with a secret key", async () => {
    const mira = await customer("mira@example.com");
    await mira.signIn("mira@example.com");
    expect(supabase.requests.at(-1)!.headers).toMatchObject({ apikey: "sb_publishable_test" });
    expect(supabase.requests.some((request) => "sb-forwarded-for" in request.headers)).toBe(false);

    env.supabaseIpForwardingKey = "sb_secret_test";
    const arun = await customer("arun@example.com", { signedIn: "expired" });
    expect((await arun.openPage()).status).toBe(200);
    expect(supabase.requests.at(-1)!.headers).toMatchObject({ apikey: "sb_secret_test", "sb-forwarded-for": `198.51.100.${networks}` });
    expect((await arun.signIn("arun@example.com")).pathname).toBe("/automations");
    expect(supabase.requests.at(-1)!.headers).toMatchObject({ apikey: "sb_secret_test", "sb-forwarded-for": `198.51.100.${networks}` });
  });
});
