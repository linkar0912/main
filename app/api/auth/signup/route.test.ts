import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signUp: vi.fn(),
  resetPasswordForEmail: vi.fn(),
  noteAuthEmailFailure: vi.fn(),
  setAll: undefined as undefined | ((cookies: { name: string; value: string; options: object }[]) => void),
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
  createSupabaseServerClient: async (options: { setAll?: typeof mocks.setAll }) => {
    mocks.setAll = options?.setAll;
    return { auth: { signUp: mocks.signUp, resetPasswordForEmail: mocks.resetPasswordForEmail } };
  },
}));
vi.mock("@/src/lib/auth/auth-email-failures", async (original) => ({
  ...(await original<typeof import("@/src/lib/auth/auth-email-failures")>()),
  noteAuthEmailFailure: mocks.noteAuthEmailFailure,
}));
vi.mock("@/src/lib/repository-provider", () => ({
  getRepository: () => ({
    findInvitationByTokenHash: mocks.findInvitationByTokenHash,
    getWorkspaceStatus: async () => "ACTIVE",
    findWorkspaceIdByMemberUserId: async () => null,
    findWorkspaceIdByMemberEmail: async () => null,
    startWorkspace: mocks.startWorkspace,
    acceptInvitation: mocks.acceptInvitation,
  }),
}));
vi.mock("@/src/lib/auth/seat-limit", () => ({ teamSeatLimit: async () => null }));
vi.mock("@/src/lib/id", () => ({ createId: (prefix: string) => `${prefix}_fixed` }));

const { POST } = await import("./route");
const { SIGNUP_PROOF_COOKIE, hasSignupProof } = await import("@/src/lib/auth/signup-proof");

