import { describe, expect, it } from "vitest";

import { estimatedChargeToday, planChange, planChangeStart, remainingPayments } from "./plan-change";

describe("when a plan change starts", () => {
  it("starts a bigger plan at once and lets everything else wait for the paid period", () => {
    expect(planChangeStart({ plan: "creator", interval: "MONTHLY" }, { plan: "growth", interval: "MONTHLY" })).toBe("now");
    expect(planChangeStart({ plan: "creator", interval: "MONTHLY" }, { plan: "agency", interval: "ANNUAL" })).toBe("now");
    expect(planChangeStart({ plan: "growth", interval: "ANNUAL" }, { plan: "agency", interval: "ANNUAL" })).toBe("now");
    // A shorter period would be charged on top of months that are already paid.
    expect(planChangeStart({ plan: "creator", interval: "ANNUAL" }, { plan: "growth", interval: "MONTHLY" })).toBe("cycle_end");
    expect(planChangeStart({ plan: "agency", interval: "MONTHLY" }, { plan: "growth", interval: "MONTHLY" })).toBe("cycle_end");
    expect(planChangeStart({ plan: "creator", interval: "MONTHLY" }, { plan: "creator", interval: "ANNUAL" })).toBe("cycle_end");
  });
});

describe("payments left after a change", () => {
  it("is only sent when the billing period changes, and never leaves the subscription short", () => {
    expect(remainingPayments("MONTHLY", "MONTHLY", 90)).toBeUndefined();
    expect(remainingPayments("MONTHLY", "ANNUAL", 119)).toBe(9);
    expect(remainingPayments("MONTHLY", "ANNUAL", 5)).toBe(1);
    expect(remainingPayments("ANNUAL", "MONTHLY", 9)).toBe(108);
    expect(remainingPayments("ANNUAL", "MONTHLY", 40)).toBe(120);
    expect(remainingPayments("ANNUAL", "MONTHLY", undefined)).toBe(120);
  });
});

describe("what a bigger plan costs today", () => {
  const period = { periodStart: new Date("2026-12-01T00:00:00Z"), periodEnd: new Date("2026-12-31T00:00:00Z") };

  it("charges the difference for the days left on the same billing period", () => {
    // Razorpay: (new price per day − old price per day) × days left.
    expect(estimatedChargeToday({
      current: { plan: "creator", interval: "MONTHLY", amountPaise: 19_900 }, wanted: { plan: "growth", interval: "MONTHLY", amountPaise: 49_900 },
      ...period, now: new Date("2026-12-11T00:00:00Z"),
    })).toBe(20_000);
  });

  it("charges the new period in full less the unused days when the period changes", () => {
    expect(estimatedChargeToday({
      current: { plan: "creator", interval: "MONTHLY", amountPaise: 19_900 }, wanted: { plan: "growth", interval: "ANNUAL", amountPaise: 499_000 },
      ...period, now: new Date("2026-12-16T00:00:00Z"),
    })).toBe(499_000 - 9_950);
  });

  it("matches the worked example in Razorpay's documentation", () => {
    // 10,950 a year, changed on day 245 to a plan of 21,900 on another period: 18,270 due.
    expect(estimatedChargeToday({
      current: { plan: "creator", interval: "ANNUAL", amountPaise: 1_095_000 }, wanted: { plan: "growth", interval: "MONTHLY", amountPaise: 2_190_000 },
      periodStart: new Date("2027-01-01T00:00:00Z"), periodEnd: new Date("2028-01-01T00:00:00Z"), now: new Date(Date.parse("2027-01-01T00:00:00Z") + 244 * 86_400_000),
    })).toBe(1_827_000);
  });

  it("waits for the next period when only a few paise are due, which Razorpay refuses", () => {
    const current = { plan: "creator" as const, interval: "MONTHLY" as const, pricePaise: 19_900, ...period };
    expect(planChange(current, { plan: "growth", interval: "MONTHLY" }, new Date("2026-12-11T00:00:00Z"))).toEqual({ when: "now", chargePaise: 20_000 });
    expect(planChange(current, { plan: "growth", interval: "MONTHLY" }, new Date("2026-12-30T20:00:00Z"))).toEqual({ when: "cycle_end" });
    expect(planChange({ ...current, pricePaise: null }, { plan: "growth", interval: "MONTHLY" }, new Date("2026-12-11T00:00:00Z"))).toEqual({ when: "now" });
  });

  it("never comes out below zero", () => {
    expect(estimatedChargeToday({
      current: { plan: "creator", interval: "MONTHLY", amountPaise: 60_000 }, wanted: { plan: "growth", interval: "MONTHLY", amountPaise: 49_900 },
      ...period, now: new Date("2026-12-11T00:00:00Z"),
    })).toBe(0);
  });
});
