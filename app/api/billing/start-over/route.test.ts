import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ guard: vi.fn(), startOver: vi.fn() }));
vi.mock("@/src/lib/billing/authorization", () => ({ requireBillingOwner: mocks.guard }));
vi.mock("@/src/lib/billing/service", () => ({ getBillingService: () => ({ startOver: mocks.startOver }) }));
const { POST } = await import("./route");

const shown = { standing: "payment_failed", planId: "plan_creator", interval: "MONTHLY", paidThroughAt: null };

function request(body: unknown) {
  return new Request("https://app.linkar.in/api/billing/start-over", { method: "POST", body: JSON.stringify(body) });
}

describe("POST /api/billing/start-over", () => {
  beforeEach(() => {
    mocks.guard.mockReset().mockResolvedValue({ ok: true, session: { workspaceId: "ws_1" }, role: "OWNER", auditContext: { requestId: "req_1" } });
    mocks.startOver.mockReset().mockResolvedValue({ status: "ready", keyId: "rzp_test_public", subscriptionId: "sub_2", attemptId: "attempt_2" });
  });

  it("ends the current subscription only for the workspace owner", async () => {
    mocks.guard.mockResolvedValue({ ok: false, error: Response.json({ error: "forbidden" }, { status: 403 }) });
    expect((await POST(request({ plan: "growth", interval: "MONTHLY", shown }))).status).toBe(403);
    expect(mocks.startOver).not.toHaveBeenCalled();
  });

  it("takes only a trusted plan key and interval, from a page that says what it showed", async () => {
    expect((await POST(request({ plan: "free", interval: "MONTHLY", shown }))).status).toBe(422);
    expect((await POST(request({ plan: "growth", interval: "MONTHLY", shown, amount: 1 }))).status).toBe(422);
    expect((await POST(request({ plan: "growth", interval: "MONTHLY" }))).status).toBe(422);
    expect(mocks.startOver).not.toHaveBeenCalled();
    await expect((await POST(request({ plan: "growth", interval: "MONTHLY", shown }))).json()).resolves.toMatchObject({ status: "ready", subscriptionId: "sub_2" });
    expect(mocks.startOver).toHaveBeenCalledWith("ws_1", "growth", "MONTHLY", shown, { requestId: "req_1" });
  });
});
