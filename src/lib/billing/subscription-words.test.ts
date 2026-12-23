import { describe, expect, it } from "vitest";

import type { BillingSubscriptionView } from "@/src/lib/client/workspace-data";
import { billedPrice, cancelWords, canChoosePlan, paymentProblem, pendingChange, planStep, refusedChangeStep, shownSubscription, subscriptionLine, subscriptionStanding } from "./subscription-words";

const NOW = new Date("2026-10-20T06:00:00.000Z");
const creator: BillingSubscriptionView = {
  status: "ACTIVE", planId: "plan_creator", planName: "Creator", interval: "MONTHLY", pricePaise: 19_900,
  currentPeriodStart: "2026-10-05T00:00:00.000Z", currentPeriodEnd: "2026-11-04T00:00:00.000Z", paidThroughAt: "2026-11-04T00:00:00.000Z", accessEndsAt: null,
  cancelAtPeriodEnd: false, pendingPlanId: null, pendingInterval: null, unconfirmedAction: null, paymentMethod: "card",
};
const failed: BillingSubscriptionView = {
  ...creator, status: "HALTED", currentPeriodStart: "2026-10-17T00:00:00.000Z", currentPeriodEnd: "2026-11-17T00:00:00.000Z",
  paidThroughAt: "2026-10-17T00:00:00.000Z", accessEndsAt: "2026-10-22T00:00:00.000Z",
};

describe("what a customer is told about a subscription", () => {
  it("names the next payment, also when it is the first one of another plan", () => {
    expect(subscriptionLine(creator, NOW)).toBe("Next payment ₹199 on 4 Nov 2026");
    expect(billedPrice(creator)).toBe("₹199 a month");
    expect(subscriptionLine({ ...creator, pendingPlanId: "plan_growth", pendingInterval: "ANNUAL" }, NOW)).toBe("Next payment ₹4,990 on 4 Nov 2026");
    // A price from before a price change is the one that is charged.
    expect(subscriptionLine({ ...creator, pricePaise: 14_900 }, NOW)).toBe("Next payment ₹149 on 4 Nov 2026");
  });

  it("says when paid features stop, and never calls a failed renewal paid", () => {
    expect(paymentProblem(failed, NOW)).toContain("did not go through. Paid features stay on until 22 Oct 2026.");
    expect(paymentProblem(failed, new Date("2026-10-25T00:00:00.000Z"))).toContain("Paid features ended on 22 Oct 2026.");
    expect(subscriptionLine(failed, NOW)).toBeNull();
    expect(billedPrice(failed)).toBeNull();
    expect(paymentProblem({ ...failed, status: "PAUSED" }, NOW)).toContain("paused at Razorpay, so nothing is charged");
    expect(paymentProblem(creator, NOW)).toBeNull();
  });

  it("keeps an ended subscription apart from one that is going to end", () => {
    const ending = { ...creator, cancelAtPeriodEnd: true, accessEndsAt: "2026-11-05T00:00:00.000Z" };
    expect(subscriptionLine(ending, NOW)).toBe("Ends on 4 Nov 2026");
    expect(cancelWords(ending, NOW).helper).toContain("Cancellation is scheduled. Paid access stays active until 4 Nov 2026.");
    const ended = { ...ending, status: "CANCELLED", accessEndsAt: "2026-11-04T00:00:00.000Z" };
    expect(subscriptionStanding(ended)).toBe("ended");
    expect(subscriptionLine(ended, NOW)).toBe("Paid features stay on until 4 Nov 2026.");
    expect(subscriptionLine(ended, new Date("2026-12-01T00:00:00.000Z"))).toBe("Paid features ended on 4 Nov 2026.");
  });

  it("names the day it is where the reader is, for a server that knows their time zone", () => {
    const midnight = "2026-11-03T18:30:00.000Z";
    const renewing = { ...creator, currentPeriodEnd: midnight, paidThroughAt: midnight, accessEndsAt: midnight };
    const day = (subscription: BillingSubscriptionView, timeZone: string) => [subscriptionLine(subscription, NOW, timeZone), paymentProblem(subscription, NOW, timeZone), pendingChange(subscription, timeZone)?.message].join(" ");
    for (const change of [{}, { pendingPlanId: "plan_growth" }, { cancelAtPeriodEnd: true }, { status: "CANCELLED" }, { status: "HALTED" }]) {
      expect(day({ ...renewing, ...change }, "Asia/Kolkata")).toContain(" 4 Nov 2026");
      expect(day({ ...renewing, ...change }, "UTC")).toContain(" 3 Nov 2026");
      expect(day({ ...renewing, ...change }, "UTC")).not.toContain(" 4 Nov 2026");
    }
  });

  it("ends a subscription without a paid period at once, and says what that costs", () => {
    expect(cancelWords(creator, NOW)).toMatchObject({ button: "Cancel at period end" });
    expect(cancelWords(failed, NOW)).toMatchObject({ button: "Cancel now", question: "End the subscription now? Nothing more is charged. The time you paid for is over, so paid features end now." });
    expect(cancelWords({ ...creator, status: "PAUSED" }, NOW).question).toContain("Paid features stay on until 4 Nov 2026.");
    expect(cancelWords({ ...creator, status: "AUTHENTICATED", currentPeriodEnd: null, paidThroughAt: null }, NOW).question).toBe("End the subscription now? Nothing more is charged.");
  });
});

