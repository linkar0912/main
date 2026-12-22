import "server-only";

import type { PrismaClient } from "@prisma/client";

import { razorpayPlanPrice } from "@/src/lib/billing/catalog";
import { formatBillingDate, formatRupees } from "@/src/lib/billing/subscription-words";
import { isLiveSubscriptionStatus } from "@/src/lib/billing/subscription-status";
import { getServerEnv, type ServerEnv } from "@/src/lib/env";

/** Razorpay's billing days are Indian ones. */
const BILLING_TIME_ZONE = "Asia/Kolkata";

/** What the owner console says about a customer's subscription before it does anything to the workspace. */
export type AdminBillingSummary = {
  subscriptionId: string;
  status: string;
  /** False once it has ended: nothing can be charged any more. */
  live: boolean;
  planName: string;
  interval: "MONTHLY" | "ANNUAL";
  pricePaise: number | null;
  /** Null when no payment is coming: it was cancelled, is paused, or its last payment failed. */
  nextPaymentAt: string | null;
  paidThroughAt: string | null;
  cancelAtPeriodEnd: boolean;
};

export async function loadBillingSummary(
  client: Pick<PrismaClient, "billingSubscription">,
  workspaceId: string,
  env: () => Pick<ServerEnv, "razorpay"> = getServerEnv,
): Promise<AdminBillingSummary | null> {
  const subscription = await client.billingSubscription.findUnique({ where: { workspaceId }, include: { plan: { select: { name: true } } } });
  if (!subscription?.providerSubscriptionId) return null;
  const { status, cancelAtPeriodEnd, currentPeriodEnd } = subscription;
  return {
    subscriptionId: subscription.providerSubscriptionId,
    status,
    live: isLiveSubscriptionStatus(status),
    planName: subscription.plan.name,
    interval: subscription.interval,
    pricePaise: razorpayPlanPrice(subscription.providerPlanId, env()),
    nextPaymentAt: status === "ACTIVE" && !cancelAtPeriodEnd ? currentPeriodEnd?.toISOString() ?? null : null,
    paidThroughAt: (subscription.paidThroughAt ?? currentPeriodEnd)?.toISOString() ?? null,
    cancelAtPeriodEnd,
  };
}

/** "Growth, ₹499 a month, next payment on 4 Nov 2026" */
export function describeBilling(billing: AdminBillingSummary): string {
  const { planName, pricePaise, interval, status, cancelAtPeriodEnd, nextPaymentAt, paidThroughAt } = billing;
  const price = pricePaise === null ? "" : `, ${formatRupees(pricePaise)} a ${interval === "ANNUAL" ? "year" : "month"}`;
  const date = (value: string) => formatBillingDate(value, BILLING_TIME_ZONE);
  const next = nextPaymentAt ? `next payment on ${date(nextPaymentAt)}`
    : cancelAtPeriodEnd ? `cancelled${paidThroughAt ? `, paid until ${date(paidThroughAt)}` : ""}`
      : status === "PAUSED" ? "paused at Razorpay"
        : status === "PENDING" || status === "HALTED" ? "the last payment failed"
          : "waiting for the first payment";
  return `${planName}${price}, ${next}`;
}