/** Supabase's answer to a sign-up that made the account: its own metadata comes back, and the confirmation is just sent. */
const madeAccount = async ({ options }: { options: { data: Record<string, unknown> } }) => ({
  data: {
    user: {
      id: "user-signup", identities: [{ id: "identity_1" }], user_metadata: options.data,
      created_at: "2026-12-23T08:00:00.100Z", confirmation_sent_at: "2026-12-23T08:00:01.900Z",
    },
    session: null,
  },
  error: null,
});
const signupProof = (response: Response) => new RegExp(`${SIGNUP_PROOF_COOKIE}=([^;]+)`).exec(response.headers.get("set-cookie") ?? "")?.[1];
const provesSignup = (response: Response) => hasSignupProof(signupProof(response), "user-signup", "test-secret-at-least-32-characters");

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
  mocks.resetPasswordForEmail.mockReset().mockResolvedValue({ error: null });
  mocks.noteAuthEmailFailure.mockReset().mockResolvedValue(undefined);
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

  it("creates nothing when the field nobody sees was filled in, and says so", async () => {
    const response = await POST(signupRequest({ email: "a@example.com", password: "long-enough-password", website: "https://spam.example" }, "203.0.113.90"));
    expect(location(response)).toContain("/signup?error=filled&email=a%40example.com");
    expect(mocks.signUp).not.toHaveBeenCalled();
    expect(mocks.resetPasswordForEmail).not.toHaveBeenCalled();

    await POST(signupRequest({ email: "a@example.com", password: "long-enough-password", website: "" }, "203.0.113.90"));
    expect(mocks.signUp).toHaveBeenCalledOnce();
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
    expect(options.data).toEqual({ pending_invite: "raw-token", signup_id: expect.any(String) });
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

  it("rejects a password longer than Supabase can store, counting accented letters and emoji as what they take", async () => {
    for (const password of ["x".repeat(73), "पासवर्ड".repeat(4)]) {
      expect(location(await POST(signupRequest({ email: "a@example.com", password }, "203.0.113.30")))).toContain("/signup?error=long");
    }
    expect(mocks.signUp).not.toHaveBeenCalled();
  });

  describe("whose password is on the account", () => {
    it("remembers in this browser that its sign-up made the account", async () => {
      mocks.signUp.mockImplementation(madeAccount);
      const response = await POST(signupRequest({ email: "new@example.com", password: "long-enough-password" }, "203.0.113.31"));
      expect(location(response)).toContain("/signup?sent=1");
      expect(provesSignup(response)).toBe(true);
      expect(response.headers.get("set-cookie")).toMatch(/HttpOnly/i);
      expect(response.headers.get("set-cookie")).toMatch(/Path=\/api\/auth;/i);
    });

    it.each([
      ["the address was signed up before, whose first password Supabase keeps", { user_metadata: { signup_id: "the-first-one" } }],
      ["the owner had invited the address", { identities: [], user_metadata: {}, invited_at: "2026-12-20T08:00:00Z" }],
      ["the account is older and takes over the new sign-up's details, not its password", { created_at: "2026-11-01T08:00:00Z" }],
    ])("does not when %s", async (_why, stored) => {
      mocks.signUp.mockImplementation(async (input) => {
        const answer = await madeAccount(input);
        return { ...answer, data: { ...answer.data, user: { ...answer.data.user, ...stored } } };
      });
      const response = await POST(signupRequest({ email: "again@example.com", password: "long-enough-password" }, "203.0.113.32"));
      expect(location(response)).toContain("/signup?sent=1");
      expect(provesSignup(response)).toBe(false);
    });
  });

  describe("an address that already has an account", () => {
    const answers = [
      ["an error", { data: { user: null, session: null }, error: { code: "user_already_exists", status: 422 } }],
      ["a made-up user", { data: { user: { id: "made-up", identities: [] }, session: null }, error: null }],
    ] as const;

    it.each(answers)("is sent a link to choose a new password when Supabase answers with %s", async (_how, answer) => {
      mocks.signUp.mockResolvedValue(answer);
      const response = await POST(signupRequest({ email: "Taken@Example.com", password: "long-enough-password" }, "203.0.113.7"));
      expect(mocks.resetPasswordForEmail).toHaveBeenCalledWith("taken@example.com", { redirectTo: "http://localhost:3000/auth/confirm?type=recovery" });
      expect(mocks.startWorkspace).not.toHaveBeenCalled();
      expect(location(response)).toBe("http://localhost:3000/signup?sent=1&email=taken%40example.com&next=%2Fautomations");
    });

    it("sees exactly what a new one sees, cookies included", async () => {
      const outcome = async (email: string, answer: Parameters<typeof mocks.signUp.mockImplementation>[0]) => {
        mocks.signUp.mockImplementation(async (input) => {
          mocks.setAll?.([{ name: "sb-example-auth-token-code-verifier", value: "left-by-the-client", options: {} }]);
          return answer!(input);
        });
        const response = await POST(signupRequest({ email, password: "long-enough-password" }, "203.0.113.33"));
        const cookie = (response.headers.get("set-cookie") ?? "").replace(/Expires=[^;]+/i, "Expires");
        return { status: response.status, location: location(response).replace(encodeURIComponent(email), "address"), cookie: cookie.replace(/=[^;]+/, "=proof"), names: response.headers.getSetCookie().length };
      };
      const fresh = await outcome("fresh@example.com", async (input) => {
        const answer = await madeAccount(input);
        return { ...answer, data: { ...answer.data, user: { ...answer.data.user, id: "6f1c1d3e-6d0c-4f43-9b2e-3f9ad0a0b1c2" } } };
      });
      expect(fresh.names).toBe(1);
      for (const [, answer] of answers) expect(await outcome("known@example.com", async () => answer)).toEqual(fresh);
    });
  });

  describe("when the email cannot be sent", () => {
    const refusals = [
      ["Supabase's hourly limit is reached", new AuthApiError("email rate limit exceeded", 429, "over_email_send_rate_limit")],
      ["the mail server refuses it", new AuthRetryableFetchError("Error sending confirmation email", 500)],
      ["Supabase does not answer", new AuthRetryableFetchError("fetch failed", 0)],
    ] as const;

    it.each(refusals)("says so and has it noted when %s", async (_why, error) => {
      mocks.signUp.mockResolvedValue({ data: { user: null, session: null }, error });
      const response = await POST(signupRequest({ email: "unlucky@example.com", password: "long-enough-password" }, `203.0.113.4${error.status % 7}`));
      expect(location(response)).toContain("/signup?error=email-unavailable");
      expect(mocks.noteAuthEmailFailure).toHaveBeenCalledWith("confirmation", error);
    });

    it.each(refusals)("says the same for an address that has an account when %s", async (_why, error) => {
      mocks.signUp.mockResolvedValue({ data: { user: { id: "made-up", identities: [] }, session: null }, error: null });
      mocks.resetPasswordForEmail.mockResolvedValue({ error });
      const response = await POST(signupRequest({ email: "unlucky2@example.com", password: "long-enough-password" }, `203.0.113.5${error.status % 7}`));
      expect(location(response)).toContain("/signup?error=email-unavailable");
      expect(mocks.noteAuthEmailFailure).toHaveBeenCalledWith("password reset", error);
    });

    it("points to the email from less than a minute ago instead of calling a double click too many attempts", async () => {
      mocks.signUp.mockResolvedValue({
        data: { user: null, session: null },
        error: new AuthApiError("For security purposes, you can only request this after 41 seconds.", 429, "over_email_send_rate_limit"),
      });
      const response = await POST(signupRequest({ email: "twice@example.com", password: "long-enough-password" }, "203.0.113.60"));
      expect(location(response)).toContain("/signup?sent=1");
      expect(provesSignup(response)).toBe(false);
    });
  });

  it("asks to try again when the database cannot check the invitation, instead of showing an error page", async () => {
    mocks.findInvitationByTokenHash.mockRejectedValue(new Error("Timed out fetching a new connection from the connection pool."));
    const response = await POST(signupRequest({ email: "invited@example.com", password: "long-enough-password", invite: "raw-token" }, "203.0.113.61"));
    expect(location(response)).toBe("http://localhost:3000/signup?error=unknown&email=invited%40example.com&next=%2Fautomations&invite=raw-token");
    expect(mocks.signUp).not.toHaveBeenCalled();
  });

  it("lets a new account in when its workspace could not be made yet, and passes the session on", async () => {
    mocks.startWorkspace.mockRejectedValue(new Error("Timed out fetching a new connection from the connection pool."));
    mocks.signUp.mockImplementation(async () => {
      mocks.setAll?.([{ name: "sb-example-auth-token", value: "session", options: { path: "/" } }]);
      return { data: { user: { id: "user-signup", identities: [{ id: "identity_1" }] }, session: { id: "sess_1" } }, error: null };
    });
    const response = await POST(signupRequest({ email: "fresh@example.com", password: "long-enough-password" }, "203.0.113.62"));
    expect(location(response)).toBe("http://localhost:3000/automations");
    expect(response.headers.get("set-cookie")).toContain("sb-example-auth-token=session");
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
