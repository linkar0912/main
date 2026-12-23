import { BillingCheckoutState, BillingSubscriptionStatus, type BillingCheckoutAttempt, type BillingSubscription, type Prisma } from "@prisma/client";

import { createId } from "@/src/lib/id";
import { setBilledPlan, withPlanInForce } from "./billed-plan";
import {
  accessEndsAt,
  FETCHED,
  FIRST_PAYMENT_MS,
  FREE_PLAN_ID,
  paidUntil,
  planAccess,
  planInForce,
  showsPayment,
  statusToStore,
  type SubscriptionObservation,
} from "./subscription-state";
import { isLiveSubscriptionStatus, subscriptionStatusPrecedence } from "./subscription-status";

/** Money that arrived and that Linkar cannot act on by itself, or that never came; the owner is told. */
export const BILLING_PROBLEMS = ["paid_unknown_workspace", "paid_second_subscription", "charged_after_cancel", "payment_not_received"] as const;
export type BillingProblem = (typeof BILLING_PROBLEMS)[number];
export const PAYMENT_NOT_RECEIVED = "payment_not_received" satisfies BillingProblem;

/** The browser reported a payment for this checkout, and Razorpay may still confirm it. */
export function isBeingConfirmed({ verifiedAt, failureCode }: Pick<BillingCheckoutAttempt, "verifiedAt" | "failureCode">, now: Date): boolean {
  return verifiedAt !== null && failureCode !== PAYMENT_NOT_RECEIVED && now.getTime() - verifiedAt.getTime() < FIRST_PAYMENT_MS;
}

export type AppliedSubscription = {
  outcome: "applied" | "stale" | "ignored";
  workspaceId?: string;
  problem?: BillingProblem;
  /** The billed plan before and after, for the audit trail. */
  plan?: { before: string; after: string };
  /** False when Razorpay only confirmed what was already stored. */
  changed?: boolean;
};

const NOT_STARTED = new Set<BillingSubscriptionStatus>([BillingSubscriptionStatus.CREATED, BillingSubscriptionStatus.AUTHENTICATED]);
const NOT_CHARGED = new Set<BillingSubscriptionStatus>([BillingSubscriptionStatus.PENDING, BillingSubscriptionStatus.HALTED, BillingSubscriptionStatus.PAUSED]);

/**
 * Razorpay's created_at has one-second resolution and event ids are random, so
 * a same-second tie is ordered by lifecycle precedence instead (activated and
 * charged commonly share a second). Equal precedence applies: replaying the
 * same state is harmless, while dropping it could lose a paid activation.
 */
export function isStaleProviderEvent(
  lastAt: Date | null,
  lastStatus: BillingSubscriptionStatus | null,
  nextAt: Date,
  nextStatus: BillingSubscriptionStatus,
): boolean {
  if (!lastAt) return false;
  const timeDifference = nextAt.getTime() - lastAt.getTime();
  if (timeDifference !== 0) return timeDifference < 0;
  return lastStatus !== null && subscriptionStatusPrecedence(nextStatus) < subscriptionStatusPrecedence(lastStatus);
}

function latest(...dates: Array<Date | null | undefined>): Date | null {
  return dates.reduce<Date | null>((last, date) => (date && (!last || date > last) ? date : last), null);
}

/**
 * A subscription becomes active with its first payment, so its first activation
 * proves the first cycle. Found active without that event, nothing beyond the
 * start is proven yet: the regular check asks Razorpay again a day later.
 */
function paidAtStart(seen: SubscriptionObservation): Date | undefined {
  if (seen.eventType === "subscription.activated") return seen.currentPeriodEnd;
  return seen.status === BillingSubscriptionStatus.ACTIVE ? seen.currentPeriodStart : undefined;
}

/** The checkout a subscription was sold in: by its own id, or by the note Linkar gave it. */
async function checkoutOf(transaction: Prisma.TransactionClient, seen: SubscriptionObservation): Promise<BillingCheckoutAttempt | null> {
  const attempt = await transaction.billingCheckoutAttempt.findFirst({ where: { providerSubscriptionId: seen.subscriptionId } });
  if (attempt || !seen.attemptId) return attempt;
  const noted = await transaction.billingCheckoutAttempt.findFirst({ where: { id: seen.attemptId } });
  return noted && (!noted.providerSubscriptionId || noted.providerSubscriptionId === seen.subscriptionId) ? noted : null;
}

