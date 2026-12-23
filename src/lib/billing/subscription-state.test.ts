import { describe, expect, it } from "vitest";

import { accessEndsAt, paidUntil, planAccess, planInForce, showsPayment, statusToStore, unpaidCycles, type SubscriptionObservation } from "./subscription-state";

const DAY = 86_400_000;
const START = new Date("2026-12-01T00:00:00Z");
const END = new Date("2027-01-01T00:00:00Z");
const NEXT_END = new Date("2027-02-01T00:00:00Z");
const after = (date: Date, days: number) => new Date(date.getTime() + days * DAY);

function seen(overrides: Partial<SubscriptionObservation> = {}): SubscriptionObservation {
  return {
    eventType: "subscription.charged", subscriptionId: "sub_1", providerPlanId: "plan_cm", linkarPlanId: "plan_creator", interval: "MONTHLY",
    providerStatus: "active", status: "ACTIVE", providerCreatedAt: START, currentPeriodStart: START, currentPeriodEnd: END, ...overrides,
  };
}

const row = {
  planId: "plan_creator", interval: "MONTHLY" as const, providerPlanId: "plan_cm", status: "ACTIVE" as const,
  paidThroughAt: END as Date | null, currentPeriodEnd: END as Date | null,
  pendingPlanId: null as string | null, pendingInterval: null as "MONTHLY" | "ANNUAL" | null, unconfirmedAction: null as string | null,
};

// Counts and dates as in Razorpay's sample payloads
// (https://razorpay.com/docs/webhooks/subscriptions): a failed renewal names
// the new cycle and shows the missing payment only in the counts.
const failedRenewal = seen({
  eventType: "subscription.pending", status: "PENDING", providerStatus: "pending",
  currentPeriodStart: END, currentPeriodEnd: NEXT_END, totalCount: 12, paidCount: 1, remainingCount: 10,
});

describe("what proves a payment", () => {
  it("takes a charge, a paid invoice or complete counts, and never the dates of a failed renewal", () => {
    expect(paidUntil(seen())).toEqual(END);
    expect(paidUntil(seen({ eventType: "fetched", totalCount: 12, paidCount: 1, remainingCount: 11 }))).toEqual(END);
    expect(paidUntil(seen({ eventType: "subscription.activated", paymentCaptured: true }))).toEqual(END);
    expect(unpaidCycles(failedRenewal)).toBe(1);
    expect(paidUntil(failedRenewal)).toBeUndefined();
    expect(paidUntil({ ...failedRenewal, eventType: "fetched", paidInvoiceEnd: END })).toEqual(END);
    // Active again after a card change: the failed cycle is not charged again.
    expect(paidUntil({ ...failedRenewal, eventType: "subscription.activated", status: "ACTIVE" })).toBeUndefined();
    // Nothing paid yet.
    expect(paidUntil(seen({ eventType: "fetched", totalCount: 12, paidCount: 0, remainingCount: 12 }))).toBeUndefined();
    expect(paidUntil(seen({ eventType: "subscription.activated" }))).toBeUndefined();
  });

  it("knows which observations mean that money arrived", () => {
    expect(showsPayment(seen())).toBe(true);
    expect(showsPayment(seen({ eventType: "fetched", paidCount: 1 }))).toBe(true);
    expect(showsPayment(seen({ eventType: "subscription.activated", paidCount: 0 }))).toBe(false);
    expect(showsPayment(failedRenewal)).toBe(false);
    expect(showsPayment(seen({ eventType: "subscription.cancelled", status: "CANCELLED" }))).toBe(false);
  });
});

describe("how long paid features stay on", () => {
  it("counts from the last paid day, with five days to fix a failed renewal", () => {
    const failed = { status: "PENDING" as const, paidThroughAt: END, currentPeriodEnd: NEXT_END };
    expect(planAccess(failed, after(END, 4))).toBe("paid");
    expect(planAccess(failed, after(END, 5))).toBe("ended");
    expect(planAccess({ ...failed, status: "HALTED" }, after(END, 4))).toBe("paid");
    expect(accessEndsAt(failed)).toEqual(after(END, 5));
  });

  it("keeps a paused or cancelled plan until the paid period ends, with or without dates in the event", () => {
    for (const status of ["PAUSED", "CANCELLED", "COMPLETED", "EXPIRED"] as const) {
      expect(planAccess({ status, paidThroughAt: END, currentPeriodEnd: null }, after(START, 20))).toBe("paid");
      expect(planAccess({ status, paidThroughAt: END, currentPeriodEnd: NEXT_END }, END)).toBe("ended");
    }
  });

  it("uses the stored period for rows from before the paid date was kept, and gives nothing when nothing was paid", () => {
    expect(planAccess({ status: "CANCELLED", paidThroughAt: null, currentPeriodEnd: END }, START)).toBe("paid");
    expect(planAccess({ status: "PENDING", paidThroughAt: null, currentPeriodEnd: null }, START)).toBe("ended");
    expect(planAccess({ status: "AUTHENTICATED", paidThroughAt: null, currentPeriodEnd: null }, START)).toBe("unchanged");
    expect(planAccess({ status: "ACTIVE", paidThroughAt: START, currentPeriodEnd: END }, after(END, 40))).toBe("paid");
  });

  it("ends a cancelled renewal a day after the paid period, even if Razorpay never says so", () => {
    const cancelled = { status: "ACTIVE" as const, paidThroughAt: END, currentPeriodEnd: END, cancelAtPeriodEnd: true };
    expect(planAccess(cancelled, after(END, 0.9))).toBe("paid");
    expect(planAccess(cancelled, after(END, 1))).toBe("ended");
  });
});

