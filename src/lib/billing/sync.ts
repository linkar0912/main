import "server-only";

import { AdminAuditPhase, Prisma, type PrismaClient } from "@prisma/client";

import type { ServerEnv } from "@/src/lib/env";
import { createId } from "@/src/lib/id";
import { applySubscription, type AppliedSubscription } from "./apply-subscription";
import { observeSubscription } from "./observe";
import { RazorpayError, type RazorpayClient, type RazorpaySubscription } from "./razorpay-client";
import { paidUntil, type SubscriptionObservation } from "./subscription-state";
import { isLiveSubscriptionStatus, UNKNOWN_AT_RAZORPAY } from "./subscription-status";

const TRANSACTION_ATTEMPTS = 20;
/**
 * A plan change goes through all accounts, automations and team members of a
 * workspace, one round trip after the other: about 10 seconds for a big one.
 */
const TRANSACTION_TIMEOUT_MS = 60_000;

/**
 * Serializable conflicts (P2034) are expected when several things about one
 * workspace change at once. Everything in the transaction rolls back with the
 * failed attempt, so running it again is safe.
 */
export async function serializable<T>(
  client: Pick<PrismaClient, "$transaction">,
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await client.$transaction(operation, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: TRANSACTION_TIMEOUT_MS,
      });
    } catch (error) {
      if ((error as { code?: string }).code !== "P2034" || attempt >= TRANSACTION_ATTEMPTS) throw error;
    }
  }
}

export type BillingSync = ReturnType<typeof createBillingSync>;

/** Brings Linkar's record of a subscription in line with Razorpay's. */
export function createBillingSync(dependencies: {
  client: Pick<PrismaClient, "$transaction" | "billingSubscription">;
  provider: Pick<RazorpayClient, "fetchSubscription" | "fetchPaidThrough">;
  env: Pick<ServerEnv, "razorpay">;
  invalidate: (workspaceId: string) => void;
}) {
  async function store(seen: SubscriptionObservation, now: Date): Promise<AppliedSubscription> {
    const applied = await serializable(dependencies.client, async (transaction) => {
      const result = await applySubscription(transaction, seen, { now });
      if (result.changed && result.workspaceId) {
        await transaction.adminAuditEvent.create({
          data: {
            id: createId("audit"), requestId: createId("billing_check"), phase: AdminAuditPhase.SUCCESS,
            actorUserId: "billing-check", actorEmail: "system@linkar.in", sessionId: "billing-check",
            action: "billing.subscription.check", targetType: "billing_subscription", targetId: seen.subscriptionId,
            workspaceId: result.workspaceId, reason: `Razorpay reports ${seen.providerStatus}`,
            before: { planId: result.plan?.before ?? null }, after: { planId: result.plan?.after ?? null, status: seen.status },
            ipHash: "system", userAgent: "Linkar",
          },
        });
      }
      return result;
    });
    if (applied.workspaceId && applied.changed) dependencies.invalidate(applied.workspaceId);
    return applied;
  }

  /** Stores an answer Razorpay gave to a request made at `askedAt`. */
  async function record(subscription: RazorpaySubscription, askedAt: Date, now: Date = askedAt): Promise<AppliedSubscription | null> {
    const seen = observeSubscription(subscription, dependencies.env, askedAt);
    return seen && store(seen, now);
  }

  /**
   * Razorpay answered, and the answer says nothing about how the subscription
   * stands. It still counts as asked, so the next question waits its turn. One
   * that Razorpay does not know is marked for the owner and keeps its plan,
   * because wrong keys give the same answer; it is only over with that when it
   * was to stop anyway.
   */
  async function noteAsked(subscriptionId: string, unknown: boolean, askedAt: Date, now: Date): Promise<void> {
    const current = await dependencies.client.billingSubscription.findUnique({ where: { providerSubscriptionId: subscriptionId } });
    if (!current) return;
    if (unknown && isLiveSubscriptionStatus(current.status) && (current.cancelAtPeriodEnd || current.unconfirmedAction === "cancel")) {
      const over = observeSubscription({ id: subscriptionId, status: "cancelled", planId: current.providerPlanId }, dependencies.env, askedAt)!;
      await store({ ...over, providerStatus: UNKNOWN_AT_RAZORPAY }, now);
      return;
    }
    await dependencies.client.billingSubscription.update({
      where: { id: current.id },
      data: { lastCheckedAt: now, ...(unknown ? { providerStatus: UNKNOWN_AT_RAZORPAY } : {}), updatedAt: current.updatedAt },
    });
  }

  /** Asks Razorpay how a subscription stands and stores the answer. */
  async function check(subscriptionId: string, now: () => Date) {
    const askedAt = now();
    const subscription = await dependencies.provider.fetchSubscription(subscriptionId).catch(async (error: unknown) => {
      if (error instanceof RazorpayError && error.failure === "refused") await noteAsked(subscriptionId, error.refusal === "not_found", askedAt, now());
      throw error;
    });
    let seen = observeSubscription(subscription, dependencies.env, askedAt);
    if (!seen) {
      await noteAsked(subscriptionId, false, askedAt, now());
      return { subscription, applied: null };
    }
    const undecided = !paidUntil(seen) && seen.status !== "CREATED" && seen.status !== "AUTHENTICATED" && seen.paidCount !== 0;
    if (undecided) {
      // The counts leave open which cycle was paid last; the invoices do not.
      const paidThrough = await dependencies.provider.fetchPaidThrough(subscriptionId).catch(() => null);
      seen = observeSubscription(subscription, dependencies.env, askedAt, paidThrough)!;
    }
    return { subscription, applied: await store(seen, now()) };
  }

  return { check, record };
}
