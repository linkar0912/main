import { BillingSubscriptionStatus } from "@prisma/client";

import type { ServerEnv } from "@/src/lib/env";
import { resolveLinkarPlanFromRazorpayId } from "./catalog";
import type { RazorpaySubscription } from "./razorpay-client";
import { FETCHED, type SubscriptionObservation } from "./subscription-state";

const STATUS_FROM_RAZORPAY: Record<string, BillingSubscriptionStatus> = {
  created: BillingSubscriptionStatus.CREATED,
  authenticated: BillingSubscriptionStatus.AUTHENTICATED,
  active: BillingSubscriptionStatus.ACTIVE,
  pending: BillingSubscriptionStatus.PENDING,
  halted: BillingSubscriptionStatus.HALTED,
  paused: BillingSubscriptionStatus.PAUSED,
  cancelled: BillingSubscriptionStatus.CANCELLED,
  completed: BillingSubscriptionStatus.COMPLETED,
  expired: BillingSubscriptionStatus.EXPIRED,
};

export function statusFromRazorpay(status: string): BillingSubscriptionStatus | null {
  return STATUS_FROM_RAZORPAY[status] ?? null;
}

/** A subscription as Razorpay's API answered it, in the same shape as a webhook. Null when the answer is not usable. */
export function observeSubscription(
  subscription: RazorpaySubscription,
  env: Pick<ServerEnv, "razorpay">,
  askedAt: Date,
  paidInvoiceEnd?: Date | null,
): SubscriptionObservation | null {
  const status = statusFromRazorpay(subscription.status);
  if (!status || !subscription.planId) return null;
  const plan = resolveLinkarPlanFromRazorpayId(subscription.planId, env);
  return {
    eventType: FETCHED,
    subscriptionId: subscription.id,
    providerPlanId: subscription.planId,
    linkarPlanId: plan?.planId ?? null,
    interval: plan?.interval ?? null,
    providerStatus: subscription.status,
    status,
    // Webhooks carry whole seconds, and one from the same second is just as new.
    providerCreatedAt: new Date(Math.floor(askedAt.getTime() / 1_000) * 1_000),
    currentPeriodStart: subscription.currentStart,
    currentPeriodEnd: subscription.currentEnd,
    customerId: subscription.customerId,
    paymentMethod: subscription.paymentMethod,
    totalCount: subscription.totalCount,
    paidCount: subscription.paidCount,
    remainingCount: subscription.remainingCount,
    paidInvoiceEnd: paidInvoiceEnd ?? undefined,
    hasScheduledChanges: subscription.hasScheduledChanges,
    workspaceId: subscription.workspaceId,
    attemptId: subscription.attemptId,
  };
}
