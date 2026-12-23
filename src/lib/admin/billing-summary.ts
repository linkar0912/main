import "server-only";

import type { PrismaClient } from "@prisma/client";

import { razorpayPlanPrice } from "@/src/lib/billing/catalog";
import { isLiveSubscriptionStatus, UNKNOWN_AT_RAZORPAY } from "@/src/lib/billing/subscription-status";
import { getServerEnv, type ServerEnv } from "@/src/lib/env";
import type { AdminBillingSummary } from "./billing-words";

export async function loadBillingSummary(
  client: Pick<PrismaClient, "billingSubscription" | "planDefinition">,
  workspaceId: string,
  env: () => Pick<ServerEnv, "razorpay"> = getServerEnv,
): Promise<AdminBillingSummary | null> {
  const subscription = await client.billingSubscription.findUnique({ where: { workspaceId }, include: { plan: { select: { name: true } } } });
  if (!subscription?.providerSubscriptionId) return null;
  const { status, cancelAtPeriodEnd, currentPeriodEnd, pendingPlanId } = subscription;
  const next = pendingPlanId ? await client.planDefinition.findUnique({ where: { id: pendingPlanId }, select: { name: true } }) : null;
  const live = isLiveSubscriptionStatus(status);
  const unknown = live && subscription.providerStatus === UNKNOWN_AT_RAZORPAY;
  return {
    subscriptionId: subscription.providerSubscriptionId,
    status,
    live,
    planName: subscription.plan.name,
    interval: subscription.interval,
    pricePaise: razorpayPlanPrice(subscription.providerPlanId, env()),
    nextPaymentAt: status === "ACTIVE" && !cancelAtPeriodEnd && !unknown ? currentPeriodEnd?.toISOString() ?? null : null,
    paidThroughAt: (subscription.paidThroughAt ?? currentPeriodEnd)?.toISOString() ?? null,
    cancelAtPeriodEnd,
    nextPlanName: next?.name ?? null,
    paymentMethod: subscription.paymentMethod,
    unconfirmedAction: subscription.unconfirmedAction,
    lastCheckedAt: subscription.lastCheckedAt?.toISOString() ?? null,
    ...(unknown ? { unknown } : {}),
  };
}
