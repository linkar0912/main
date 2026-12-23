// An owner's first authenticator, through the real routes and the real
// Supabase client, against accounts that follow Supabase Auth's own rules
// (supabase-auth-fixture.ts).
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import { FAKE_AUTHENTICATOR_CODE, FakeBrowser, startAccountsFixture, type AccountsFixture } from "@/src/lib/auth/supabase-auth-fixture";

const env = vi.hoisted(() => ({
  appUrl: "http://localhost:3000", adminUrl: "http://localhost:3000", publicSiteUrl: "http://localhost:3000",
  authSessionSecret: "test-secret-at-least-32-characters", trustedProxyHops: 1, redisUrl: undefined, platformOwnerUserIds: [] as string[],
  supabaseUrl: "", supabasePublishableKey: "publishable", supabaseServiceRoleKey: "secret",
}));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => env }));
vi.mock("next/headers", () => ({ cookies: async () => FakeBrowser.current!.store(), headers: async () => FakeBrowser.current!.headers() }));
vi.mock("@/src/lib/prisma", () => ({ prisma: {} }));
const audit = vi.hoisted(() => ({ appendAdminAuditEvent: vi.fn() }));
vi.mock("@/src/lib/admin/audit", () => audit);
let repository = createMemoryRepository();
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));

const { GET, POST } = await import("./route");
const { POST: login } = await import("@/app/api/auth/login/route");
const { POST: confirm } = await import("@/app/api/auth/confirm/route");
const { POST: reset } = await import("@/app/api/auth/reset-password/route");

let supabase: AccountsFixture;
beforeAll(async () => {
  supabase = await startAccountsFixture();
  env.supabaseUrl = supabase.url;
});
afterAll(() => supabase.close());

const EMAIL = "owner@example.com";
const PASSWORD = "the-password-of-the-owner";
let visitors = 0;
beforeEach(() => {
  supabase.reset();
  repository = createMemoryRepository();
  audit.appendAdminAuditEvent.mockReset().mockResolvedValue(undefined);
  const owner = supabase.newAccount({ email: EMAIL, password: PASSWORD, confirmedAt: "2026-10-01T08:00:00Z" });
  env.platformOwnerUserIds = [owner.id];
});

function person() {
  const browser = new FakeBrowser();
  const from = { "cf-connecting-ip": `198.51.100.${(visitors += 1)}` };
  const plain = (url: string, init: RequestInit) => new Request(url, init);
  let requests = 0;
  return {
    browser,
    signIn: () => browser.post(login, plain, "/api/auth/login", { email: EMAIL, password: PASSWORD, next: "/admin/security" }, from),
    state: async () => (await (await browser.open(GET, plain, "/api/admin/security", from)).json()).data as { aal: string; proofNeeded?: boolean },
    ask: async (body: Record<string, unknown>) => {
      const response = await browser.open(POST, (url, init) => new Request(url, { method: "POST", headers: {
        ...(init.headers as Record<string, string>), "content-type": "application/json", origin: env.appUrl,
        "x-admin-reason": "First authenticator", "idempotency-key": `first-authenticator-${visitors}-${(requests += 1)}`,
      }, body: JSON.stringify(body) }), "/api/admin/security", from);
      return { status: response.status, ...(await response.json() as { data?: { factorId?: string }; error?: string }) };
    },
    openLink: () => {
      const { tokenHash, type, redirectTo } = supabase.emails.at(-1)!;
      return browser.post(confirm, plain, "/api/auth/confirm", { token_hash: tokenHash, type, next: new URL(redirectTo).searchParams.get("next") ?? "" }, from);
    },
    resetPassword: () => browser.post(reset, (url, init) => new NextRequest(url, init as ConstructorParameters<typeof NextRequest>[1]), "/api/auth/reset-password", { password: "a-password-of-somebody" }, from),
  };
}

describe("an owner without an authenticator", () => {
  it("adds the first one after opening a link from an email, and keeps the password", async () => {
    const owner = person();
    expect((await owner.signIn()).pathname).toBe("/admin/security");
    expect((await owner.state()).proofNeeded).toBe(true);

    expect(await owner.ask({ action: "email_proof" })).toMatchObject({ status: 200, data: { sent: true } });
    expect(supabase.emails.map(({ to }) => to)).toEqual([EMAIL]);
    expect((await owner.openLink()).pathname).toBe("/admin/security");
    expect((await owner.state()).proofNeeded).toBeUndefined();

    const enrolled = await owner.ask({ action: "enroll" });
    expect(enrolled.status).toBe(200);
    expect(await owner.ask({ action: "verify", factorId: enrolled.data!.factorId, code: FAKE_AUTHENTICATOR_CODE })).toMatchObject({ status: 200 });
    expect((await owner.state()).aal).toBe("aal2");
    expect(supabase.opensWith(EMAIL, PASSWORD)).toBe(true);
    // This link was for the authenticator, not for a new password.
    expect((await owner.resetPassword()).searchParams.get("error")).toBe("expired");
  });

  it("is not whoever knows the password", async () => {
    const somebody = person();
    await somebody.signIn();
    expect(await somebody.ask({ action: "enroll" })).toMatchObject({ status: 403, error: "email_proof_required" });

    // Asking for the email does not help without the mailbox, and the owner
    // opening it elsewhere proves nothing about this browser.
    await somebody.ask({ action: "email_proof" });
    await person().openLink();
    expect(await somebody.ask({ action: "enroll" })).toMatchObject({ status: 403, error: "email_proof_required" });

    // Nor one that was already waiting for its first code.
    const authenticator = { id: "factor-1", code: FAKE_AUTHENTICATOR_CODE, status: "unverified" as const };
    supabase.accounts[0].authenticator = authenticator;
    expect(await somebody.ask({ action: "verify", factorId: authenticator.id, code: FAKE_AUTHENTICATOR_CODE })).toMatchObject({ status: 403, error: "email_proof_required" });
    expect(supabase.accounts[0].authenticator?.status).toBe("unverified");
  });

  it("is told when the email could not be sent, and when too many were asked for", async () => {
    const owner = person();
    await owner.signIn();
    supabase.refuse("/recover", 429, "over_email_send_rate_limit");
    expect(await owner.ask({ action: "email_proof" })).toMatchObject({ status: 502, error: "proof_email_not_sent" });
    for (let index = 0; index < 4; index += 1) expect((await owner.ask({ action: "email_proof" })).status).toBe(200);
    expect(await owner.ask({ action: "email_proof" })).toMatchObject({ status: 429, error: "too_many_emails" });
    expect(supabase.emails).toHaveLength(4);
  });
});
