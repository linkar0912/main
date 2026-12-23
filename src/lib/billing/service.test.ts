import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { FakeRazorpay, razorpayTestEnv as env } from "@/src/test/fake-razorpay";
import { createBillingService, BillingServiceError } from "./service";
import type { BillingRepository, OwnerSubscription } from "./repository";
import { shownSubscription } from "./subscription-words";

// What depends on stored state is proved on a real database in
// billing.postgres.test.ts; this covers what the service decides by itself.

const NOW = new Date("2026-09-04T12:00:00Z");
const entitlements = {
  planKey: "free", planName: "Free", memberLimit: 1, automationLimit: 5, instagramConnectionLimit: 1, facebookConnectionLimit: 1, sequenceLimit: 0,
  monthlyBroadcastLimit: 0, monthlyDeliveryLimit: 1_000, features: { broadcasts: false },
};

function active(overrides: Partial<OwnerSubscription> = {}): OwnerSubscription {
  return {
    id: "billing_1", workspaceId: "ws_1", providerSubscriptionId: "sub_1", status: "ACTIVE", planId: "plan_creator", interval: "MONTHLY", providerPlanId: "plan_cm",
    currentPeriodStart: NOW, currentPeriodEnd: new Date("2026-10-04T12:00:00Z"), paidThroughAt: new Date("2026-10-04T12:00:00Z"), cancelAtPeriodEnd: false,
    pendingPlanId: null, pendingInterval: null, unconfirmedAction: null, unconfirmedAt: null, paymentMethod: "card", lastCheckedAt: null, ...overrides,
  };
}

/** What a page that shows this subscription sends with a yes to a bigger plan. */
function agreed(subscription: OwnerSubscription) {
  const { status, planId, interval, cancelAtPeriodEnd, paidThroughAt } = subscription;
  return { when: "now" as const, shown: shownSubscription({ status, planId, interval, cancelAtPeriodEnd, paidThroughAt: paidThroughAt?.toISOString() }) };
}

