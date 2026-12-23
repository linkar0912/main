import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getValidatedSession: vi.fn(),
  listOutboundDeliveryProblems: vi.fn(),
  countDeliveryProblemsByAutomation: vi.fn(),
}));
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => ({
  listOutboundDeliveryProblems: mocks.listOutboundDeliveryProblems,
  countDeliveryProblemsByAutomation: mocks.countDeliveryProblemsByAutomation,
}) }));

const { GET } = await import("./route");

describe("GET /api/automations/deliveries", () => {
  beforeEach(() => {
    mocks.getValidatedSession.mockReset().mockResolvedValue(null);
    mocks.listOutboundDeliveryProblems.mockReset().mockResolvedValue([]);
    mocks.countDeliveryProblemsByAutomation.mockReset().mockResolvedValue({});
  });

  it("rejects a revoked session", async () => {
    expect((await GET(new Request("http://localhost/api/automations/deliveries"))).status).toBe(401);
  });

  it("returns only sanitized problems from the session workspace", async () => {
    mocks.getValidatedSession.mockResolvedValue({ workspaceId: "workspace_a", userId: "user_1" });
    mocks.listOutboundDeliveryProblems.mockResolvedValue([{
      deliveryKey: "broadcast:b:ig:person-secret",
      workspaceId: "workspace_a",
      recipientId: "person-secret",
      payload: { token: "never-return" },
      kind: "BROADCAST_RECIPIENT",
      state: "UNKNOWN",
      attemptCount: 2,
      broadcastId: "broadcast_1",
      lastError: "socket closed",
      updatedAt: "2026-08-23T12:00:00.000Z",
    }]);
    const response = await GET(new Request("http://localhost/api/automations/deliveries?limit=500"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(mocks.listOutboundDeliveryProblems).toHaveBeenCalledWith("workspace_a", 100, undefined);
    expect(body.data[0]).toEqual({
      kind: "BROADCAST_RECIPIENT",
      state: "UNKNOWN",
      attemptCount: 2,
      broadcastId: "broadcast_1",
      lastError: "socket closed",
      updatedAt: "2026-08-23T12:00:00.000Z",
    });
    expect(JSON.stringify(body)).not.toContain("person-secret");
    expect(JSON.stringify(body)).not.toContain("never-return");
  });

  it("asks for one automation's own ones, with how many each could not send in the last 7 days", async () => {
    mocks.getValidatedSession.mockResolvedValue({ workspaceId: "workspace_a", userId: "user_1" });
    mocks.countDeliveryProblemsByAutomation.mockResolvedValue({ auto_1: 2, auto_2: 900 });
    const body = await (await GET(new Request("http://localhost/api/automations/deliveries?limit=100&automationId=auto_1"))).json();
    expect(body).toEqual({ data: [], failedLastWeek: { auto_1: 2, auto_2: 900 } });
    expect(mocks.listOutboundDeliveryProblems).toHaveBeenCalledWith("workspace_a", 100, "auto_1");
    const [workspaceId, since] = mocks.countDeliveryProblemsByAutomation.mock.calls[0];
    expect(workspaceId).toBe("workspace_a");
    expect(Math.round((Date.now() - Date.parse(since)) / 60_000)).toBe(7 * 24 * 60);
  });

  it("says which ones are going to be tried again", async () => {
    mocks.getValidatedSession.mockResolvedValue({ workspaceId: "workspace_a", userId: "user_1" });
    const failed = { kind: "CLASSIC_ACTION", state: "FAILED", attemptCount: 1, retryable: true };
    const [recent, longAgo] = [60_000, 60 * 60_000].map((age) => new Date(Date.now() - age).toISOString());
    mocks.listOutboundDeliveryProblems.mockResolvedValue([
      { ...failed, updatedAt: recent },
      { ...failed, updatedAt: longAgo },
      { ...failed, updatedAt: recent, retryable: false },
      // A person sends their own message again, or not.
      { ...failed, updatedAt: recent, kind: "MANUAL_INBOX" },
    ]);
    const { data } = await (await GET(new Request("http://localhost/api/automations/deliveries"))).json();
    expect(data.map((problem: { retrying?: boolean }) => problem.retrying)).toEqual([true, undefined, undefined, undefined]);
  });

  it("goes on saying so for a lead, which is tried for about a day", async () => {
    mocks.getValidatedSession.mockResolvedValue({ workspaceId: "workspace_a", userId: "user_1" });
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60_000).toISOString();
    const failed = { kind: "LEAD_WEBHOOK", state: "FAILED", attemptCount: 10, retryable: true, updatedAt: hoursAgo(9) };
    mocks.listOutboundDeliveryProblems.mockResolvedValue([
      { ...failed, createdAt: hoursAgo(16) },
      { ...failed, createdAt: hoursAgo(16), retryable: false },
      { ...failed, createdAt: hoursAgo(35) },
    ]);
    const { data } = await (await GET(new Request("http://localhost/api/automations/deliveries"))).json();
    expect(data.map((problem: { retrying?: boolean }) => problem.retrying)).toEqual([true, undefined, undefined]);
  });
});
