import { describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ guard: vi.fn(), change: vi.fn(), undo: vi.fn() }));
vi.mock("@/src/lib/billing/authorization", () => ({ requireBillingOwner: mocks.guard }));
vi.mock("@/src/lib/billing/service", () => ({ getBillingService: () => ({ changePlan: mocks.change, undoPlanChange: mocks.undo }) }));
const { DELETE, POST } = await import("./route");

describe("POST /api/billing/change-plan", () => {
  it("requires an owner before scheduling the change", async () => {
    mocks.guard.mockResolvedValue({ ok: false, error: Response.json({ error: "forbidden" }, { status: 403 }) });
    const response = await POST(new Request("https://app.linkar.in/api/billing/change-plan", { method: "POST", body: JSON.stringify({ plan: "growth", interval: "ANNUAL" }) }));
    expect(response.status).toBe(403);
    expect(mocks.change).not.toHaveBeenCalled();
    expect((await DELETE(new Request("https://app.linkar.in/api/billing/change-plan", { method: "DELETE" }))).status).toBe(403);
    expect(mocks.undo).not.toHaveBeenCalled();
  });

  it("passes on when the change starts, and drops a scheduled one", async () => {
    mocks.guard.mockResolvedValue({ ok: true, session: { workspaceId: "ws_1" }, role: "OWNER", auditContext: { requestId: "req_1" } });
    mocks.change.mockResolvedValue({ status: "scheduled", startsAt: "2027-01-01T00:00:00.000Z" });
    mocks.undo.mockResolvedValue({ status: "kept" });
    const changed = await POST(new Request("https://app.linkar.in/api/billing/change-plan", { method: "POST", body: JSON.stringify({ plan: "creator", interval: "MONTHLY" }) }));
    await expect(changed.json()).resolves.toEqual({ status: "scheduled", startsAt: "2027-01-01T00:00:00.000Z" });
    const undone = await DELETE(new Request("https://app.linkar.in/api/billing/change-plan", { method: "DELETE" }));
    await expect(undone.json()).resolves.toEqual({ status: "kept" });
    expect(mocks.undo).toHaveBeenCalledWith("ws_1", { requestId: "req_1" });
  });
});
