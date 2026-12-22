import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ guard: vi.fn(), refresh: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/billing/authorization", () => ({ requireBillingReader: mocks.guard }));
vi.mock("@/src/lib/billing/service", async (original) => ({
  ...await original<typeof import("@/src/lib/billing/service")>(), getBillingService: () => ({ refreshBilling: mocks.refresh }),
}));
const { POST } = await import("./route");

describe("POST /api/billing/refresh", () => {
  beforeEach(() => {
    mocks.guard.mockReset().mockResolvedValue({ ok: true, role: "OWNER", session: { workspaceId: "ws_1" } });
    mocks.refresh.mockReset().mockResolvedValue({ entitlementPlanKey: "creator" });
  });

  it("answers like the billing view, uncached", async () => {
    const response = await POST(new Request("https://app.linkar.in/api/billing/refresh", { method: "POST" }));
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({ data: { entitlementPlanKey: "creator" } });
    expect(mocks.refresh).toHaveBeenCalledWith("ws_1", "OWNER");
  });

  it("says plainly that billing is not set up", async () => {
    const { BillingServiceError } = await import("@/src/lib/billing/service");
    mocks.refresh.mockRejectedValue(new BillingServiceError("billing_not_configured"));
    const response = await POST(new Request("https://app.linkar.in/api/billing/refresh", { method: "POST" }));
    expect(response.status).toBe(503);
  });
});
