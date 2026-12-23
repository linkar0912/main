import "server-only";

import type { Prisma } from "@prisma/client";

import { RazorpayError } from "@/src/lib/billing/razorpay-client";
import { createRazorpayClient } from "@/src/lib/billing/service";
import { UNKNOWN_AT_RAZORPAY } from "@/src/lib/billing/subscription-status";
import { createBillingSync } from "@/src/lib/billing/sync";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import { prisma } from "@/src/lib/prisma";
import type { DeletionImpact } from "./types";

const TRIES = 3;
const ENDED = new Set(["cancelled", "completed", "expired"]);

/** Why the payments could not be stopped. While that is so, nothing may be deleted. */
export const CANCEL_BILLING_FAILURES = ["billing_not_configured", "billing_provider_unavailable", "billing_cancel_refused", "billing_subscription_unknown"] as const;
type CancelBillingFailure = (typeof CANCEL_BILLING_FAILURES)[number];

/** Every subscription Razorpay could still charge: the one in use, and checkouts that were never settled. */
async function chargeableSubscriptions(workspaceIds: readonly string[]): Promise<string[]> {
  const ofWorkspaces = { workspaceId: { in: [...workspaceIds] }, providerSubscriptionId: { not: null } };
  const [subscriptions, checkouts] = await Promise.all([
    prisma.billingSubscription.findMany({ where: { ...ofWorkspaces, status: { notIn: ["CANCELLED", "COMPLETED", "EXPIRED"] } }, select: { providerSubscriptionId: true } }),
    prisma.billingCheckoutAttempt.findMany({ where: { ...ofWorkspaces, settledAt: null }, select: { providerSubscriptionId: true } }),
  ]);
  return [...new Set([...subscriptions, ...checkouts].flatMap(({ providerSubscriptionId }) => providerSubscriptionId ?? []))];
}

/**
 * Ends every Razorpay subscription of these workspaces at once, not at the end
 * of the paid period. Call it before anything is deleted: Linkar's record is
 * all that connects the payments to the customer, and nobody could stop them
 * afterwards.
 *
 * Returns the ids of the subscriptions that are over now. Throws one of
 * CANCEL_BILLING_FAILURES as long as a customer may still be charged. Calling
 * it again does no harm; a subscription that is over already counts as done.
 */
export async function cancelWorkspaceBilling(workspaceIds: readonly string[], { waitMs = 2_000 } = {}): Promise<string[]> {
  const subscriptionIds = await chargeableSubscriptions(workspaceIds);
  if (subscriptionIds.length === 0) return [];
  const env = getServerEnv();
  if (!env.razorpay.keyId || !env.razorpay.keySecret) throw new Error("billing_not_configured" satisfies CancelBillingFailure);
  const provider = createRazorpayClient(env);
  const now = () => new Date();
  const sync = createBillingSync({ client: prisma, provider, env, invalidate: (workspaceId) => getEntitlementService().invalidateWorkspace(workspaceId) });
  // Linkar's own record follows. The payments have stopped either way, so a record that lags stops nothing.
  const keep = (operation: Promise<unknown>, subscriptionId: string) => operation.catch((error: unknown) => {
    logger.warn("A cancelled subscription could not be updated in Linkar's own record", { subscriptionId, error: error instanceof Error ? error.message : String(error) });
  });

  const unseen: string[] = [];
  /**
   * Wrong keys give the same answer as a subscription that was never there, and
   * then the customer would go on paying. So the first time it stops the
   * deletion and is marked; once an operator can have seen that, it goes on.
   */
  async function settleUnknown(subscriptionId: string): Promise<void> {
    const [renews, paid] = await Promise.all([
      prisma.billingSubscription.count({
        where: { providerSubscriptionId: subscriptionId, cancelAtPeriodEnd: false, providerStatus: { not: UNKNOWN_AT_RAZORPAY } },
      }),
      // The customer has paid, and Razorpay had not confirmed it yet.
      prisma.billingCheckoutAttempt.updateMany({
        where: { providerSubscriptionId: subscriptionId, settledAt: null, verifiedAt: { not: null }, failureCode: null },
        data: { failureCode: UNKNOWN_AT_RAZORPAY },
      }),
    ]);
    if (!renews && !paid.count) return;
    await sync.check(subscriptionId, now).catch(() => null);
    unseen.push(subscriptionId);
  }

  async function end(subscriptionId: string): Promise<void> {
    for (let tried = 1; ; tried += 1) {
      const askedAt = now();
      let failure: RazorpayError | null = null;
      try {
        const answer = await provider.cancelSubscription(subscriptionId, { atCycleEnd: false });
        if (ENDED.has(answer.status)) return void await keep(sync.record(answer, askedAt, now()), subscriptionId);
      } catch (error) {
        if (!(error instanceof RazorpayError)) throw error;
        if (error.refusal === "not_found") return settleUnknown(subscriptionId);
        failure = error;
      }
      // Whatever the answer was, what counts is how the subscription stands now.
      const stands = await provider.fetchSubscription(subscriptionId).catch(() => null);
      if (stands && ENDED.has(stands.status)) return void await keep(sync.record(stands, askedAt, now()), subscriptionId);
      if (failure?.refusal === "already_ended") return;
      const refused = failure?.failure === "refused";
      if (refused && stands?.status === "created" && !stands.paidCount) {
        // Nobody ever paid here and no mandate exists, so there is nothing that could be charged.
        logger.warn("Razorpay did not close a checkout that was never paid", { subscriptionId });
        return;
      }
      if (refused) throw new Error("billing_cancel_refused" satisfies CancelBillingFailure);
      if (tried >= TRIES) throw new Error("billing_provider_unavailable" satisfies CancelBillingFailure);
      await new Promise((resolve) => setTimeout(resolve, waitMs * tried));
    }
  }

  try {
    for (const subscriptionId of subscriptionIds) await end(subscriptionId);
  } catch (error) {
    // A retry goes past the unknown ones, so they are named before anything else that went wrong.
    if (!unseen.length) throw error;
  }
  if (unseen.length) throw new Error("billing_subscription_unknown" satisfies CancelBillingFailure);
  return subscriptionIds;
}

/** The deletion job's step: stops the payments and keeps the subscription ids with the job, for later questions. */
export async function cancelBillingBeforeDeletion(jobId: string, impact: DeletionImpact, workspaceIds: readonly string[]): Promise<void> {
  const ended = await cancelWorkspaceBilling(workspaceIds);
  if (ended.length === 0) return;
  const cancelledSubscriptionIds = [...new Set([...(impact.cancelledSubscriptionIds ?? []), ...ended])];
  await prisma.adminDeletionJob.update({ where: { id: jobId }, data: { impact: { ...impact, cancelledSubscriptionIds } as unknown as Prisma.InputJsonValue } });
}
