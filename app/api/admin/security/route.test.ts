import { beforeEach, describe, expect, it, vi } from "vitest";

const OWNER = {
  userId: "11111111-1111-4111-8111-111111111111",
  email: "owner@linkar.in",
  sessionId: "session-1",
  aal: "aal1" as const,
};

const writeContext = {
  owner: OWNER,
  action: "security.factor.enroll",
  targetType: "owner",
  targetId: OWNER.userId,
  reason: "Enroll owner MFA",
  idempotencyKey: "security-enrollment-0001",
  requestId: "admin_req_security_1",
  origin: "https://app.linkar.in",
  ipHash: "ip-hash",
  userAgent: "test-agent",
};

const mocks = vi.hoisted(() => ({
  getPlatformOwnerIdentity: vi.fn(),
  openedEmailLinkLately: vi.fn(),
  requireAdminIdentityWrite: vi.fn(),
  requireAdminWrite: vi.fn(),
  listFactors: vi.fn(),
  getAuthenticatorAssuranceLevel: vi.fn(),
  enroll: vi.fn(),
  challengeAndVerify: vi.fn(),
  unenroll: vi.fn(),
  createAdminChallenge: vi.fn(),
  consumeAdminChallenge: vi.fn(),
  appendAdminAuditEvent: vi.fn(),
  transaction: vi.fn(),
  sql: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/prisma", () => ({ prisma: { $transaction: mocks.transaction } }));
vi.mock("@/src/lib/admin/authorization", () => ({
  getPlatformOwnerIdentity: mocks.getPlatformOwnerIdentity,
  openedEmailLinkLately: mocks.openedEmailLinkLately,
}));
vi.mock("@/src/lib/admin/request-guard", () => ({
  requireAdminIdentityWrite: mocks.requireAdminIdentityWrite,
  requireAdminWrite: mocks.requireAdminWrite,
}));
vi.mock("@/src/lib/admin/challenges", () => ({
  createAdminChallenge: mocks.createAdminChallenge,
  consumeAdminChallenge: mocks.consumeAdminChallenge,
}));
vi.mock("@/src/lib/admin/audit", () => ({
  appendAdminAuditEvent: mocks.appendAdminAuditEvent,
}));
vi.mock("@/src/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      mfa: {
        listFactors: mocks.listFactors,
        getAuthenticatorAssuranceLevel: mocks.getAuthenticatorAssuranceLevel,
        enroll: mocks.enroll,
        challengeAndVerify: mocks.challengeAndVerify,
        unenroll: mocks.unenroll,
      },
    },
  }),
}));

const { GET, POST } = await import("./route");
const { runWithAdminKeyPrincipal } = await import("@/src/lib/admin/mcp/principal");

