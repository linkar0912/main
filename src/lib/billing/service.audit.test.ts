import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { AdminAuditInput } from "@/src/lib/admin/audit";
import { FakeRazorpay, razorpayTestEnv as env } from "@/src/test/fake-razorpay";
import type { BillingRepository } from "./repository";
import { createBillingService } from "./service";

const context = { requestId: "billing_req_1", userId: "user_1", email: "owner@example.com", workspaceId: "ws_1", ipHash: "ip_hash", userAgent: "test", origin: "https://app.linkar.in" };

function service(audit: (event: AdminAuditInput) => Promise<void>, provider = new FakeRazorpay(() => new Date())) {
  return createBillingService({
    repository: {
      getOfferedPlanIds: async () => ["plan_creator"], getSubscription: async () => null, getOpenCheckouts: async () => [],
      claimCheckout: async () => ({ kind: "create", attemptId: "attempt_1" }), markCheckoutReady: async () => undefined, markCheckoutFailed: async () => undefined,
    } as unknown as BillingRepository,
    provider,
    sync: { check: vi.fn(), record: vi.fn() },
    env,
    getEntitlements: vi.fn(),
    audit,
  });
}

describe("a billing action whose result can't be written to the audit log", () => {
  it("stays done for the customer when Razorpay did it", async () => {
    const audit = vi.fn(async (event: AdminAuditInput) => { if (event.phase === "SUCCESS") throw new Error("server closed the connection"); });
    await expect(service(audit).createCheckout("ws_1", "creator", "MONTHLY", context)).resolves.toMatchObject({ status: "ready", subscriptionId: expect.any(String) });
    expect(audit.mock.calls.map(([event]) => event.phase)).toEqual(["ATTEMPT", "SUCCESS"]);
  });

  it("keeps its real reason when Razorpay refused it", async () => {
    const audit = vi.fn(async (event: AdminAuditInput) => { if (event.phase === "FAILURE") throw new Error("server closed the connection"); });
    const provider = new FakeRazorpay(() => new Date());
    provider.failNext("create", "refused");
    await expect(service(audit, provider).createCheckout("ws_1", "creator", "MONTHLY", context)).rejects.toMatchObject({ code: "provider_refused" });
  });
});
