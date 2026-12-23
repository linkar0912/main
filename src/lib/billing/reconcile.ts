import "server-only";

import type { Prisma, PrismaClient } from "@prisma/client";

import type { ServerEnv } from "@/src/lib/env";
import { getServerEnv } from "@/src/lib/env";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { logger } from "@/src/lib/logger";
import { prisma } from "@/src/lib/prisma";
import { BILLING_PROBLEMS, PAYMENT_NOT_RECEIVED } from "./apply-subscription";
import { RazorpayError } from "./razorpay-client";
import { createPrismaBillingRepository, type BillingRepository } from "./repository";
import { createBillingService, createRazorpayClient, type BillingService } from "./service";
import { FIRST_PAYMENT_MS } from "./subscription-state";
import { UNKNOWN_AT_RAZORPAY } from "./subscription-status";
import { createBillingSync, type BillingSync } from "./sync";

const MINUTE_MS = 60 * 1_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const BATCH_SIZE = 50;

export type BillingReconcileResult = {
  checked: number;
  changed: number;
  /** Payments, and subscriptions Razorpay does not know, that need the owner. */
  problems: number;
  /** Razorpay could not be reached; the rest waits for the next run. */
  unavailable: boolean;
};

/**
 * Webhooks can be late or lost, and Razorpay switches an endpoint off after a
 * day of failures. This asks Razorpay about whatever should have had news by
 * now: checkouts that may have been paid, paid periods that are over, failed
 * payments that may have been fixed, and requests whose answer was lost.
 */
