import { BillingSubscriptionStatus } from "@prisma/client";

import type { BillingInterval } from "./types";

const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * Razorpay tries a failed renewal again on each of the next three days and then
 * stops (https://razorpay.com/docs/payments/subscriptions/payment-retries).
 * Paid features stay on for that long, plus time to fix the payment by hand.
 */
export const PAYMENT_GRACE_MS = 5 * DAY_MS;

/** A bank debit can take a few days to be confirmed, so a young unpaid cycle is not a failure yet. */
const RENEWAL_SETTLING_MS = 3 * DAY_MS;

/**
 * A bank mandate is signed first and debited a day or two later. When that
 * first debit fails, Razorpay leaves the subscription as it was and says
 * nothing, so after this long the payment is not on its way any more.
 */
export const FIRST_PAYMENT_MS = 5 * DAY_MS;

export const FREE_PLAN_ID = "plan_free";

/** The plans billing sells, lowest first. */
const BILLED_PLAN_ORDER = [FREE_PLAN_ID, "plan_creator", "plan_growth", "plan_agency"];

export function billedPlanRank(planId: string): number {
  return BILLED_PLAN_ORDER.indexOf(planId);
}

/** What Razorpay says about one subscription, in a webhook or because Linkar asked. */
export type SubscriptionObservation = {
  /** The webhook's own name, or `FETCHED` when Linkar asked Razorpay. */
  eventType: string;
  subscriptionId: string;
  providerPlanId: string;
  /** Null when the Razorpay plan id is not one of the configured plans. */
  linkarPlanId: string | null;
  interval: BillingInterval | null;
  providerStatus: string;
  status: BillingSubscriptionStatus;
  /** When Razorpay was in this state. */
  providerCreatedAt: Date;
  currentPeriodStart?: Date;
  currentPeriodEnd?: Date;
  customerId?: string;
  paymentMethod?: string;
  totalCount?: number;
  paidCount?: number;
  remainingCount?: number;
  /** The webhook came with a captured payment. */
  paymentCaptured?: boolean;
  /** The end of the last paid invoice, when Razorpay was asked for it. */
  paidInvoiceEnd?: Date;
  hasScheduledChanges?: boolean;
  workspaceId?: string;
  attemptId?: string;
};

export const FETCHED = "fetched";

/** A cancellation takes effect at the end of the paid period; Razorpay's own word for it can be late. */
const CANCELLATION_SETTLING_MS = DAY_MS;

export type StoredState = {
  status: BillingSubscriptionStatus;
  paidThroughAt: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd?: boolean;
};

/** Cycles that were billed and not paid; null when Razorpay sent no counts. */
export function unpaidCycles(observation: Pick<SubscriptionObservation, "totalCount" | "paidCount" | "remainingCount">): number | null {
  const { totalCount, paidCount, remainingCount } = observation;
  if (totalCount === undefined || paidCount === undefined || remainingCount === undefined) return null;
  return Math.max(0, totalCount - paidCount - remainingCount);
}

/**
 * Until when this observation proves a payment. A failed renewal already
 * carries the dates of the new, unpaid cycle, so the dates alone prove nothing:
 * it takes a charge, a paid invoice, or counts without an unpaid cycle.
 */
export function paidUntil(observation: SubscriptionObservation): Date | undefined {
  const { eventType, currentPeriodEnd, paidInvoiceEnd } = observation;
  const charged = eventType === "subscription.charged"
    || (observation.paymentCaptured === true && (eventType === "subscription.activated" || eventType === "subscription.completed"));
  const settled = unpaidCycles(observation) === 0 && (observation.paidCount ?? 0) > 0;
  const proven = charged || settled ? currentPeriodEnd : undefined;
  if (!proven || !paidInvoiceEnd) return proven ?? paidInvoiceEnd;
  return proven > paidInvoiceEnd ? proven : paidInvoiceEnd;
}

/** Whether money has arrived for this subscription, so leaving it out would cost the customer. */
export function showsPayment(observation: SubscriptionObservation): boolean {
  return observation.eventType === "subscription.charged"
    || observation.paymentCaptured === true
    || observation.paidInvoiceEnd !== undefined
    || (observation.status === BillingSubscriptionStatus.ACTIVE && observation.paidCount !== 0);
}

/**
 * The status to keep. Razorpay calls a subscription active again as soon as the
 * customer changes the card, but the cycle that failed stays unpaid and is not
 * tried again; for Linkar that is still a missing payment.
 */
export function statusToStore(
  observation: SubscriptionObservation,
  paidThrough: Date | null,
  now: Date,
): BillingSubscriptionStatus {
  if (observation.status !== BillingSubscriptionStatus.ACTIVE || !unpaidCycles(observation)) return observation.status;
  const { currentPeriodStart, currentPeriodEnd } = observation;
  if (!currentPeriodStart || !currentPeriodEnd || (paidThrough && paidThrough >= currentPeriodEnd)) return observation.status;
  return now.getTime() - currentPeriodStart.getTime() > RENEWAL_SETTLING_MS ? BillingSubscriptionStatus.PENDING : observation.status;
}

/**
 * When paid features stop, or null while nothing says they will. Rows from
 * before the paid date was kept fall back to the period Razorpay last named.
 */
export function accessEndsAt(state: StoredState): Date | null {
  switch (state.status) {
    case BillingSubscriptionStatus.CREATED:
    case BillingSubscriptionStatus.AUTHENTICATED:
      return null;
    case BillingSubscriptionStatus.ACTIVE: {
      const paidThrough = state.paidThroughAt ?? state.currentPeriodEnd;
      return state.cancelAtPeriodEnd && paidThrough ? new Date(paidThrough.getTime() + CANCELLATION_SETTLING_MS) : null;
    }
    case BillingSubscriptionStatus.PENDING:
    case BillingSubscriptionStatus.HALTED: {
      const paidThrough = state.paidThroughAt ?? state.currentPeriodEnd;
      return new Date(paidThrough ? paidThrough.getTime() + PAYMENT_GRACE_MS : 0);
    }
    default:
      return state.paidThroughAt ?? state.currentPeriodEnd ?? new Date(0);
  }
}

/**
 * `paid`: the workspace keeps (or gets) the plan. `ended`: it does not.
 * `unchanged`: nothing was charged yet, which neither gives nor takes a plan.
 */
export function planAccess(state: StoredState, now: Date): "paid" | "ended" | "unchanged" {
  if (state.status === BillingSubscriptionStatus.CREATED || state.status === BillingSubscriptionStatus.AUTHENTICATED) return "unchanged";
  const endsAt = accessEndsAt(state);
  return !endsAt || endsAt > now ? "paid" : "ended";
}

type PlanChoice = { planId: string; interval: BillingInterval; providerPlanId: string };

/**
 * The plan a known subscription is on now. Razorpay also reports the plan of a
 * change that is only scheduled, so a different plan counts once it was charged
 * for, once it is a paid step up, or once the period paid for on the old plan
 * is over. A customer never loses a plan inside a period they paid for.
 */
export function planInForce(
  observation: SubscriptionObservation,
  current: PlanChoice & StoredState & { pendingPlanId: string | null; pendingInterval: BillingInterval | null; unconfirmedAction: string | null },
  now: Date,
): PlanChoice {
  const { linkarPlanId, interval } = observation;
  // A retired or unknown Razorpay plan: the plan it was sold as still counts.
  if (!linkarPlanId || !interval) return current;
  const reported = { planId: linkarPlanId, interval, providerPlanId: observation.providerPlanId };
  if (linkarPlanId === current.planId && interval === current.interval) return reported;
  const provenUntil = paidUntil(observation);
  const bigger = billedPlanRank(linkarPlanId) > billedPlanRank(current.planId);
  // The charge for a step up can still name the plan before it. That one only counts again for time beyond what is paid.
  const paysOn = !current.paidThroughAt || (provenUntil !== undefined && provenUntil > current.paidThroughAt);
  if (observation.eventType === "subscription.charged" && (bigger || paysOn)) return reported;
  if (observation.status !== BillingSubscriptionStatus.ACTIVE || observation.hasScheduledChanges) return current;
  const asked = current.pendingPlanId === linkarPlanId && current.pendingInterval === interval;
  // Razorpay only shows a change that was to start at once after it was paid.
  if (asked && current.unconfirmedAction === "change_now") return reported;
  const paidThrough = current.paidThroughAt ?? current.currentPeriodEnd;
  if (!paidThrough || paidThrough <= now || (observation.currentPeriodStart && observation.currentPeriodStart >= paidThrough)
    || (provenUntil && provenUntil > paidThrough)) return reported;
  return bigger && !asked ? reported : current;
}
