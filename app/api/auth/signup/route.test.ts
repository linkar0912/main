import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signUp: vi.fn(),
  findInvitationByTokenHash: vi.fn(),
  startWorkspace: vi.fn(),
  acceptInvitation: vi.fn(),
  trustedProxyHops: 0,
}));

vi.mock("@/src/lib/env", () => ({
  getServerEnv: () => ({
    appUrl: "http://localhost:3000",
    redisUrl: undefined,
    authSessionSecret: "test-secret-at-least-32-characters",
    trustedProxyHops: mocks.trustedProxyHops,
  }),
}));
vi.mock("@/src/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({ auth: { signUp: mocks.signUp } }),
}));
vi.mock("@/src/lib/repository-provider", () => ({
  getRepository: () => ({
    findInvitationByTokenHash: mocks.findInvitationByTokenHash,
    findWorkspaceIdByMemberUserId: async () => null,
    findWorkspaceIdByMemberEmail: async () => null,
    startWorkspace: mocks.startWorkspace,
    acceptInvitation: mocks.acceptInvitation,
  }),
}));
vi.mock("@/src/lib/auth/seat-limit", () => ({ teamSeatLimit: async () => null }));
vi.mock("@/src/lib/id", () => ({ createId: (prefix: string) => `${prefix}_fixed` }));

const { POST } = await import("./route");

