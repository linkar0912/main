import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getValidatedSession: vi.fn(),
  getMemberRole: vi.fn(),
  listMembers: vi.fn(),
  listInvitations: vi.fn(),
  createInvitation: vi.fn(),
  assertEntitled: vi.fn(),
  seatLimit: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => ({
  getMemberRole: mocks.getMemberRole,
  listMembers: mocks.listMembers,
  listInvitations: mocks.listInvitations,
  createInvitation: mocks.createInvitation,
}) }));
vi.mock("@/src/lib/entitlements/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/entitlements/service")>()),
  getEntitlementService: () => ({ assertEntitled: mocks.assertEntitled }),
}));
vi.mock("@/src/lib/auth/seat-limit", () => ({ teamSeatLimit: mocks.seatLimit }));
vi.mock("@/src/lib/mailer", () => ({ sendEmail: mocks.sendEmail }));
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => ({ appUrl: "https://app.linkar.in", redisUrl: undefined }) }));

const { hashToken } = await import("@/src/lib/auth/tokens");
const { SeatLimitError } = await import("@/src/lib/auth/membership");
const { GET, POST } = await import("./route");

describe("POST /api/team/invitations", () => {
  let workspace = 0;
  beforeEach(() => {
    // Its own workspace each time: invitations are limited per workspace.
    workspace += 1;
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "u1", email: "owner@linkar.in", workspaceId: `w${workspace}` });
    mocks.seatLimit.mockReset().mockResolvedValue(5);
    mocks.getMemberRole.mockReset().mockResolvedValue("OWNER");
    mocks.listMembers.mockReset().mockResolvedValue([{ email: "owner@linkar.in", role: "OWNER" }]);
    mocks.listInvitations.mockReset().mockResolvedValue([]);
    mocks.assertEntitled.mockReset().mockResolvedValue(undefined);
    mocks.createInvitation.mockReset();
    mocks.sendEmail.mockReset();
  });

  it("answers with the literal member-limit contract when the last seat is gone, and emails nobody", async () => {
    // Counted by the store, under the workspace's lock.
    mocks.createInvitation.mockRejectedValue(new SeatLimitError(2, 2));
    mocks.seatLimit.mockResolvedValue(2);

    const response = await invite();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "limit_reached", capability: "members", used: 2, limit: 2, plan: { key: "growth", name: "Growth" } });
    expect(mocks.createInvitation).toHaveBeenCalledWith(expect.objectContaining({ email: "member@example.com" }), 2);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("invites nobody on a plan without teammates", async () => {
    const { EntitlementError } = await import("@/src/lib/entitlements/service");
    mocks.assertEntitled.mockRejectedValue(new EntitlementError("entitlement_required", "members"));
    const response = await invite();
    expect([response.status, (await response.json()).error]).toEqual([403, "entitlement_required"]);
    expect(mocks.createInvitation).not.toHaveBeenCalled();
  });

  function invite(email = "member@example.com") {
    return POST(new Request("https://app.linkar.in/api/team/invitations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, role: "MEMBER" }),
    }));
  }

  it("gives the inviter the link to share, which the stored fingerprint matches", async () => {
    mocks.createInvitation.mockImplementation(async (input) => ({ id: "inv_1", ...input }));
    mocks.sendEmail.mockResolvedValue({ delivered: true, id: "email_1" });

    const { link } = await (await invite()).json();

    const token = new URL(link).searchParams.get("invite")!;
    expect(new URL(link).origin + new URL(link).pathname).toBe("https://app.linkar.in/signup");
    expect(mocks.createInvitation.mock.calls[0][0].tokenHash).toBe(hashToken(token));
    // The email carries the same link, says who invited them, and fits someone who already uses Linkar.
    const { body } = mocks.sendEmail.mock.calls[0][0];
    expect(body).toContain(link);
    expect(body).toContain("owner@linkar.in");
    expect(body).toContain("already use Linkar");
    expect(body).not.toMatch(/need to create an account/);
  });

  it("stops after 20 invitations in an hour, and turns down addresses no mailbox can have", async () => {
    mocks.createInvitation.mockImplementation(async (input) => ({ id: "inv_1", ...input }));
    mocks.sendEmail.mockResolvedValue({ delivered: true, id: "email_1" });

    const long = await invite(`${"a".repeat(250)}@example.com`);
    expect([long.status, await long.json()]).toEqual([400, { error: "invalid_email" }]);

    const statuses: number[] = [];
    for (let index = 0; index < 22; index += 1) statuses.push((await invite(`member-${index}@example.com`)).status);
    expect(statuses).toEqual([...Array(20).fill(201), 429, 429]);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(20);
  });

  it("tells the team list who has joined, so ownership is offered only to them", async () => {
    mocks.listMembers.mockResolvedValue([{ id: "m1", email: "owner@linkar.in", role: "OWNER", userId: "u1" }, { id: "m2", email: "new@linkar.in", role: "MEMBER" }]);
    const { members } = await (await GET(new Request("https://app.linkar.in/api/team/invitations"))).json();
    expect(members).toEqual([
      { id: "m1", email: "owner@linkar.in", role: "OWNER", joined: true },
      { id: "m2", email: "new@linkar.in", role: "MEMBER", joined: false },
    ]);
  });

  it("reports a delivered invitation email", async () => {
    mocks.createInvitation.mockResolvedValue({ id: "inv_1", email: "member@example.com", role: "MEMBER" });
    mocks.sendEmail.mockResolvedValue({ delivered: true, id: "email_1" });

    const response = await invite();

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ id: "inv_1", email: "member@example.com", role: "MEMBER", emailDelivered: true, link: expect.stringContaining("/signup?invite=") });
  });

  it("still answers 201 with a warning when the mailer reports or throws a failure", async () => {
    mocks.createInvitation.mockResolvedValue({ id: "inv_1", email: "member@example.com", role: "MEMBER" });
    mocks.sendEmail.mockResolvedValue({ delivered: false, reason: "not_configured" });

    const notConfigured = await invite();
    expect(notConfigured.status).toBe(201);
    await expect(notConfigured.json()).resolves.toMatchObject({ emailDelivered: false, warning: "invitation_email_not_sent" });

    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.sendEmail.mockRejectedValue(new Error("EMAIL_FROM is not configured"));
    const thrown = await invite();
    expect(thrown.status).toBe(201);
    await expect(thrown.json()).resolves.toMatchObject({ id: "inv_1", emailDelivered: false, warning: "invitation_email_not_sent" });
    errorLog.mockRestore();
  });
});