describe("what a customer agrees to when choosing a plan", () => {
  it("starts a bigger plan today, with what that costs today and later", () => {
    const step = planStep(creator, { plan: "growth", interval: "MONTHLY" }, NOW);
    expect(step).toMatchObject({ action: "change", confirmLabel: "Switch to Growth" });
    // 15 of 30 days are left: half of ₹499 less half of ₹199.
    expect(step?.message).toBe("Switch from Creator (monthly) to Growth (monthly)? Growth starts right away. Razorpay charges about ₹150 today for the rest of this billing period, then ₹499 a month from 4 Nov 2026.");
  });

  it("starts a new period with a longer one, less what is left of the old", () => {
    const { message } = planStep(creator, { plan: "growth", interval: "ANNUAL" }, NOW)!;
    expect(message).toContain("and so does a new billing period. Razorpay charges about ₹4,891 today, which is the new price less your unused days of Creator, then ₹4,990 a year.");
  });

  it("waits with a smaller plan, and says what will be paused", () => {
    const { message, action } = planStep({ ...creator, planId: "plan_agency", planName: "Agency", pricePaise: 99_900 }, { plan: "creator", interval: "MONTHLY" }, NOW)!;
    expect(action).toBe("change");
    expect(message).toContain("The change takes effect on 4 Nov 2026, when your current billing cycle ends. You keep Agency until then. Nothing is charged today; from then on it is ₹199 a month.");
    expect(message).toContain("that don’t fit Creator are paused then. Nothing is deleted.");
    expect(planStep(creator, { plan: "creator", interval: "ANNUAL" }, NOW)?.message).not.toContain("paused");
  });

  it("keeps with the question what it was built from", () => {
    const shown = { standing: "running", planId: "plan_creator", interval: "MONTHLY", paidThroughAt: "2026-11-04T00:00:00.000Z" };
    expect(planStep(creator, { plan: "growth", interval: "MONTHLY" }, NOW)).toMatchObject({ when: "now", shown });
    expect(planStep(creator, { plan: "creator", interval: "ANNUAL" }, NOW)).toMatchObject({ when: "cycle_end", shown });
    expect(planStep(failed, { plan: "growth", interval: "MONTHLY" }, NOW)?.shown).toEqual({ ...shown, standing: "payment_failed", paidThroughAt: failed.paidThroughAt });
    expect(refusedChangeStep(creator, { plan: "growth", interval: "MONTHLY" }, NOW)).toMatchObject({ action: "start_over", shown });
    // Failed and given up are one and the same to the customer.
    expect(shownSubscription({ ...failed, status: "PENDING" })).toEqual(shownSubscription({ ...failed, status: "HALTED" }));
    expect(shownSubscription({ status: "ACTIVE", planId: "plan_creator", currentPeriodEnd: "2026-11-04T00:00:00.000Z" })).toEqual(shown);
  });

  it("offers to start again where the old subscription can't go on, with what is lost", () => {
    const ending = planStep({ ...creator, cancelAtPeriodEnd: true }, { plan: "creator", interval: "MONTHLY" }, NOW)!;
    expect(ending.action).toBe("start_over");
    expect(ending.message).toContain("Razorpay can’t undo that. It is paid until 4 Nov 2026: choose Creator on that day to go on without paying twice.");
    expect(ending.message).toContain("you pay ₹199 for a new one. The time you already paid for, until 4 Nov 2026, is not refunded.");
    const afterFailure = planStep(failed, { plan: "growth", interval: "MONTHLY" }, NOW)!;
    expect(afterFailure.message).toBe("Your last payment did not go through. To start Growth (monthly) today, your current subscription ends now and you pay ₹499 for a new one.");
    expect(planStep(null, { plan: "growth", interval: "MONTHLY" }, NOW)).toBeNull();
    expect(planStep({ ...creator, status: "CANCELLED" }, { plan: "growth", interval: "MONTHLY" }, NOW)).toBeNull();
  });

  it("names the way that works after Razorpay refused a change", () => {
    const upi = { ...creator, paymentMethod: "upi" };
    expect(refusedChangeStep(upi, { plan: "growth", interval: "MONTHLY" }, NOW)).toMatchObject({
      action: "start_over",
      message: expect.stringContaining("paid by UPI. Nothing was changed or charged. To start Growth (monthly) today, your current subscription ends now and you pay ₹499"),
    });
    expect(refusedChangeStep({ ...upi, planId: "plan_growth", planName: "Growth", paymentMethod: "emandate" }, { plan: "creator", interval: "MONTHLY" }, NOW)).toMatchObject({
      action: "cancel", cancelLabel: "Keep Growth",
      message: "Razorpay can’t change a subscription that is paid by bank mandate. Nothing was changed or charged. To move to Creator (monthly), cancel this subscription. You keep Growth until 4 Nov 2026 and choose Creator then.",
    });
  });

  it("shows a change on its way, and blocks a second one until Razorpay has answered", () => {
    const scheduled = { ...creator, pendingPlanId: "plan_growth", pendingInterval: "ANNUAL" as const };
    expect(pendingChange(scheduled)).toEqual({ message: "Growth (annual) starts on 4 Nov 2026. You keep Creator until then.", canUndo: true });
    expect(canChoosePlan({ subscription: scheduled })).toBe(true);
    const lost = { ...scheduled, unconfirmedAction: "change_now" };
    expect(pendingChange(lost)).toMatchObject({ canUndo: false, message: expect.stringContaining("please don’t repeat it") });
    expect(canChoosePlan({ subscription: lost })).toBe(false);
    expect(canChoosePlan({ subscription: { ...creator, status: "AUTHENTICATED" } })).toBe(false);
    expect(canChoosePlan({ subscription: null })).toBe(true);
  });
});