function signupRequest(fields: Record<string, string>, ip = "203.0.113.1"): Request {
  const form = new URLSearchParams(fields);
  return new Request("http://localhost/api/auth/signup", {
    method: "POST",
    headers: { "cf-connecting-ip": ip, "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
}

function location(response: Response): string {
  return response.headers.get("location") ?? "";
}

beforeEach(() => {
  mocks.signUp.mockReset().mockResolvedValue({ data: { user: { id: "user-signup", identities: [{ id: "identity_1" }] }, session: { id: "sess_1" } }, error: null });
  mocks.findInvitationByTokenHash.mockReset().mockResolvedValue(null);
  mocks.startWorkspace.mockReset().mockResolvedValue({ workspaceId: "workspace_fixed", created: true });
  mocks.acceptInvitation.mockReset().mockResolvedValue({ workspaceId: "ws_invited" });
});

describe("POST /api/auth/signup", () => {
  it("rejects a malformed email", async () => {
    const response = await POST(signupRequest({ email: "not-an-email", password: "long-enough-password" }, "203.0.113.1"));
    expect(location(response)).toContain("/signup?error=email");
    expect(mocks.signUp).not.toHaveBeenCalled();
  });

  it("rejects a password under 12 characters", async () => {
    const response = await POST(signupRequest({ email: "a@example.com", password: "short" }, "203.0.113.2"));
    expect(location(response)).toContain("/signup?error=password");
    expect(mocks.signUp).not.toHaveBeenCalled();
  });

  it("rejects an invite token that doesn't match the signing-up email", async () => {
    mocks.findInvitationByTokenHash.mockResolvedValue({
      id: "inv_1", workspaceId: "ws_1", email: "invited@example.com", role: "MEMBER",
      tokenHash: "hash", invitedByUserId: "u_1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: new Date().toISOString(),
    });
    const response = await POST(signupRequest({
      email: "someone-else@example.com", password: "long-enough-password", invite: "raw-token",
    }, "203.0.113.3"));
    expect(location(response)).toContain("/signup?error=invite");
    expect(mocks.signUp).not.toHaveBeenCalled();
  });

  it("accepts the invitation and joins its workspace on a valid invite", async () => {
    mocks.findInvitationByTokenHash.mockResolvedValue({
      id: "inv_1", workspaceId: "ws_invited", email: "invited@example.com", role: "MEMBER",
      tokenHash: "hash", invitedByUserId: "u_1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: new Date().toISOString(),
    });
    const response = await POST(signupRequest({
      email: "invited@example.com", password: "long-enough-password", invite: "raw-token", next: "/automations",
    }, "203.0.113.4"));
    expect(mocks.acceptInvitation).toHaveBeenCalledWith("inv_1", expect.any(String), "user-signup", null);
    expect(mocks.startWorkspace).not.toHaveBeenCalled();
    expect(location(response)).toBe("http://localhost:3000/automations");
  });

  it("provisions a fresh workspace when there is no invite", async () => {
    const response = await POST(signupRequest({ email: "fresh@example.com", password: "long-enough-password" }, "203.0.113.5"));
    expect(mocks.startWorkspace).toHaveBeenCalledWith({ workspaceId: "workspace_fixed", email: "fresh@example.com", userId: "user-signup", unless: "member" });
    expect(mocks.acceptInvitation).not.toHaveBeenCalled();
    expect(response.status).toBe(303);
  });

  it("sends to /signup?sent=1 when Supabase requires email confirmation", async () => {
    mocks.signUp.mockResolvedValue({ data: { user: { id: "user-signup", identities: [{ id: "identity_1" }] }, session: null }, error: null });
    const response = await POST(signupRequest({ email: "fresh@example.com", password: "long-enough-password" }, "203.0.113.6"));
    expect(location(response)).toContain("/signup?sent=1");
  });

  it("defers workspace provisioning and invite acceptance until the email is verified", async () => {
    mocks.findInvitationByTokenHash.mockResolvedValue({
      id: "inv_1", workspaceId: "ws_invited", email: "invited@example.com", role: "MEMBER",
      tokenHash: "hash", invitedByUserId: "u_1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: new Date().toISOString(),
    });
    mocks.signUp.mockResolvedValue({ data: { user: { id: "user-signup", identities: [{ id: "identity_1" }] }, session: null }, error: null });

    const response = await POST(signupRequest({
      email: "invited@example.com", password: "long-enough-password", invite: "raw-token", next: "/automations",
    }, "203.0.113.10"));

    expect(mocks.acceptInvitation).not.toHaveBeenCalled();
    expect(mocks.startWorkspace).not.toHaveBeenCalled();
    const options = mocks.signUp.mock.calls[0]?.[0]?.options;
    const confirmUrl = new URL(options.emailRedirectTo);
    expect(confirmUrl.pathname).toBe("/auth/confirm");
    expect(confirmUrl.searchParams.get("invite")).toBe("raw-token");
    expect(options.data).toEqual({ pending_invite: "raw-token" });
    expect(location(response)).toBe(
      "http://localhost:3000/signup?sent=1&email=invited%40example.com&next=%2Fautomations&invite=raw-token",
    );
  });

  it("carries a remembered plan onto the confirmation link, but never for an invitation", async () => {
    mocks.signUp.mockResolvedValue({ data: { user: { id: "user-signup", identities: [{ id: "identity_1" }] }, session: null }, error: null });
    const intentCookie = `linkar_plan_intent=agency.annual.${Math.floor(Date.now() / 1000)}`;
    const withCookie = (request: Request) => {
      request.headers.set("cookie", intentCookie);
      return request;
    };

    await POST(withCookie(signupRequest({ email: "buyer@example.com", password: "long-enough-password" }, "203.0.113.21")));
    const confirmUrl = new URL(mocks.signUp.mock.calls[0]?.[0]?.options.emailRedirectTo);
    expect(confirmUrl.searchParams.get("plan")).toBe("agency");
    expect(confirmUrl.searchParams.get("interval")).toBe("annual");

    mocks.findInvitationByTokenHash.mockResolvedValue({
      id: "inv_1", workspaceId: "ws_invited", email: "invited@example.com", role: "MEMBER",
      tokenHash: "hash", invitedByUserId: "u_1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: new Date().toISOString(),
    });
    await POST(withCookie(signupRequest({ email: "invited@example.com", password: "long-enough-password", invite: "raw-token" }, "203.0.113.22")));
    const invitedUrl = new URL(mocks.signUp.mock.calls[1]?.[0]?.options.emailRedirectTo);
    expect(invitedUrl.searchParams.has("plan")).toBe(false);
  });

  it("keeps the invite on an invite-mismatch error so the person can retry", async () => {
    mocks.findInvitationByTokenHash.mockResolvedValue(null);
    const response = await POST(signupRequest({
      email: "someone@example.com", password: "long-enough-password", invite: "raw-token",
    }, "203.0.113.11"));
    expect(location(response)).toContain("invite=raw-token");
    expect(location(response)).toContain("/signup?error=invite");
  });

  it("rejects a cross-site signup post", async () => {
    const request = new Request("http://localhost/api/auth/signup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site", origin: "https://evil.example" },
      body: new URLSearchParams({ email: "a@example.com", password: "long-enough-password" }).toString(),
    });
    const response = await POST(request);
    expect(response.status).toBe(403);
    expect(mocks.signUp).not.toHaveBeenCalled();
  });

  it("redirects to login with error=exists when Supabase reports the email already exists", async () => {
    mocks.signUp.mockResolvedValue({ data: { user: null, session: null }, error: { code: "email_exists" } });
    const response = await POST(signupRequest({ email: "taken@example.com", password: "long-enough-password" }, "203.0.113.7"));
    expect(location(response)).toContain("/login?error=exists");
  });

  it("redirects to login with error=exists when Supabase's anti-enumeration signal fires (empty identities)", async () => {
    mocks.signUp.mockResolvedValue({ data: { user: { identities: [] }, session: null }, error: null });
    const response = await POST(signupRequest({ email: "taken@example.com", password: "long-enough-password" }, "203.0.113.8"));
    expect(location(response)).toContain("/login?error=exists");
    expect(mocks.startWorkspace).not.toHaveBeenCalled();
  });

  it("locks out further attempts from the same identity after too many signups", async () => {
    const email = "repeat@example.com";
    const ip = "198.51.100.9";
    for (let i = 0; i < 5; i++) {
      await POST(signupRequest({ email, password: "long-enough-password" }, ip));
    }
    const response = await POST(signupRequest({ email, password: "long-enough-password" }, ip));
    expect(location(response)).toContain("/signup?error=locked");
  });

  it("caps signups per network across different emails", async () => {
    // Behind a trusted proxy the client address is known, so one network
    // cannot create accounts for an unbounded list of addresses.
    mocks.trustedProxyHops = 1;
    try {
      const ip = "198.51.100.77";
      for (let i = 0; i < 20; i++) {
        const response = await POST(signupRequest({ email: `spray-${i}@example.com`, password: "long-enough-password" }, ip));
        expect(location(response)).not.toContain("error=locked");
      }
      mocks.signUp.mockClear();
      const response = await POST(signupRequest({ email: "spray-final@example.com", password: "long-enough-password" }, ip));
      expect(location(response)).toContain("/signup?error=locked");
      expect(mocks.signUp).not.toHaveBeenCalled();
    } finally {
      mocks.trustedProxyHops = 0;
    }
  });
});
