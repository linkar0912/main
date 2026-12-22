import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), load: vi.fn(), check: vi.fn(), stop: vi.fn(), audit: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/admin/request-guard", () => ({ requireAdminRead: mocks.read, requireAdminWrite: mocks.write }));
vi.mock("@/src/lib/admin/workspace-billing", () => ({ loadWorkspaceBilling: mocks.load, checkWorkspaceBilling: mocks.check, stopWorkspaceRenewal: mocks.stop }));
vi.mock("@/src/lib/admin/audit", () => ({ appendAdminAuditEvent: mocks.audit }));

const { GET, POST } = await import("./route");
const context = { params: Promise.resolve({ workspaceId: "w1" }) } as never;
const url = "https://app.linkar.in/api/admin/workspaces/w1/billing";
const post = (body: unknown) => POST(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), context);
const shown = { subscription: null, problems: [] };

describe("a workspace's payments for the owner", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.write.mockImplementation(async (_request: Request, options: object) => ({
      ...options, owner: { userId: "owner", email: "owner@linkar.in", sessionId: "s" }, reason: "Customer asked", idempotencyKey: "k", requestId: "r", origin: "o", ipHash: "h", userAgent: "u",
    }));
    mocks.load.mockResolvedValue(shown);
  });

  it("is only shown to a platform owner", async () => {
    expect(await (await GET(new Request(url), context)).json()).toEqual({ data: shown });
    mocks.read.mockRejectedValue({ status: 403, code: "platform_owner_required" });
    expect((await GET(new Request(url), context)).status).toBe(403);
  });

  it("records who checked or stopped a subscription, and what it was before", async () => {
    mocks.check.mockResolvedValue({ ...shown, changed: 0 });
    mocks.stop.mockResolvedValue("scheduled");
    expect((await post({ action: "check" })).status).toBe(200);
    expect(await (await post({ action: "stop_renewal" })).json()).toEqual({ data: { renewal: "scheduled" } });
    expect(mocks.write.mock.calls.map(([, options]) => options.action)).toEqual(["workspace.billing.check", "workspace.billing.stop_renewal"]);
    expect(mocks.audit.mock.calls.at(-1)?.[0]).toMatchObject({ phase: "SUCCESS", before: shown, after: { renewal: "scheduled" } });
  });

  it("does nothing without permission, or for a command it does not know", async () => {
    mocks.write.mockRejectedValue({ status: 422, code: "reason_required" });
    expect((await post({ action: "stop_renewal" })).status).toBe(422);
    expect((await post({ action: "refund" })).status).toBe(422);
    expect(mocks.stop).not.toHaveBeenCalled();
  });
});