export async function reconcileBilling(dependencies: {
  client: Pick<PrismaClient, "billingSubscription" | "billingCheckoutAttempt">;
  repository: BillingRepository;
  sync: BillingSync;
  service: Pick<BillingService, "settleUnconfirmed" | "closeUnpaidCheckout">;
  now?: () => Date;
  workspaceId?: string;
  /** Asks about everything of this workspace, due or not: "check now" in the owner console. */
  force?: boolean;
  batchSize?: number;
}): Promise<BillingReconcileResult> {
  const { client, repository, sync, service, force } = dependencies;
  const scope = dependencies.workspaceId ? { workspaceId: dependencies.workspaceId } : {};
  const now = dependencies.now ?? (() => new Date());
  const take = dependencies.batchSize ?? BATCH_SIZE;
  const result: BillingReconcileResult = { checked: 0, changed: 0, problems: 0, unavailable: false };
  const ago = (ms: number) => new Date(now().getTime() - ms);
  const notAskedFor = (ms: number) => ({ OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lte: ago(ms) } }] });

  /** Runs one question to Razorpay. False means that asking on makes no sense now. */
  async function ask(subject: Record<string, unknown>, question: () => Promise<void>): Promise<boolean> {
    result.checked += 1;
    try {
      await question();
    } catch (error) {
      if (error instanceof RazorpayError && error.failure === "unavailable") {
        result.unavailable = true;
        return false;
      }
      logger.error("A billing check failed and is repeated later", { ...subject, error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  // Every run for the first hour, then hourly; by then the owner has been told.
  const unconfirmed: Prisma.BillingSubscriptionWhereInput = {
    unconfirmedAction: { not: null }, OR: [{ unconfirmedAt: { gte: ago(HOUR_MS) } }, ...notAskedFor(HOUR_MS).OR],
  };
  const paidLater: Prisma.BillingSubscriptionWhereInput = {
    providerStatus: { not: UNKNOWN_AT_RAZORPAY },
    OR: [
      // A day after the paid period without news about the next one.
      { status: "ACTIVE", paidThroughAt: { lte: ago(DAY_MS) }, ...notAskedFor(HOUR_MS) },
      { status: "ACTIVE", paidThroughAt: null, ...notAskedFor(DAY_MS) },
      { status: "ACTIVE", paidThroughAt: null, currentPeriodEnd: { lte: ago(DAY_MS) }, ...notAskedFor(HOUR_MS) },
      { status: "PENDING", ...notAskedFor(6 * HOUR_MS) },
      { status: { in: ["HALTED", "PAUSED"] }, ...notAskedFor(DAY_MS) },
      { status: { in: ["CREATED", "AUTHENTICATED"] }, updatedAt: { lte: ago(DAY_MS) }, ...notAskedFor(6 * HOUR_MS) },
    ],
  };
  // The keys may have been put right since.
  const unknown: Prisma.BillingSubscriptionWhereInput = {
    providerStatus: UNKNOWN_AT_RAZORPAY, status: { notIn: ["CANCELLED", "COMPLETED", "EXPIRED"] }, ...notAskedFor(DAY_MS),
  };
  const subscriptions = await client.billingSubscription.findMany({
    where: {
      providerSubscriptionId: { not: null },
      ...scope,
      ...(force ? {} : { OR: [unconfirmed, paidLater, unknown] }),
    },
    orderBy: [{ lastCheckedAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
    select: { workspaceId: true },
    take,
  });
  for (const row of subscriptions) {
    const subscription = await repository.getSubscription(row.workspaceId);
    if (!subscription) continue;
    const goOn = await ask({ workspaceId: row.workspaceId, subscriptionId: subscription.providerSubscriptionId }, async () => {
      if (subscription.unconfirmedAction) {
        await client.billingSubscription.update({ where: { id: subscription.id }, data: { lastCheckedAt: now() } });
        return service.settleUnconfirmed(subscription);
      }
      try {
        const { applied } = await sync.check(subscription.providerSubscriptionId, now);
        if (applied?.changed) result.changed += 1;
      } catch (error) {
        // The check has marked it; the owner is told, and the customer keeps the plan.
        if (!(error instanceof RazorpayError && error.refusal === "not_found")) throw error;
        result.problems += 1;
      }
    });
    if (!goOn) return result;
  }

  const checkouts = await client.billingCheckoutAttempt.findMany({
    where: {
      settledAt: null,
      providerSubscriptionId: { not: null },
      ...scope,
      ...(force ? {} : {
        // The webhook normally comes first.
        createdAt: { lte: ago(2 * MINUTE_MS) },
        OR: [
          // Once about each of them, however old: its webhook may have been lost before there was this check.
          { lastCheckedAt: null },
          { verifiedAt: { gte: ago(DAY_MS) }, ...notAskedFor(5 * MINUTE_MS) },
          { verifiedAt: { not: null }, ...notAskedFor(HOUR_MS) },
          { createdAt: { gte: ago(7 * DAY_MS) }, ...notAskedFor(HOUR_MS) },
          { failureCode: { in: [...BILLING_PROBLEMS] }, ...notAskedFor(6 * HOUR_MS) },
        ],
      }),
    },
    orderBy: [{ lastCheckedAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
    select: { id: true, workspaceId: true, providerSubscriptionId: true, failureCode: true, verifiedAt: true, createdAt: true },
    take,
  });
  for (const checkout of checkouts) {
    const subscriptionId = checkout.providerSubscriptionId!;
    const goOn = await ask({ workspaceId: checkout.workspaceId, subscriptionId }, async () => {
      await repository.markCheckoutChecked(checkout.id, now());
      try {
        const { applied } = await sync.check(subscriptionId, now);
        if (applied?.changed) result.changed += 1;
        if (applied?.problem) result.problems += 1;
        if ((applied?.problem ?? null) !== checkout.failureCode) {
          await client.billingCheckoutAttempt.update({ where: { id: checkout.id }, data: { failureCode: applied?.problem ?? null } });
        }
        // The owner has known for a week, and nothing came: end it, so that nobody pays it by mistake.
        if (applied?.problem === PAYMENT_NOT_RECEIVED && (checkout.verifiedAt ?? checkout.createdAt) <= ago(FIRST_PAYMENT_MS + 7 * DAY_MS)) {
          await service.closeUnpaidCheckout({ id: checkout.id, providerSubscriptionId: subscriptionId });
        }
      } catch (error) {
        if (!(error instanceof RazorpayError && error.refusal === "not_found")) throw error;
        // Linkar opened it at Razorpay, so it is the keys here that are wrong and
        // it may still be paid. After a week nobody is waiting for it any more.
        const givenUp = (checkout.verifiedAt ?? checkout.createdAt) <= ago(7 * DAY_MS);
        if (givenUp) await repository.closeCheckout(checkout.id, now());
        else if (checkout.verifiedAt || checkout.failureCode) result.problems += 1;
      }
    });
    if (!goOn) return result;
  }
  return result;
}

/** The regular check with the real Razorpay; does nothing where billing is not set up. */
export async function reconcileProductionBilling(input: { workspaceId?: string; force?: boolean } = {}, env: Pick<ServerEnv, "razorpay" | "providerRequestTimeoutMs"> = getServerEnv()): Promise<BillingReconcileResult | null> {
  if (!env.razorpay.keyId || !env.razorpay.keySecret) return null;
  const provider = createRazorpayClient(env);
  const repository = createPrismaBillingRepository();
  const invalidate = (workspaceId: string) => getEntitlementService().invalidateWorkspace(workspaceId);
  const sync = createBillingSync({ client: prisma, provider, env, invalidate });
  const service = createBillingService({
    repository, provider, sync, env, getEntitlements: (workspaceId) => getEntitlementService().getEffectiveEntitlements(workspaceId),
  });
  return reconcileBilling({ client: prisma, repository, sync, service, ...input });
}
