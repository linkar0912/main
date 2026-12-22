import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { AdminAuditInput } from "@/src/lib/admin/audit";
import type { BillingRepository } from "./repository";
import { createBillingService } from "./service";

const context = { requestId: "billing_req_1", userId: "user_1", email: "owner@example.com", workspaceId: "ws_1", ipHash: "ip_hash", userAgent: "test", origin: "https://app.linkar.in" };
const planIds = { MONTHLY: "plan_monthly", ANNUAL: "plan_annual" };

function service(audit: (event: AdminAuditInput) => Promise<void>, createSubscription: () => Promise<{ id: string; status: string }>) {
  return createBillingService({
    repository: { claimCheckout: async () => ({ kind: "create", attemptId: "attempt_1" }), markCheckoutReady: async () => undefined, markCheckoutFailed: async () => undefined } as unknown as BillingRepository,
    provider: { createSubscription, updateSubscription: vi.fn(), cancelSubscription: vi.fn() },
    env: { razorpay: { keyId: "rzp_test_public", keySecret: "checkout", webhookSecret: "webhook", planIds: { creator: planIds, growth: planIds, agency: planIds } } },
    getEffectivePlanKey: async () => "free",
    audit,
  });
}

describe("a billing action whose result can't be written to the audit log", () => {
  it("stays done for the customer when Razorpay did it", async () => {
    const audit = vi.fn(async (event: AdminAuditInput) => { if (event.phase === "SUCCESS") throw new Error("server closed the connection"); });
    await expect(service(audit, async () => ({ id: "sub_1", status: "created" })).createCheckout("ws_1", "creator", "MONTHLY", context)).resolves.toMatchObject({ status: "ready", subscriptionId: "sub_1" });
    expect(audit.mock.calls.map(([event]) => event.phase)).toEqual(["ATTEMPT", "SUCCESS"]);
  });

  it("keeps its real reason when Razorpay refused it", async () => {
    const audit = vi.fn(async (event: AdminAuditInput) => { if (event.phase === "FAILURE") throw new Error("server closed the connection"); });
    await expect(service(audit, async () => { throw new Error("refused"); }).createCheckout("ws_1", "creator", "MONTHLY", context)).rejects.toMatchObject({ code: "provider_unavailable" });
  });
});
