import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import { readRecoveryProof, RECOVERY_PROOF_COOKIE } from "@/src/lib/auth/recovery-proof";
import { createSignupProof, SIGNUP_PROOF_COOKIE } from "@/src/lib/auth/signup-proof";
import { hashToken } from "@/src/lib/auth/tokens";

const SECRET = "test-secret-at-least-32-characters";
const mocks = vi.hoisted(() => ({ verifyOtp: vi.fn(), updateUser: vi.fn(), signInWithPassword: vi.fn(), signOut: vi.fn(), updateUserById: vi.fn() }));
let repository = createMemoryRepository();

vi.mock("@/src/lib/env", () => ({
  getServerEnv: () => ({ appUrl: "http://localhost:3000", adminUrl: "http://localhost:3000", publicSiteUrl: "http://localhost:3000", authSessionSecret: SECRET }),
}));
vi.mock("@/src/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { verifyOtp: mocks.verifyOtp, updateUser: mocks.updateUser, signInWithPassword: mocks.signInWithPassword, signOut: mocks.signOut },
  }),
}));
vi.mock("@/src/lib/supabase/admin", () => ({
  createSupabaseAdminClient: () => ({ auth: { admin: { updateUserById: mocks.updateUserById } } }),
}));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));

const { POST } = await import("./route");

