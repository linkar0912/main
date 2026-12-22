import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import { createRecoveryProof, RECOVERY_PROOF_COOKIE } from "@/src/lib/auth/recovery-proof";

const SECRET = "test-secret-at-least-32-characters";
const mocks = vi.hoisted(() => ({ getClaims: vi.fn(), getUser: vi.fn(), challengeAndVerify: vi.fn(), updateUser: vi.fn(), signOut: vi.fn() }));
let repository = createMemoryRepository();

vi.mock("@/src/lib/env", () => ({
  getServerEnv: () => ({ appUrl: "http://localhost:3000", adminUrl: "http://localhost:3000", publicSiteUrl: "http://localhost:3000", authSessionSecret: SECRET }),
}));
vi.mock("@/src/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      getClaims: mocks.getClaims, getUser: mocks.getUser, updateUser: mocks.updateUser, signOut: mocks.signOut,
      mfa: { challengeAndVerify: mocks.challengeAndVerify },
    },
  }),
}));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));

const { POST } = await import("./route");

function resetRequest(proof?: string, password = "a-brand-new-passphrase", fields: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost:3000/api/auth/reset-password", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(proof ? { cookie: `${RECOVERY_PROOF_COOKIE}=${proof}` } : {}),
    },
    body: new URLSearchParams({ password, ...fields }).toString(),
  });
}

// The tries allowed per link are counted per person, so each test is another one.
let person = 0;
let userId = "";