/** From here on the stored subscription is what counts, not the checkout it began with. */
async function settleCheckout(transaction: Prisma.TransactionClient, attempt: BillingCheckoutAttempt | null, state: BillingCheckoutState, now: Date) {
  if (!attempt || attempt.settledAt) return;
  await transaction.billingCheckoutAttempt.update({ where: { id: attempt.id }, data: { state, settledAt: now, failureCode: null } });
}

/** The plan follows the money: the plan that is paid for, or Free once the paid time is over. */
async function applyAccess(
  transaction: Prisma.TransactionClient,
  subscription: Pick<BillingSubscription, "workspaceId" | "planId" | "status" | "paidThroughAt" | "currentPeriodEnd" | "cancelAtPeriodEnd">,
  history: { hadSubscription: boolean; newSubscription?: boolean },
  now: Date,
) {
  const access = planAccess(subscription, now);
  if (access === "unchanged") return undefined;
  return setBilledPlan(transaction, {
    workspaceId: subscription.workspaceId, planId: access === "paid" ? subscription.planId : FREE_PLAN_ID, ...history, now,
  });
}

/**
 * Stores what Razorpay says about a subscription and gives, keeps or takes the
 * plan accordingly. Webhooks, the check after a payment and the regular check
 * all come through here, so late, repeated and out-of-order news ends in the
 * same place. Run it in a Serializable transaction.
 */
export async function applySubscription(
  transaction: Prisma.TransactionClient,
  seen: SubscriptionObservation,
  input: { now: Date; eventId?: string },
): Promise<AppliedSubscription> {
  const current = await transaction.billingSubscription.findUnique({ where: { providerSubscriptionId: seen.subscriptionId } });
  const attempt = await checkoutOf(transaction, seen);
  const workspaceId = current?.workspaceId ?? attempt?.workspaceId;
  if (!workspaceId || (seen.workspaceId && seen.workspaceId !== workspaceId)) {
    // The Razorpay account may serve other businesses too: only a subscription
    // that Linkar sold is Linkar's to worry about.
    const ours = Boolean(seen.workspaceId || seen.attemptId || seen.linkarPlanId);
    return { outcome: "ignored", ...(ours && showsPayment(seen) ? { problem: "paid_unknown_workspace" as const } : {}) };
  }
  return current
    ? applyToStored(transaction, seen, current, attempt, input)
    : applyToNew(transaction, seen, attempt!, input);
}