describe("the status that is kept", () => {
  const reactivated = { ...failedRenewal, eventType: "subscription.activated", status: "ACTIVE" as const, providerStatus: "active" };

  it("treats an active subscription with an unpaid cycle as a missing payment once the debit had time to settle", () => {
    expect(statusToStore(reactivated, END, after(END, 4))).toBe("PENDING");
    expect(statusToStore(reactivated, END, after(END, 2))).toBe("ACTIVE");
    expect(statusToStore(reactivated, NEXT_END, after(END, 4))).toBe("ACTIVE");
    expect(statusToStore({ ...reactivated, remainingCount: 11 }, END, after(END, 4))).toBe("ACTIVE");
  });
});

describe("the plan a subscription is on", () => {
  const growth = { providerPlanId: "plan_gm", linkarPlanId: "plan_growth" };
  const updated = (overrides: Partial<SubscriptionObservation> = {}) => seen({ eventType: "subscription.updated", ...overrides });

  it("follows a charge at once, up or down", () => {
    expect(planInForce(seen(growth), row, START)).toMatchObject({ planId: "plan_growth", providerPlanId: "plan_gm" });
    const renewal = seen({ currentPeriodStart: END, currentPeriodEnd: NEXT_END });
    expect(planInForce(renewal, { ...row, planId: "plan_agency" }, END)).toMatchObject({ planId: "plan_creator" });
    expect(planInForce(seen(), { ...row, planId: "plan_agency", paidThroughAt: null }, START)).toMatchObject({ planId: "plan_creator" });
  });

  it("does not go back to the plan before a step up because the charge for it still names that one", () => {
    expect(planInForce(seen(), { ...row, planId: "plan_agency", providerPlanId: "plan_am" }, after(START, 10))).toMatchObject({ planId: "plan_agency", providerPlanId: "plan_am" });
    expect(planInForce(seen(), { ...row, interval: "ANNUAL", paidThroughAt: after(END, 330) }, after(START, 10))).toMatchObject({ interval: "ANNUAL" });
  });

  it("gives a paid step up at once, but never takes a plan away inside the paid period", () => {
    expect(planInForce(updated(growth), row, after(START, 10))).toMatchObject({ planId: "plan_growth" });
    const agency = { ...row, planId: "plan_agency", providerPlanId: "plan_am" };
    expect(planInForce(updated(growth), agency, after(START, 10))).toMatchObject({ planId: "plan_agency" });
    expect(planInForce(updated({ ...growth, currentPeriodStart: END, currentPeriodEnd: NEXT_END }), agency, after(END, 1))).toMatchObject({ planId: "plan_growth" });
  });

  it("waits with a change that is only scheduled", () => {
    expect(planInForce(updated({ ...growth, hasScheduledChanges: true }), row, START)).toMatchObject({ planId: "plan_creator" });
    const scheduled = { ...row, pendingPlanId: "plan_growth", pendingInterval: "MONTHLY" as const };
    expect(planInForce(updated(growth), scheduled, after(START, 10))).toMatchObject({ planId: "plan_creator" });
    // The same step up, asked for at once and waiting for Razorpay's word.
    expect(planInForce(updated(growth), { ...scheduled, unconfirmedAction: "change_now" }, after(START, 10))).toMatchObject({ planId: "plan_growth" });
  });

  it("follows a switch to yearly billing once the longer period is paid", () => {
    const yearly = updated({ interval: "ANNUAL", providerPlanId: "plan_ca", currentPeriodEnd: new Date("2027-12-10T00:00:00Z") });
    expect(planInForce(yearly, row, after(START, 10))).toMatchObject({ interval: "MONTHLY" });
    expect(planInForce({ ...yearly, totalCount: 10, paidCount: 1, remainingCount: 9 }, row, after(START, 10))).toMatchObject({ interval: "ANNUAL" });
  });

  it("keeps the plan it was sold as when Razorpay names a plan Linkar no longer lists", () => {
    expect(planInForce(seen({ linkarPlanId: null, interval: null, providerPlanId: "plan_old" }), row, START)).toMatchObject({ planId: "plan_creator", providerPlanId: "plan_cm" });
  });
});