function request(body: unknown): Request {
  return new Request("https://app.linkar.in/api/admin/security", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const verifiedFactor = {
  id: "factor-verified",
  friendly_name: "Primary",
  factor_type: "totp",
  status: "verified",
  created_at: "2026-08-31T08:00:00.000Z",
  updated_at: "2026-08-31T08:02:00.000Z",
};

describe("/api/admin/security", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.getPlatformOwnerIdentity.mockResolvedValue(OWNER);
    mocks.openedEmailLinkLately.mockResolvedValue(true);
    mocks.requireAdminIdentityWrite.mockResolvedValue(writeContext);
    mocks.requireAdminWrite.mockResolvedValue({ ...writeContext, owner: { ...OWNER, aal: "aal2" } });
    mocks.listFactors.mockResolvedValue({
      data: { all: [verifiedFactor], totp: [verifiedFactor], phone: [], webauthn: [] },
      error: null,
    });
    mocks.getAuthenticatorAssuranceLevel.mockResolvedValue({
      data: { currentLevel: "aal1", nextLevel: "aal2", currentAuthenticationMethods: ["password"] },
      error: null,
    });
    mocks.appendAdminAuditEvent.mockResolvedValue(undefined);
  });

  it("returns safe AAL and factor fields to an allowlisted AAL1 owner", async () => {
    const response = await GET(new Request("https://app.linkar.in/api/admin/security"));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      data: {
        aal: "aal1",
        nextAal: "aal2",
        factors: [{ id: "factor-verified", friendlyName: "Primary", factorType: "totp", status: "verified" }],
      },
    });
  });

  it("returns a non-disclosing authorization error", async () => {
    mocks.getPlatformOwnerIdentity.mockRejectedValue({ status: 403, code: "forbidden" });

    const response = await GET(new Request("https://app.linkar.in/api/admin/security"));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });

  it("enrolls TOTP for an AAL1 owner without placing the secret in audit data", async () => {
    mocks.listFactors.mockResolvedValue({ data: { all: [], totp: [], phone: [], webauthn: [] }, error: null });
    mocks.enroll.mockResolvedValue({
      data: {
        id: "factor-new",
        type: "totp",
        friendly_name: "Linkar Operator",
        totp: { qr_code: "<svg>private</svg>", secret: "PRIVATESECRET", uri: "otpauth://private" },
      },
      error: null,
    });

    const response = await POST(request({ action: "enroll" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      data: {
        factorId: "factor-new",
        friendlyName: "Linkar Operator",
        qrCode: "<svg>private</svg>",
        secret: "PRIVATESECRET",
        uri: "otpauth://private",
      },
    });
    expect(JSON.stringify(mocks.appendAdminAuditEvent.mock.calls)).not.toContain("PRIVATESECRET");
    expect(mocks.requireAdminIdentityWrite).toHaveBeenCalledOnce();
    expect(mocks.requireAdminWrite).not.toHaveBeenCalled();
  });

  describe("before the owner has an authenticator", () => {
    beforeEach(() => {
      mocks.listFactors.mockResolvedValue({ data: { all: [{ ...verifiedFactor, id: "factor-new", status: "unverified" }] }, error: null });
      mocks.getAuthenticatorAssuranceLevel.mockResolvedValue({ data: { currentLevel: "aal1", nextLevel: "aal1" }, error: null });
      mocks.openedEmailLinkLately.mockResolvedValue(false);
    });

    it("adds none for a session that began without a link from an email, and keeps the attempt in the audit log", async () => {
      const enroll = await POST(request({ action: "enroll" }));
      expect(enroll.status).toBe(403);
      expect(await enroll.json()).toEqual({ error: "email_proof_required" });
      const verify = await POST(request({ action: "verify", factorId: "factor-new", code: "123456" }));
      expect(verify.status).toBe(403);
      expect(await verify.json()).toEqual({ error: "email_proof_required" });
      expect(mocks.enroll).not.toHaveBeenCalled();
      expect(mocks.challengeAndVerify).not.toHaveBeenCalled();
      expect(mocks.appendAdminAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ phase: "FAILURE", errorCode: "email_proof_required" }));
    });

    it("says that the proof is needed, until it is there", async () => {
      const state = async () => (await (await GET(new Request("https://app.linkar.in/api/admin/security"))).json()).data;
      expect(await state()).toMatchObject({ factors: [{ id: "factor-new", status: "unverified" }], proofNeeded: true });
      mocks.openedEmailLinkLately.mockResolvedValue(true);
      expect(await state()).not.toHaveProperty("proofNeeded");
    });
  });

  it("asks an owner who has an authenticator for its code only", async () => {
    mocks.openedEmailLinkLately.mockResolvedValue(false);
    mocks.challengeAndVerify.mockResolvedValue({ data: { access_token: "token" }, error: null });
    expect((await POST(request({ action: "verify", factorId: "factor-verified", code: "123456" }))).status).toBe(200);
    const state = await (await GET(new Request("https://app.linkar.in/api/admin/security"))).json();
    expect(state.data).not.toHaveProperty("proofNeeded");
  });

  it("adds a backup factor only through the AAL2 guard and with a distinct friendly name", async () => {
    const existing = [
      { ...verifiedFactor, friendly_name: "Linkar Operator" },
      { ...verifiedFactor, id: "factor-stale", friendly_name: "Linkar Operator 2", status: "unverified" },
    ];
    mocks.listFactors.mockResolvedValue({ data: { all: existing }, error: null });
    mocks.enroll.mockResolvedValue({
      data: { id: "factor-backup", type: "totp", totp: { qr_code: "<svg />", secret: "SECRET", uri: "otpauth://x" } },
      error: null,
    });

    const response = await POST(request({ action: "enroll" }));

    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({ factorId: "factor-backup", friendlyName: "Linkar Operator 3" });
    expect(mocks.enroll).toHaveBeenCalledWith(expect.objectContaining({ friendlyName: "Linkar Operator 3" }));
    expect(mocks.requireAdminWrite).toHaveBeenCalledOnce();
    expect(mocks.requireAdminIdentityWrite).not.toHaveBeenCalled();
  });

  it("refuses a backup enrollment when the session has not reached AAL2", async () => {
    mocks.requireAdminWrite.mockRejectedValue({ status: 403, code: "mfa_required" });

    const response = await POST(request({ action: "enroll" }));

    expect(response.status).toBe(403);
    expect(mocks.enroll).not.toHaveBeenCalled();
  });

  it("rejects a verification code that is not exactly six digits", async () => {
    const response = await POST(request({ action: "verify", factorId: "factor-new", code: "12ab" }));

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "invalid_request" });
    expect(mocks.challengeAndVerify).not.toHaveBeenCalled();
  });

  it("verifies TOTP without returning Supabase session tokens", async () => {
    mocks.challengeAndVerify.mockResolvedValue({
      data: {
        access_token: "must-not-leak",
        refresh_token: "must-not-leak-either",
        token_type: "bearer",
        expires_in: 3600,
        user: { id: OWNER.userId },
      },
      error: null,
    });

    const response = await POST(request({ action: "verify", factorId: "factor-new", code: "123456" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ data: { verified: true, redirectTo: "/admin" } });
    expect(JSON.stringify(body)).not.toContain("must-not-leak");
  });

  it("refuses to prepare removal of the last verified factor", async () => {
    const response = await POST(request({ action: "prepare_unenroll", factorId: "factor-verified" }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "last_verified_factor" });
    expect(mocks.createAdminChallenge).not.toHaveBeenCalled();
  });
  it("serializes concurrent factor removals and checks the remaining inventory inside the lock", async () => {
    let factors = [verifiedFactor, { ...verifiedFactor, id: "factor-backup", friendly_name: "Backup" }];
    let previous: Promise<unknown> = Promise.resolve();
    mocks.sql.mockResolvedValue(1);
    mocks.transaction.mockImplementation((work) => {
      const next = previous.then(() => work({ $executeRaw: mocks.sql }));
      previous = next.catch(() => undefined);
      return next;
    });
    mocks.listFactors.mockImplementation(async () => ({ data: { all: factors }, error: null }));
    mocks.consumeAdminChallenge.mockResolvedValue(undefined);
    mocks.unenroll.mockImplementation(async ({ factorId }) => {
      factors = factors.filter((factor) => factor.id !== factorId);
      return { data: { id: factorId }, error: null };
    });
    const remove = (factorId: string) => POST(request({ action: "unenroll", factorId, confirmation: "Remove factor", challengeToken: "challenge-token-long-enough" }));
    const responses = await Promise.all([remove("factor-verified"), remove("factor-backup")]);
    expect(responses.map((response) => response.status)).toEqual([200, 409]);
    expect(mocks.unenroll).toHaveBeenCalledOnce();
    expect(factors).toHaveLength(1);
    expect(mocks.sql).toHaveBeenCalledBefore(mocks.listFactors);
  });

});

describe("/api/admin/security with an MCP key", () => {
  const principal = { keyId: "mcpkey_1", label: "Laptop", scope: "WRITE" as const, expiresAt: "2026-11-24T00:00:00.000Z", owner: { ...OWNER, sessionId: "mcp_key:mcpkey_1", aal: "aal2" as const } };

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
  });

  it("never lets a key read or change owner MFA", async () => {
    const read = await runWithAdminKeyPrincipal(principal, () => GET(new Request("https://admin.linkar.in/api/admin/security")));
    const write = await runWithAdminKeyPrincipal(principal, () => POST(request({ action: "enroll" })));

    for (const response of [read, write]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "mcp_key_not_allowed" });
    }
    expect(mocks.getPlatformOwnerIdentity).not.toHaveBeenCalled();
    expect(mocks.listFactors).not.toHaveBeenCalled();
    expect(mocks.enroll).not.toHaveBeenCalled();
  });
});