async function applyToStored(
  transaction: Prisma.TransactionClient,
  seen: SubscriptionObservation,
  row: BillingSubscription,
  attempt: BillingCheckoutAttempt | null,
  { now, eventId }: { now: Date; eventId?: string },
): Promise<AppliedSubscription> {
  const current = await withPlanInForce(transaction, row, seen);
  const { workspaceId } = current;
  // Reading a subscription can lag behind its own webhooks for a moment.
  const behind = seen.eventType === FETCHED && NOT_STARTED.has(seen.status) && !NOT_STARTED.has(current.status);
  const stale = behind || isStaleProviderEvent(current.lastProviderEventAt, current.status, seen.providerCreatedAt, seen.status);
  const proven = paidUntil(seen);
  const paidThroughAt = latest(current.paidThroughAt, proven, NOT_STARTED.has(current.status) && !current.paidThroughAt ? paidAtStart(seen) : null);
  const lastPaidBefore = current.paidThroughAt ?? current.currentPeriodEnd;
  const paidAnotherCycle = Boolean(proven && lastPaidBefore && proven > lastPaidBefore);

  const next: Partial<BillingSubscription> = { planId: current.planId, interval: current.interval, paidThroughAt };
  if (!stale) {
    const status = statusToStore(seen, paidThroughAt, now);
    const live = isLiveSubscriptionStatus(status);
    const inForce = planInForce(seen, current, now);
    const changeArrived = inForce.planId === current.pendingPlanId && inForce.interval === current.pendingInterval;
    const changeOver = Boolean(current.pendingPlanId) && (changeArrived || paidAnotherCycle || !live);
    // The charge for a step up can come late, with the plan and the cycle from before it.
    const earlierPlan = (inForce.planId !== seen.linkarPlanId || inForce.interval !== seen.interval)
      && Boolean(seen.currentPeriodEnd && current.currentPeriodEnd && seen.currentPeriodEnd < current.currentPeriodEnd);
    // A failed renewal already names the new cycle; only a paid one is stored.
    const cycleCounts = seen.currentPeriodEnd && !earlierPlan && (status === BillingSubscriptionStatus.ACTIVE || (proven && proven >= seen.currentPeriodEnd));
    Object.assign(next, {
      status,
      providerStatus: seen.providerStatus,
      planId: inForce.planId,
      interval: inForce.interval,
      providerPlanId: inForce.providerPlanId,
      ...(seen.customerId ? { providerCustomerId: seen.customerId } : {}),
      ...(seen.paymentMethod ? { paymentMethod: seen.paymentMethod } : {}),
      ...(cycleCounts ? { currentPeriodStart: seen.currentPeriodStart ?? current.currentPeriodStart, currentPeriodEnd: seen.currentPeriodEnd } : {}),
      ...(status === BillingSubscriptionStatus.CANCELLED ? { cancelAtPeriodEnd: true } : {}),
      ...(changeOver ? { pendingPlanId: null, pendingInterval: null } : {}),
      ...((changeOver && current.unconfirmedAction !== "cancel") || !live ? { unconfirmedAction: null, unconfirmedAt: null } : {}),
    });
    // The customer cancelled and was charged again: ask Razorpay once more to stop.
    if (live && current.cancelAtPeriodEnd && paidAnotherCycle) Object.assign(next, { unconfirmedAction: "cancel", unconfirmedAt: now });
  }
  const changed = Object.entries(next).some(([key, value]) => {
    const stored = row[key as keyof BillingSubscription];
    return stored instanceof Date && value instanceof Date ? stored.getTime() !== value.getTime() : stored !== value;
  });
  const seenAt = stale || NOT_STARTED.has(seen.status) && seen.eventType === FETCHED
    ? {}
    : { lastProviderEventAt: seen.providerCreatedAt, ...(eventId ? { lastProviderEventId: eventId } : {}) };
  const stored = await transaction.billingSubscription.update({
    where: { id: current.id },
    // Hearing the same again is no change: `updatedAt` tells how long a payment has been failing.
    data: { ...next, ...seenAt, ...(seen.eventType === FETCHED ? { lastCheckedAt: now } : {}), ...(changed ? {} : { updatedAt: current.updatedAt }) },
  });
  await settleCheckout(transaction, attempt, BillingCheckoutState.VERIFIED, now);
  if (stale && !changed) return { outcome: "stale", workspaceId };
  const plan = await applyAccess(transaction, stored, { hadSubscription: true }, now);
  const chargedAfterCancel = !stale && current.cancelAtPeriodEnd && paidAnotherCycle && isLiveSubscriptionStatus(stored.status);
  if (chargedAfterCancel && attempt) {
    await transaction.billingCheckoutAttempt.update({ where: { id: attempt.id }, data: { failureCode: "charged_after_cancel" satisfies BillingProblem } });
  }
  return {
    outcome: "applied", workspaceId, plan, changed: changed || (plan !== undefined && plan.before !== plan.after),
    ...(chargedAfterCancel ? { problem: "charged_after_cancel" as const } : {}),
  };
}

