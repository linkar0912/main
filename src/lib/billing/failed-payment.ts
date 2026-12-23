import "server-only";

import { getServerEnv } from "@/src/lib/env";
import { prisma } from "@/src/lib/prisma";
import { accessEndsAt } from "./subscription-state";

/** When the last payment failed: until when paid features stay on. Null when nothing is wrong. */
export async function paymentFailedUntil(workspaceId: string): Promise<string | null> {
  if (!getServerEnv().databaseUrl) return null;
  const subscription = await prisma.billingSubscription.findUnique({
    where: { workspaceId }, select: { status: true, paidThroughAt: true, currentPeriodEnd: true },
  });
  if (!subscription || (subscription.status !== "PENDING" && subscription.status !== "HALTED")) return null;
  return accessEndsAt(subscription)?.toISOString() ?? null;
}