function setup(overrides: Partial<BillingRepository> = {}, options: { env?: typeof env; planKey?: string } = {}) {
  const repository: BillingRepository = {
    getUsage: vi.fn().mockResolvedValue(0),
    getWaitingForPlan: vi.fn().mockResolvedValue({ accounts: [], automations: [], sequences: [] }),
    getInviteAccess: vi.fn().mockResolvedValue(null),
    getOfferedPlanIds: vi.fn().mockResolvedValue(["plan_free", "plan_creator", "plan_growth", "plan_agency"]),
    getSubscription: vi.fn().mockResolvedValue(null),
    recordIntent: vi.fn().mockResolvedValue(undefined),
    getOpenCheckouts: vi.fn().mockResolvedValue([]),
    claimCheckout: vi.fn().mockResolvedValue({ kind: "create", attemptId: "attempt_1" }),
    markCheckoutReady: vi.fn().mockResolvedValue(undefined),
    markCheckoutFailed: vi.fn().mockResolvedValue(undefined),
    markCheckoutChecked: vi.fn().mockResolvedValue(undefined),
    closeCheckout: vi.fn().mockResolvedValue(undefined),
    recordCheckoutPayment: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
  const provider = new FakeRazorpay(() => NOW);
  const sync = { check: vi.fn().mockResolvedValue({ subscription: { id: "sub_1", status: "active" }, applied: null }), record: vi.fn().mockResolvedValue(null) };
  const audit = vi.fn().mockResolvedValue(undefined);
  const service = createBillingService({
    repository, provider, sync, audit, env: options.env ?? env, now: () => NOW,
    getEntitlements: vi.fn().mockResolvedValue({ ...entitlements, planKey: options.planKey ?? "free", planName: options.planKey ?? "Free" }),
  });
  return { repository, provider, sync, audit, service };
}

function without(plan: "creator" | "growth" | "agency", interval: "MONTHLY" | "ANNUAL"): typeof env {
  return { razorpay: { ...env.razorpay, planIds: { ...env.razorpay.planIds, [plan]: { ...env.razorpay.planIds[plan], [interval]: undefined } } } };
}

describe("billing service", () => {
  it("shows the plan and limits that really apply, also for a plan that is not sold", async () => {
    const { service } = setup({}, { planKey: "enterprise" });

    await expect(service.getBillingView("ws_1", "OWNER")).resolves.toMatchObject({
      entitlementPlanKey: "enterprise", entitlementPlanName: "enterprise", limits: { monthlyDeliveryLimit: 1_000, automationLimit: 5 },
    });
  });

  it("audits owner billing mutations without secrets or payment data", async () => {
    const { service, audit, provider } = setup();
    const actor = {
      requestId: "billing_req_1", userId: "user_1", email: "owner@example.com",
      workspaceId: "ws_1", ipHash: "ip_hash", userAgent: "test", origin: "https://app.linkar.in",
    };
    const { subscriptionId } = await service.createCheckout("ws_1", "creator", "MONTHLY", actor) as { subscriptionId: string };
    provider.pay(subscriptionId);
    const paying = setup({ getSubscription: vi.fn().mockResolvedValue(active({ providerSubscriptionId: subscriptionId })) });
    const changes = createBillingService({
      repository: paying.repository, provider, sync: paying.sync, audit, env, now: () => NOW, getEntitlements: vi.fn().mockResolvedValue(entitlements),
    });
    await changes.changePlan("ws_1", "growth", "ANNUAL", agreed(active()), { ...actor, requestId: "billing_req_2" });
    await changes.cancelRenewal("ws_1", { ...actor, requestId: "billing_req_3" });

    expect(audit.mock.calls.map(([event]) => [event.action, event.phase])).toEqual([
      ["billing.checkout.create", "ATTEMPT"], ["billing.checkout.create", "SUCCESS"],
      ["billing.plan.change", "ATTEMPT"], ["billing.plan.change", "SUCCESS"],
      ["billing.subscription.cancel", "ATTEMPT"], ["billing.subscription.cancel", "SUCCESS"],
    ]);
    for (const secret of [env.razorpay.keySecret, env.razorpay.webhookSecret]) expect(JSON.stringify(audit.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(audit.mock.calls)).not.toMatch(/payment/i);
  });

  it("asks Razorpay for a subscription that can be paid for one day, in ten years of payments", async () => {
    const { service, provider, repository } = setup();
    await service.createCheckout("ws_1", "creator", "MONTHLY");
    await service.createCheckout("ws_1", "agency", "ANNUAL");
    expect(provider.called("create").map((call) => call.input)).toEqual([
      { planId: "plan_cm", totalCount: 120, workspaceId: "ws_1", attemptId: "attempt_1", expireBy: new Date("2026-09-05T12:00:00Z") },
      { planId: "plan_aa", totalCount: 10, workspaceId: "ws_1", attemptId: "attempt_1", expireBy: new Date("2026-09-05T12:00:00Z") },
    ]);
    expect(repository.markCheckoutReady).toHaveBeenCalledWith("attempt_1", expect.objectContaining({ providerPlanId: "plan_cm" }));
  });

  it("reports billing as unavailable when any trusted Razorpay mapping is missing, by name only to the owner", async () => {
    const { service } = setup({}, { env: without("agency", "ANNUAL") });

    await expect(service.getBillingView("ws_1", "OWNER")).resolves.toMatchObject({
      billingConfigured: false,
      billingMissing: ["RAZORPAY_PLAN_AGENCY_ANNUAL_ID"],
    });
    const view = await service.getBillingView("ws_1", "MEMBER");
    expect(view.billingConfigured).toBe(false);
    expect(view).not.toHaveProperty("billingMissing");
  });

  it("maps an incomplete plan mapping to the safe configuration error", async () => {
    await expect(setup({}, { env: without("creator", "MONTHLY") }).service.createCheckout("ws_1", "creator", "MONTHLY"))
      .rejects.toMatchObject({ code: "billing_not_configured" });
    await expect(setup({ getSubscription: vi.fn().mockResolvedValue(active()) }, { env: without("growth", "ANNUAL") }).service.changePlan("ws_1", "growth", "ANNUAL", agreed(active())))
      .rejects.toMatchObject({ code: "billing_not_configured" });
  });

  it("returns processing while another request creates the provider subscription", async () => {
    const { service, provider } = setup({ claimCheckout: vi.fn().mockResolvedValue({ kind: "processing", attemptId: "attempt_1" }) });

    await expect(service.createCheckout("ws_1", "growth", "ANNUAL")).resolves.toEqual({ status: "processing", attemptId: "attempt_1" });
    expect(provider.calls).toHaveLength(0);
  });

  it("refuses a second checkout while the workspace already has a live subscription", async () => {
    const { service, provider } = setup({ getSubscription: vi.fn().mockResolvedValue(active()) });

    await expect(service.createCheckout("ws_1", "growth", "MONTHLY")).rejects.toEqual(new BillingServiceError("subscription_exists"));
    expect(provider.called("create")).toHaveLength(0);
  });

  it("records only a sanitized failure code when provider creation fails", async () => {
    const { service, provider, repository } = setup();
    vi.spyOn(provider, "createSubscription").mockRejectedValue(new Error("sensitive provider response"));

    await expect(service.createCheckout("ws_1", "creator", "MONTHLY")).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(repository.markCheckoutFailed).toHaveBeenCalledWith("attempt_1", "provider_unavailable", NOW);
  });

  it("does not mark the claim failed after Razorpay succeeds but persistence fails", async () => {
    const { service, repository } = setup({ markCheckoutReady: vi.fn().mockRejectedValue(new Error("database unavailable")) });

    await expect(service.createCheckout("ws_1", "creator", "MONTHLY")).rejects.toThrow("database unavailable");
    expect(repository.markCheckoutFailed).not.toHaveBeenCalled();
  });

  it("keeps a reported payment before anything else can go wrong", async () => {
    const { service, repository, sync } = setup();
    sync.check.mockRejectedValue(new Error("razorpay down"));
    const signature = createHmac("sha256", env.razorpay.keySecret!).update("pay_1|sub_1").digest("hex");

    await expect(service.verifyCheckout("ws_1", { paymentId: "pay_1", subscriptionId: "sub_1", signature })).resolves.toEqual({ status: "processing" });
    expect(repository.recordCheckoutPayment).toHaveBeenCalledWith({ workspaceId: "ws_1", providerSubscriptionId: "sub_1", paymentId: "pay_1", now: NOW });
  });

  it("rejects invalid checkout signatures", async () => {
    const { service, repository, sync } = setup();

    await expect(service.verifyCheckout("ws_1", {
      paymentId: "pay_1", subscriptionId: "sub_1", signature: "0".repeat(64),
    })).rejects.toEqual(new BillingServiceError("invalid_checkout_signature"));
    expect(repository.recordCheckoutPayment).not.toHaveBeenCalled();
    expect(sync.check).not.toHaveBeenCalled();
  });

  it("writes an intent down before it asks Razorpay, and takes it back when Razorpay says no", async () => {
    const order: string[] = [];
    const { service, provider, repository } = setup({
      getSubscription: vi.fn().mockResolvedValue(active()),
      recordIntent: vi.fn(async (_id, intent) => { order.push(intent.pendingPlanId ? "noted" : "dropped"); }),
    });
    vi.spyOn(provider, "updateSubscription").mockImplementation(async () => {
      order.push("razorpay");
      const { RazorpayError } = await import("./razorpay-client");
      throw new RazorpayError("razorpay_request_failed", 400, false, "refused", "payment_method");
    });

    await expect(service.changePlan("ws_1", "growth", "MONTHLY", agreed(active()))).rejects.toMatchObject({ code: "change_refused" });
    expect(order).toEqual(["noted", "razorpay", "dropped"]);
    expect(repository.recordIntent).toHaveBeenLastCalledWith("billing_1", { pendingPlanId: null, pendingInterval: null, unconfirmedAction: null, unconfirmedAt: null });
  });

  it("changes nothing on a subscription that is not running, or set to end, or already on the plan", async () => {
    for (const [subscription, code] of [
      [null, "subscription_conflict"], [active({ status: "HALTED" }), "subscription_conflict"], [active({ cancelAtPeriodEnd: true }), "subscription_ending"],
      [active({ planId: "plan_growth" }), "same_plan"],
    ] as const) {
      const { service, provider } = setup({ getSubscription: vi.fn().mockResolvedValue(subscription) });
      await expect(service.changePlan("ws_1", "growth", "MONTHLY", agreed(subscription ?? active()))).rejects.toMatchObject({ code });
      expect(provider.calls).toHaveLength(0);
    }
  });

  it.each([
    ["the plan", { planId: "plan_agency" }], ["the billing period", { interval: "ANNUAL" }], ["what was paid", { paidThroughAt: new Date("2026-11-04T12:00:00Z") }],
    ["a cancellation", { cancelAtPeriodEnd: true }], ["a failed payment", { status: "PENDING" }], ["the end", { status: "CANCELLED" }],
  ] as const)("asks Razorpay for nothing when the page did not show %s", async (_, change) => {
    const { service, provider } = setup({ getSubscription: vi.fn().mockResolvedValue(active(change)) });
    await expect(service.changePlan("ws_1", "growth", "MONTHLY", agreed(active()))).rejects.toMatchObject({ code: "view_outdated" });
    expect(provider.calls).toHaveLength(0);
  });
});