function confirmRequest(fields: Record<string, string>, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost:3000/api/auth/confirm", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

/** The cookie of the browser whose sign-up made the account. */
const signedUpHere = (userId = "user_1") => ({ cookie: `${SIGNUP_PROOF_COOKIE}=${createSignupProof(userId, SECRET)}` });
const recoveryProof = (response: Response) =>
  readRecoveryProof(new RegExp(`${RECOVERY_PROOF_COOKIE}=([^;]+)`).exec(response.headers.get("set-cookie") ?? "")?.[1], SECRET);

describe("POST /api/auth/confirm", () => {
  beforeEach(() => {
    repository = createMemoryRepository();
    mocks.updateUser.mockReset().mockResolvedValue({ error: null });
    mocks.signInWithPassword.mockReset().mockResolvedValue({ error: null });
    mocks.signOut.mockReset().mockResolvedValue({ error: null });
    mocks.updateUserById.mockReset().mockResolvedValue({ error: null });
    mocks.verifyOtp.mockReset().mockResolvedValue({
      data: { user: { id: "user_1", email: "new@example.com", user_metadata: {} } },
      error: null,
    });
  });

  it("issues a user-bound recovery proof for a verified recovery link", async () => {
    const response = await POST(confirmRequest({ token_hash: "hash", type: "recovery" }));

    expect(response.headers.get("location")).toBe("http://localhost:3000/reset-password");
    expect(response.headers.get("set-cookie")).toMatch(/HttpOnly/i);
    expect(recoveryProof(response)).toEqual({ userId: "user_1", setup: false });
  });

  it("provisions the workspace only once the signup email is verified", async () => {
    expect(await repository.findWorkspaceIdByMemberEmail("new@example.com")).toBeNull();

    const response = await POST(confirmRequest({ token_hash: "hash", type: "signup", next: "/automations" }, signedUpHere()));

    expect(response.headers.get("location")).toBe("http://localhost:3000/automations");
    expect(await repository.findWorkspaceIdByMemberEmail("new@example.com")).not.toBeNull();
  });

  describe("the password of a new account", () => {
    it("stays the one typed at sign-up in the browser that signed up", async () => {
      const response = await POST(confirmRequest({ token_hash: "hash", type: "signup", next: "/automations" }, signedUpHere()));
      expect(mocks.updateUser).not.toHaveBeenCalled();
      expect(response.headers.get("location")).toBe("http://localhost:3000/automations");
      // Used once: a later link asks again.
      expect(response.headers.get("set-cookie")).toMatch(new RegExp(`${SIGNUP_PROOF_COOKIE}=;.*Max-Age=0`, "i"));
    });

    it.each([
      ["another browser", {}],
      ["a browser that signed up for something else", signedUpHere("somebody-else")],
    ])("is chosen after confirming in %s, and no older one works meanwhile", async (_where, headers) => {
      const response = await POST(confirmRequest({ token_hash: "hash", type: "signup", next: "/automations?tab=live" }, headers));

      const { password } = mocks.updateUser.mock.calls[0][0] as { password: string };
      expect(Buffer.byteLength(password)).toBeLessThanOrEqual(72);
      expect(password).toMatch(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^\w]).{40,}$/);
      expect(response.headers.get("location")).toBe("http://localhost:3000/reset-password?next=%2Fautomations%3Ftab%3Dlive");
      expect(recoveryProof(response)).toEqual({ userId: "user_1", setup: true });
      // The workspace does not wait for it.
      expect(await repository.findWorkspaceIdByMemberEmail("new@example.com")).not.toBeNull();
    });

    it("is chosen by someone the owner invited, who never typed one", async () => {
      const response = await POST(confirmRequest({ token_hash: "hash", type: "invite" }));
      expect(mocks.updateUser).toHaveBeenCalledTimes(1);
      expect(response.headers.get("location")).toBe("http://localhost:3000/reset-password?next=%2Fdashboard");
    });

    it("is left alone when somebody who confirmed long ago opens a sign-in link or changes their address", async () => {
      const user = { id: "user_1", email: "new@example.com", user_metadata: {}, email_confirmed_at: "2026-10-01T08:00:00Z", last_sign_in_at: "2026-12-23T08:00:00Z" };
      mocks.verifyOtp.mockResolvedValue({ data: { user }, error: null });
      for (const type of ["magiclink", "email", "email_change"]) {
        const response = await POST(confirmRequest({ token_hash: "hash", type, next: "/automations" }));
        expect(response.headers.get("location"), type).toBe("http://localhost:3000/automations");
      }
      expect(mocks.updateUser).not.toHaveBeenCalled();

      // The same kind of link also confirms an address for the first time.
      mocks.verifyOtp.mockResolvedValue({ data: { user: { ...user, email_confirmed_at: "2026-12-23T07:59:59.900Z" } }, error: null });
      await POST(confirmRequest({ token_hash: "hash", type: "email" }));
      expect(mocks.updateUser).toHaveBeenCalledTimes(1);
    });

    it("is replaced with the secret key when Supabase limits this server, and the person stays signed in", async () => {
      mocks.updateUser.mockResolvedValue({ error: new AuthApiError("Request rate limit reached", 429, "over_request_rate_limit") });
      const response = await POST(confirmRequest({ token_hash: "hash", type: "signup" }));
      const { password } = mocks.updateUserById.mock.calls[0][1] as { password: string };
      expect(mocks.updateUserById).toHaveBeenCalledWith("user_1", { password });
      expect(mocks.signInWithPassword).toHaveBeenCalledWith({ email: "new@example.com", password });
      expect(response.headers.get("location")).toContain("/reset-password?next=");
    });

    it("sends the person to Forgot password, signed out and with nothing opened, when it could not be replaced", async () => {
      mocks.updateUser.mockResolvedValue({ error: new AuthRetryableFetchError("fetch failed", 0) });
      mocks.updateUserById.mockResolvedValue({ error: new AuthRetryableFetchError("fetch failed", 0) });
      const response = await POST(confirmRequest({ token_hash: "hash", type: "signup", next: "/automations" }));
      expect(response.headers.get("location")).toBe("http://localhost:3000/login?notice=confirmed&next=%2Fautomations");
      expect(mocks.signOut).toHaveBeenCalledWith({ scope: "local" });
      expect(await repository.findWorkspaceIdByMemberEmail("new@example.com")).toBeNull();
    });
  });

  it.each([
    ["limits this server", new AuthApiError("Request rate limit reached", 429, "over_request_rate_limit")],
    ["does not answer", new AuthRetryableFetchError("fetch failed", 0)],
  ])("offers the same link again when Supabase %s, because nothing is wrong with it", async (_why, error) => {
    mocks.verifyOtp.mockResolvedValue({ data: { user: null }, error });
    const response = await POST(confirmRequest({ token_hash: "hash", type: "signup", next: "/automations", invite: "raw", plan: "growth", interval: "annual" }));
    expect(response.headers.get("location")).toBe(
      "http://localhost:3000/auth/confirm?token_hash=hash&type=signup&next=%2Fautomations&invite=raw&plan=growth&interval=annual&error=unavailable",
    );
  });

  it("tells a blocked account so, instead of calling its link invalid", async () => {
    mocks.verifyOtp.mockResolvedValue({ data: { user: null }, error: new AuthApiError("User is banned", 403, "user_banned") });
    const response = await POST(confirmRequest({ token_hash: "hash", type: "recovery" }));
    expect(response.headers.get("location")).toContain("/login?error=oauth-blocked");
  });

  describe("the invitation of a new account", () => {
    let tokenHash: string;
    beforeEach(async () => {
      await repository.ensureWorkspace("workspace_team", "owner@example.com", "owner_1");
      ({ tokenHash } = await repository.createInvitation({
        workspaceId: "workspace_team",
        email: "new@example.com",
        role: "MEMBER",
        tokenHash: hashToken("raw-invite"),
        invitedByUserId: "owner_1",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }));
      mocks.verifyOtp.mockResolvedValue({
        data: { user: { id: "user_1", email: "new@example.com", user_metadata: { pending_invite: "raw-invite" } } },
        error: null,
      });
    });

    it.each([["also on the link", { invite: "raw-invite" }], ["lost from the link", {}]])("is accepted in the browser that signed up with it, %s", async (_how, link) => {
      const response = await POST(confirmRequest({ token_hash: "hash", type: "signup", next: "/automations", ...link }, signedUpHere()));

      expect(response.headers.get("location")).toBe("http://localhost:3000/automations");
      expect(await repository.findWorkspaceIdByMemberEmail("new@example.com")).toBe("workspace_team");
      expect((await repository.findInvitationByTokenHash(tokenHash))?.acceptedAt).toBeTruthy();
    });

    it.each([
      ["confirming in another browser", { invite: "raw-invite" }, {}],
      ["the link lost it and it is another browser", {}, {}],
      ["the link names another invitation than the sign-up", { invite: "another-invite" }, signedUpHere()],
    ])("is asked about first, after the password, when %s", async (_why, link, headers) => {
      const response = await POST(confirmRequest({ token_hash: "hash", type: "signup", next: "/automations", ...link }, headers));

      const destination = new URL(response.headers.get("location") ?? "");
      const asked = destination.pathname === "/reset-password" ? new URL(destination.searchParams.get("next") ?? "", destination) : destination;
      expect(asked.pathname).toBe("/workspaces");
      expect(asked.searchParams.get("invite")).toBe(("invite" in link && link.invite) || "raw-invite");
      expect(await repository.findWorkspaceIdByMemberEmail("new@example.com")).toBeNull();
      expect((await repository.findInvitationByTokenHash(tokenHash))?.acceptedAt).toBeUndefined();
    });
  });

  it("sends a failed signup confirmation back to login with next and invite", async () => {
    mocks.verifyOtp.mockResolvedValue({ data: { user: null }, error: { message: "expired" } });
    const response = await POST(confirmRequest({ token_hash: "hash", type: "signup", next: "/automations", invite: "raw" }));
    expect(response.headers.get("location")).toBe("http://localhost:3000/login?verify=invalid&next=%2Fautomations&invite=raw");
  });

  it("never verifies a token from a cross-site post", async () => {
    const response = await POST(confirmRequest({ token_hash: "hash", type: "signup" }, { "sec-fetch-site": "cross-site" }));
    expect(response.status).toBe(403);
    expect(mocks.verifyOtp).not.toHaveBeenCalled();
  });

  it("rejects an unknown token type without calling Supabase", async () => {
    const response = await POST(confirmRequest({ token_hash: "hash", type: "bogus" }));
    expect(response.headers.get("location")).toContain("/login?verify=invalid");
    expect(mocks.verifyOtp).not.toHaveBeenCalled();
  });

  it("remembers the plan picked on /pricing when the signup link is opened in another browser", async () => {
    const response = await POST(confirmRequest({ token_hash: "hash", type: "signup", next: "/automations", plan: "growth", interval: "annual" }));
    expect(response.headers.get("location")).toBe("http://localhost:3000/reset-password?next=%2Fautomations");
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/linkar_plan_intent=growth\.annual\.\d+/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(cookie).toMatch(/Max-Age=86400/i);
  });

  it("ignores an invalid plan and any plan on a non-signup link", async () => {
    const invalid = await POST(confirmRequest({ token_hash: "hash", type: "signup", plan: "free", interval: "monthly" }));
    expect(invalid.headers.get("set-cookie") ?? "").not.toContain("linkar_plan_intent");
    const emailChange = await POST(confirmRequest({ token_hash: "hash", type: "email_change", plan: "growth" }));
    expect(emailChange.headers.get("set-cookie") ?? "").not.toContain("linkar_plan_intent");
  });

  it("drops a remembered plan when the signup joins a workspace by invitation", async () => {
    mocks.verifyOtp.mockResolvedValue({
      data: { user: { id: "user_1", email: "new@example.com", user_metadata: { pending_invite: "raw-invite" } } },
      error: null,
    });
    const response = await POST(confirmRequest(
      { token_hash: "hash", type: "signup", plan: "growth", interval: "annual" },
      { cookie: `linkar_plan_intent=growth.annual.${Math.floor(Date.now() / 1000)}` },
    ));
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("linkar_plan_intent=;");
    expect(cookie).toMatch(/Max-Age=0/i);
  });
});