describe("POST /api/auth/reset-password", () => {
  beforeEach(() => {
    userId = `user_${(person += 1)}`;
    repository = createMemoryRepository();
    mocks.getClaims.mockReset().mockResolvedValue({ data: { claims: { sub: userId, email: "a@example.com", aal: "aal1" } }, error: null });
    mocks.getUser.mockReset().mockResolvedValue({ data: { user: { id: userId, factors: [] } }, error: null });
    mocks.challengeAndVerify.mockReset().mockResolvedValue({ error: null });
    mocks.updateUser.mockReset().mockResolvedValue({ error: null });
    mocks.signOut.mockReset().mockResolvedValue({ error: null });
  });

  it("refuses an ordinary signed-in session with no recovery proof", async () => {
    const response = await POST(resetRequest());
    expect(response.headers.get("location")).toBe("http://localhost:3000/reset-password?error=expired");
    expect(mocks.updateUser).not.toHaveBeenCalled();
  });

  it("refuses a recovery proof issued to a different user", async () => {
    const response = await POST(resetRequest(createRecoveryProof("somebody-else", SECRET)));
    expect(response.headers.get("location")).toContain("error=expired");
    expect(mocks.updateUser).not.toHaveBeenCalled();
  });

  it("changes the password, revokes every session and clears the proof", async () => {
    await repository.ensureWorkspace("workspace_1", "a@example.com", userId);
    const response = await POST(resetRequest(createRecoveryProof(userId, SECRET)));

    expect(response.headers.get("location")).toBe("http://localhost:3000/login?reset=1");
    expect(mocks.updateUser).toHaveBeenCalledWith({ password: "a-brand-new-passphrase" });
    expect(mocks.signOut).toHaveBeenCalledWith({ scope: "global" });
    expect((await repository.getPlatformUserControlState(userId)).sessionInvalidBefore).not.toBeNull();
    expect(response.headers.get("set-cookie")).toMatch(new RegExp(`${RECOVERY_PROOF_COOKIE}=;.*Max-Age=0`, "i"));
  });

  it.each([
    ["same_password", "same"],
    ["weak_password", "weak"],
  ])("maps Supabase's %s to a specific message instead of 'link invalid'", async (code, error) => {
    mocks.updateUser.mockResolvedValue({ error: { code, message: code } });
    const response = await POST(resetRequest(createRecoveryProof(userId, SECRET)));
    expect(response.headers.get("location")).toBe(`http://localhost:3000/reset-password?error=${error}`);
    expect(mocks.signOut).not.toHaveBeenCalled();
  });

  it("says that nothing changed when Supabase does not answer, instead of calling the link invalid", async () => {
    const down = new AuthRetryableFetchError("fetch failed", 0);
    mocks.getClaims.mockResolvedValueOnce({ data: null, error: down });
    expect((await POST(resetRequest(createRecoveryProof(userId, SECRET)))).headers.get("location")).toContain("error=unavailable");
    mocks.updateUser.mockResolvedValue({ error: down });
    expect((await POST(resetRequest(createRecoveryProof(userId, SECRET)))).headers.get("location")).toContain("error=unavailable");
  });

  it("does not touch the password while the database cannot sign the other devices out", async () => {
    vi.spyOn(repository, "getPlatformUserControlState").mockRejectedValue(new Error("Timed out fetching a new connection from the connection pool."));
    const response = await POST(resetRequest(createRecoveryProof(userId, SECRET)));
    expect(response.headers.get("location")).toBe("http://localhost:3000/reset-password?error=unavailable");
    expect(mocks.updateUser).not.toHaveBeenCalled();
  });

  it("still says the password was reset when the database fails right after it changed", async () => {
    vi.spyOn(repository, "revokeUserSessions").mockRejectedValue(new Error("Timed out fetching a new connection from the connection pool."));
    mocks.signOut.mockResolvedValueOnce({ error: new AuthRetryableFetchError("fetch failed", 0) });
    const response = await POST(resetRequest(createRecoveryProof(userId, SECRET)));
    expect(response.headers.get("location")).toBe("http://localhost:3000/login?reset=1");
    // This device is signed out, also when Supabase refused to do it everywhere.
    expect(mocks.signOut.mock.calls).toEqual([[{ scope: "global" }], [{ scope: "local" }]]);
  });

  describe("for an account with an authenticator", () => {
    beforeEach(() => {
      mocks.getUser.mockResolvedValue({ data: { user: { id: userId, factors: [{ id: "factor_1", status: "verified", factor_type: "totp" }] } }, error: null });
    });

    it("asks for its code before it changes the password", async () => {
      const response = await POST(resetRequest(createRecoveryProof(userId, SECRET)));
      expect(response.headers.get("location")).toBe("http://localhost:3000/reset-password?error=code");
      expect(mocks.challengeAndVerify).not.toHaveBeenCalled();
      expect(mocks.updateUser).not.toHaveBeenCalled();
    });

    it("changes the password with the right code, and only with it", async () => {
      mocks.challengeAndVerify.mockResolvedValueOnce({ error: new AuthApiError("Invalid TOTP code entered", 422, "mfa_verification_failed") });
      const wrong = await POST(resetRequest(createRecoveryProof(userId, SECRET), undefined, { code: "000000" }));
      expect(wrong.headers.get("location")).toContain("error=code");
      expect(mocks.updateUser).not.toHaveBeenCalled();

      const right = await POST(resetRequest(createRecoveryProof(userId, SECRET), undefined, { code: "123 456" }));
      expect(mocks.challengeAndVerify).toHaveBeenLastCalledWith({ factorId: "factor_1", code: "123456" });
      expect(right.headers.get("location")).toBe("http://localhost:3000/login?reset=1");
    });

    it("stops after ten tries, so that a code cannot be found by trying", async () => {
      mocks.challengeAndVerify.mockResolvedValue({ error: new AuthApiError("Invalid TOTP code entered", 422, "mfa_verification_failed") });
      for (let attempt = 0; attempt < 10; attempt += 1) await POST(resetRequest(createRecoveryProof(userId, SECRET), undefined, { code: "000000" }));
      const response = await POST(resetRequest(createRecoveryProof(userId, SECRET), undefined, { code: "123456" }));
      expect(response.headers.get("location")).toContain("error=locked");
      expect(mocks.challengeAndVerify).toHaveBeenCalledTimes(10);
    });
  });

  it("lets somebody who just confirmed a new account go on, signed in, to where they were going", async () => {
    const proof = createRecoveryProof(userId, SECRET, new Date(), { setup: true });
    const response = await POST(resetRequest(proof, undefined, { next: "/workspaces?invite=raw" }));
    expect(response.headers.get("location")).toBe("http://localhost:3000/workspaces?invite=raw");
    expect(mocks.updateUser).toHaveBeenCalledWith({ password: "a-brand-new-passphrase" });
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toMatch(new RegExp(`${RECOVERY_PROOF_COOKIE}=;.*Max-Age=0`, "i"));
    // An error keeps the way on.
    expect((await POST(resetRequest(proof, "short", { next: "/automations" }))).headers.get("location")).toBe("http://localhost:3000/reset-password?error=password&next=%2Fautomations");
  });
});
