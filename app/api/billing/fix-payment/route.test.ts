import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ guard: vi.fn(), page: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/billing/authorization", () => ({ requireBillingReader: mocks.guard }));
vi.mock("@/src/lib/billing/service", () => ({ getBillingService: () => ({ getPaymentPage: mocks.page }) }));
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => ({ appUrl: "https://app.linkar.in" }) }));
const { GET } = await import("./route");

describe("GET /api/billing/fix-payment", () => {
  beforeEach(() => {
    mocks.guard.mockReset().mockResolvedValue({ ok: true, role: "OWNER", session: { workspaceId: "ws_1" } });
    mocks.page.mockReset().mockResolvedValue("https://rzp.io/i/abc");
  });
  const open = () => GET(new Request("https://app.linkar.in/api/billing/fix-payment"));

  it("goes on to Razorpay's page, for the owner only", async () => {
    const response = await open();
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://rzp.io/i/abc");
    expect(response.headers.get("cache-control")).toBe("private, no-store");

    mocks.guard.mockResolvedValue({ ok: true, role: "MEMBER", session: { workspaceId: "ws_1" } });
    expect((await open()).headers.get("location")).toBe("https://app.linkar.in/settings?section=billing");
    expect(mocks.page).toHaveBeenCalledTimes(1);
  });

  it("comes back to Billing with a reason when there is no such page", async () => {
    mocks.page.mockResolvedValue(null);
    expect((await open()).headers.get("location")).toBe("https://app.linkar.in/settings?section=billing&billing=payment-page-unavailable");
    mocks.page.mockRejectedValue(new Error("razorpay down"));
    expect((await open()).headers.get("location")).toBe("https://app.linkar.in/settings?section=billing&billing=payment-page-unavailable");
  });
});