async function applyToNew(
  transaction: Prisma.TransactionClient,
  seen: SubscriptionObservation,
  attempt: BillingCheckoutAttempt,
  { now, eventId }: { now: Date; eventId?: string },
): Promise<AppliedSubscription> {
  const { workspaceId } = attempt;
  /** Nothing was paid, so nothing changes. When the payment failed, or was reported and never came, the owner is told. */
  const notPaid = async (): Promise<AppliedSubscription> => {
    const missing = NOT_CHARGED.has(seen.status) || (attempt.verifiedAt !== null && !isBeingConfirmed(attempt, now));
    if (attempt.settledAt || seen.paidCount || !missing) return { outcome: "ignored", workspaceId };
    await transaction.billingCheckoutAttempt.update({ where: { id: attempt.id }, data: { failureCode: PAYMENT_NOT_RECEIVED } });
    return { outcome: "ignored", workspaceId, problem: PAYMENT_NOT_RECEIVED };
  };
  if (seen.status === BillingSubscriptionStatus.CREATED) return notPaid();
  const live = isLiveSubscriptionStatus(seen.status);
  const paid = showsPayment(seen);
  const proven = paidUntil(seen);
  const paidThroughAt = latest(proven, paidAtStart(seen));
  const occupant = await transaction.billingSubscription.findUnique({ where: { workspaceId } });
  const occupantLive = Boolean(occupant?.providerSubscriptionId) && isLiveSubscriptionStatus(occupant!.status);
  const occupantEndsAt = occupant?.providerSubscriptionId ? accessEndsAt(occupant) : null;

  // Over without a payment, or without leaving more paid time than there already is.
  if (!live && (!paidThroughAt || occupantLive || (occupantEndsAt && occupantEndsAt >= paidThroughAt))) {
    await settleCheckout(transaction, attempt, BillingCheckoutState.EXPIRED, now);
    return { outcome: "ignored", workspaceId };
  }
  if (occupant?.providerSubscriptionId) {
    // It was stored here before and gave way to a newer one: old news.
    if (attempt.settledAt && attempt.state === BillingCheckoutState.VERIFIED) return { outcome: "ignored", workspaceId };
    const neverPaid = NOT_STARTED.has(occupant.status) && !occupant.paidThroughAt;
    if (occupantLive && !(neverPaid && paid)) {
      if (!paid) return notPaid();
      // The owner is told from the checkout, so one that was closed is open again until the money is dealt with.
      const problem = "paid_second_subscription" satisfies BillingProblem;
      await transaction.billingCheckoutAttempt.update({ where: { id: attempt.id }, data: { settledAt: null, failureCode: problem } });
      return { outcome: "ignored", workspaceId, problem };
    }
    // Days already paid for on the old subscription are not given up for one that is not paid yet.
    const started = paid || seen.status === BillingSubscriptionStatus.ACTIVE;
    if (!started && occupantEndsAt && occupantEndsAt > now) return notPaid();
    if (neverPaid) {
      // Its mandate may still be charged: keep watching it, and tell if it is.
      await transaction.billingCheckoutAttempt.updateMany({
        where: { providerSubscriptionId: occupant.providerSubscriptionId }, data: { state: BillingCheckoutState.READY, settledAt: null },
      });
    }
  }
  const status = statusToStore(seen, paidThroughAt, now);
  const cycleCounts = status === BillingSubscriptionStatus.ACTIVE || (proven && seen.currentPeriodEnd && proven >= seen.currentPeriodEnd);
  const known = seen.linkarPlanId && seen.interval ? { planId: seen.linkarPlanId, interval: seen.interval } : { planId: attempt.planId, interval: attempt.interval };
  const row = {
    ...known,
    providerSubscriptionId: seen.subscriptionId,
    providerCustomerId: seen.customerId ?? null,
    providerPlanId: seen.providerPlanId,
    status,
    providerStatus: seen.providerStatus,
    checkoutVerifiedAt: attempt.verifiedAt,
    currentPeriodStart: (cycleCounts ? seen.currentPeriodStart : null) ?? null,
    currentPeriodEnd: (cycleCounts ? seen.currentPeriodEnd : proven) ?? null,
    cancelAtPeriodEnd: status === BillingSubscriptionStatus.CANCELLED,
    pendingPlanId: null,
    pendingInterval: null,
    lastProviderEventAt: NOT_STARTED.has(seen.status) && seen.eventType === FETCHED ? null : seen.providerCreatedAt,
    lastProviderEventId: eventId ?? null,
    paidThroughAt,
    paymentMethod: seen.paymentMethod ?? null,
    lastCheckedAt: seen.eventType === FETCHED ? now : null,
    unconfirmedAction: null,
    unconfirmedAt: null,
  };
  const stored = await transaction.billingSubscription.upsert({
    where: { workspaceId },
    create: { id: createId("billing"), workspaceId, ...row },
    update: row,
  });
  if (attempt.settledAt) {
    // It was closed, and a payment turned up after all: let the regular check ask how it stands now.
    await transaction.billingCheckoutAttempt.update({ where: { id: attempt.id }, data: { state: BillingCheckoutState.READY, settledAt: null, failureCode: null } });
  } else {
    await settleCheckout(transaction, attempt, BillingCheckoutState.VERIFIED, now);
  }
  const plan = await applyAccess(transaction, stored, { hadSubscription: Boolean(occupant), newSubscription: true }, now)
    // The old subscription is over and the new one has not been charged yet.
    ?? (occupant ? await setBilledPlan(transaction, { workspaceId, planId: FREE_PLAN_ID, hadSubscription: true, now }) : undefined);
  return { outcome: "applied", workspaceId, plan, changed: true };
}
