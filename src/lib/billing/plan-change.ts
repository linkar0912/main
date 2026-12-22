import { catalogPrice } from "./catalog";
import type { BillingInterval, BillingPlanKey } from "./types";

export type PlanChoice = { plan: BillingPlanKey; interval: BillingInterval };

const PLAN_ORDER: BillingPlanKey[] = ["creator", "growth", "agency"];
const DAY_MS = 24 * 60 * 60 * 1_000;
/** Razorpay refuses an immediate change that costs less than half a rupee. */
const SMALLEST_CHARGE_PAISE = 50;

/** Payments a new subscription is set up for: ten years, the most Razorpay plans for a mandate. */
export const TOTAL_PAYMENTS: Record<BillingInterval, number> = { MONTHLY: 120, ANNUAL: 10 };

/**
 * When a plan change starts. A bigger plan starts at once, on the same billing
 * period or a longer one. Everything else waits for the end of the period that
 * is already paid: a smaller plan, and a switch between monthly and yearly.
 */
export function planChangeStart(current: PlanChoice, wanted: PlanChoice): "now" | "cycle_end" {
  const bigger = PLAN_ORDER.indexOf(wanted.plan) > PLAN_ORDER.indexOf(current.plan);
  return bigger && !(current.interval === "ANNUAL" && wanted.interval === "MONTHLY") ? "now" : "cycle_end";
}

/** Razorpay keeps the old number of payments unless it is told; a year of monthly payments is one yearly payment. */
export function remainingPayments(current: BillingInterval, wanted: BillingInterval, remaining: number | undefined): number | undefined {
  if (current === wanted) return undefined;
  if (remaining === undefined) return TOTAL_PAYMENTS[wanted];
  const converted = wanted === "ANNUAL" ? Math.floor(remaining / 12) : remaining * 12;
  return Math.min(TOTAL_PAYMENTS[wanted], Math.max(1, converted));
}

/**
 * What an immediate change costs today, by Razorpay's published method
 * (https://razorpay.com/docs/payments/subscriptions/update): the days left are
 * charged at the difference between the two daily prices; a new billing period
 * is charged in full, less the unused days of the old one. An estimate:
 * Razorpay makes the invoice.
 */
export function estimatedChargeToday(input: {
  current: PlanChoice & { amountPaise: number };
  wanted: PlanChoice & { amountPaise: number };
  periodStart: Date;
  periodEnd: Date;
  now: Date;
}): number {
  const { current, wanted, periodStart, periodEnd, now } = input;
  const days = Math.max(1, Math.round((periodEnd.getTime() - periodStart.getTime()) / DAY_MS));
  const left = Math.min(days, Math.max(0, Math.round((periodEnd.getTime() - now.getTime()) / DAY_MS)));
  const unused = (current.amountPaise / days) * left;
  const due = current.interval === wanted.interval ? (wanted.amountPaise / days) * left - unused : wanted.amountPaise - unused;
  return Math.max(0, Math.round(due));
}

/**
 * When a change starts and roughly what it costs today. The server acts on it
 * and the Billing page shows it before the customer confirms.
 */
export function planChange(
  current: PlanChoice & { pricePaise: number | null; periodStart: Date | null; periodEnd: Date | null },
  wanted: PlanChoice,
  now: Date,
): { when: "now" | "cycle_end"; chargePaise?: number } {
  if (planChangeStart(current, wanted) === "cycle_end") return { when: "cycle_end" };
  const { pricePaise, periodStart, periodEnd } = current;
  if (!periodStart || !periodEnd || pricePaise === null) return { when: "now" };
  const chargePaise = estimatedChargeToday({
    current: { ...current, amountPaise: pricePaise }, wanted: { ...wanted, amountPaise: catalogPrice(wanted.plan, wanted.interval) }, periodStart, periodEnd, now,
  });
  return chargePaise < SMALLEST_CHARGE_PAISE ? { when: "cycle_end" } : { when: "now", chargePaise };
}
