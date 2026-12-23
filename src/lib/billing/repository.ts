import "server-only";

import { BillingCheckoutState, type BillingInterval, type BillingSubscription, type PrismaClient } from "@prisma/client";

import { createId } from "@/src/lib/id";
import { prisma } from "@/src/lib/prisma";
import { isLiveSubscriptionStatus } from "./subscription-status";
import { serializable } from "./sync";

export type CheckoutClaim =
  | { kind: "create"; attemptId: string }
  | { kind: "processing"; attemptId: string }
  | { kind: "subscription_exists" };

export type OwnerSubscription = Pick<BillingSubscription,
  "id" | "workspaceId" | "status" | "planId" | "interval" | "providerPlanId" | "currentPeriodStart" | "currentPeriodEnd" | "paidThroughAt"
  | "cancelAtPeriodEnd" | "pendingPlanId" | "pendingInterval" | "unconfirmedAction" | "unconfirmedAt" | "paymentMethod" | "lastCheckedAt"
> & { providerSubscriptionId: string };

/** A checkout whose Razorpay subscription may still be paid. */
export type OpenCheckout = {
  id: string;
  providerSubscriptionId: string;
  createdAt: Date;
  /** Razorpay takes no first payment after this. */
  expiresAt: Date;
  /** When the browser reported a payment. */
  verifiedAt: Date | null;
  failureCode: string | null;
  lastCheckedAt: Date | null;
};

/** What the owner asked for and Razorpay has, or has not yet, confirmed. */
export type SubscriptionIntent = Partial<Pick<BillingSubscription, "pendingPlanId" | "pendingInterval" | "cancelAtPeriodEnd" | "unconfirmedAction" | "unconfirmedAt">>;

/** What waits because the plan does not allow it, by name. */
export type WaitingForPlan = {
  accounts: Array<{ id: string; name: string }>;
  automations: Array<{ id: string; name: string }>;
  sequences: Array<{ id: string; name: string }>;
};

export interface BillingRepository {
  getUsage(workspaceId: string, periodStart: Date): Promise<number>;
  /** Everything over the plan's limits, by name. */
  getWaitingForPlan(workspaceId: string): Promise<WaitingForPlan>;
  /** The invite in force that lasts longest. */
  getInviteAccess(workspaceId: string, now: Date): Promise<{ planName: string; expiresAt: Date } | null>;
  /** The ids of the plans that are still sold. */
  getOfferedPlanIds(): Promise<string[]>;
  getSubscription(workspaceId: string): Promise<OwnerSubscription | null>;
  recordIntent(subscriptionId: string, intent: SubscriptionIntent): Promise<void>;
  /** Newest first, without the subscription the workspace already has. */
  getOpenCheckouts(workspaceId: string): Promise<OpenCheckout[]>;
  claimCheckout(input: { workspaceId: string; planId: string; interval: BillingInterval; now: Date; expiresAt: Date }): Promise<CheckoutClaim>;
  markCheckoutReady(attemptId: string, input: { providerSubscriptionId: string; providerPlanId: string }): Promise<void>;
  markCheckoutFailed(attemptId: string, failureCode: string, now: Date): Promise<void>;
  markCheckoutChecked(attemptId: string, now: Date): Promise<void>;
  /** Its Razorpay subscription can no longer be paid. */
  closeCheckout(attemptId: string, now: Date): Promise<void>;
  /** Keeps the payment the browser reported. False when this workspace never had that checkout. */
  recordCheckoutPayment(input: { workspaceId: string; providerSubscriptionId: string; paymentId: string; now: Date }): Promise<boolean>;
}

type BillingPrismaClient = Pick<PrismaClient,
  "$transaction" | "billingCheckoutAttempt" | "billingSubscription" | "workspaceUsagePeriod" | "planDefinition"
  | "instagramConnection" | "facebookPageConnection" | "automation" | "automationSequence" | "premiumInviteRedemption"
>;

/** A request to Razorpay is over long before this; what is still "creating" then was abandoned. */
const CREATING_TIMEOUT_MS = 2 * 60 * 1_000;

export function createPrismaBillingRepository(client: BillingPrismaClient = prisma): BillingRepository {
  return {
    async getUsage(workspaceId, periodStart) {
      const usage = await client.workspaceUsagePeriod.findUnique({
        where: { workspaceId_periodStart: { workspaceId, periodStart } },
        select: { deliveriesReserved: true },
      });
      return usage?.deliveriesReserved ?? 0;
    },

    async getWaitingForPlan(workspaceId) {
      const pausedByPlan = { workspaceId, status: "PAUSED", pausedReason: "plan_limit" } as const;
      const [accounts, pages, automations, sequences] = await Promise.all([
        client.instagramConnection.findMany({ where: { workspaceId, planLimitedAt: { not: null } }, orderBy: { connectedAt: "asc" }, select: { id: true, username: true } }),
        client.facebookPageConnection.findMany({ where: { workspaceId, planLimitedAt: { not: null } }, orderBy: { connectedAt: "asc" }, select: { id: true, pageName: true } }),
        client.automation.findMany({ where: pausedByPlan, orderBy: { createdAt: "asc" }, select: { id: true, name: true } }),
        client.automationSequence.findMany({ where: pausedByPlan, orderBy: { createdAt: "asc" }, select: { id: true, name: true } }),
      ]);
      return {
        accounts: [...accounts.map(({ id, username }) => ({ id, name: `@${username}` })), ...pages.map(({ id, pageName }) => ({ id, name: pageName }))],
        automations,
        sequences,
      };
    },

    async getInviteAccess(workspaceId, now) {
      const invite = await client.premiumInviteRedemption.findFirst({
        where: { workspaceId, startsAt: { lte: now }, expiresAt: { gt: now } },
        orderBy: { expiresAt: "desc" },
        select: { expiresAt: true, plan: { select: { name: true } } },
      });
      return invite && { planName: invite.plan.name, expiresAt: invite.expiresAt };
    },

    async getOfferedPlanIds() {
      return (await client.planDefinition.findMany({ where: { isActive: true }, select: { id: true } })).map((plan) => plan.id);
    },

    async getSubscription(workspaceId) {
      const subscription = await client.billingSubscription.findUnique({ where: { workspaceId } });
      return subscription?.providerSubscriptionId ? { ...subscription, providerSubscriptionId: subscription.providerSubscriptionId } : null;
    },

    async recordIntent(subscriptionId, intent) {
      await client.billingSubscription.update({ where: { id: subscriptionId }, data: intent });
    },

    async getOpenCheckouts(workspaceId) {
      const subscription = await client.billingSubscription.findUnique({ where: { workspaceId }, select: { providerSubscriptionId: true } });
      const attempts = await client.billingCheckoutAttempt.findMany({
        where: { workspaceId, settledAt: null, providerSubscriptionId: { not: null } },
        orderBy: { createdAt: "desc" },
        select: { id: true, providerSubscriptionId: true, createdAt: true, expiresAt: true, verifiedAt: true, failureCode: true, lastCheckedAt: true },
      });
      return attempts.flatMap((attempt) => attempt.providerSubscriptionId && attempt.providerSubscriptionId !== subscription?.providerSubscriptionId
        ? [{ ...attempt, providerSubscriptionId: attempt.providerSubscriptionId }]
        : []);
    },

    async claimCheckout({ workspaceId, planId, interval, now, expiresAt }) {
      return serializable(client, async (transaction) => {
        // A second Razorpay subscription would bill the workspace twice; plan
        // changes on a live subscription go through change-plan instead.
        const subscription = await transaction.billingSubscription.findUnique({
          where: { workspaceId }, select: { status: true, providerSubscriptionId: true },
        });
        if (subscription && isLiveSubscriptionStatus(subscription.status)) return { kind: "subscription_exists" } as const;
        await transaction.billingCheckoutAttempt.updateMany({
          where: { workspaceId, state: BillingCheckoutState.CREATING, createdAt: { lte: new Date(now.getTime() - CREATING_TIMEOUT_MS) } },
          data: { state: BillingCheckoutState.FAILED, failureCode: "abandoned", settledAt: now },
        });
        const open = await transaction.billingCheckoutAttempt.findFirst({
          where: {
            workspaceId, settledAt: null,
            OR: [
              { state: BillingCheckoutState.CREATING },
              { AND: [{ providerSubscriptionId: { not: null } }, { NOT: { providerSubscriptionId: subscription?.providerSubscriptionId ?? "" } }] },
            ],
          },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        // Another request of this workspace got here first.
        if (open) return { kind: "processing", attemptId: open.id } as const;
        const attempt = await transaction.billingCheckoutAttempt.create({
          data: { id: createId("checkout"), workspaceId, planId, interval, expiresAt, createdAt: now },
        });
        return { kind: "create", attemptId: attempt.id } as const;
      });
    },

    async markCheckoutReady(attemptId, input) {
      await client.billingCheckoutAttempt.update({
        where: { id: attemptId },
        data: { state: BillingCheckoutState.READY, failureCode: null, ...input },
      });
    },

    async markCheckoutFailed(attemptId, failureCode, now) {
      await client.billingCheckoutAttempt.updateMany({
        where: { id: attemptId, state: BillingCheckoutState.CREATING },
        data: { state: BillingCheckoutState.FAILED, failureCode: failureCode.slice(0, 200), settledAt: now },
      });
    },

    async markCheckoutChecked(attemptId, now) {
      await client.billingCheckoutAttempt.update({ where: { id: attemptId }, data: { lastCheckedAt: now } });
    },

    async closeCheckout(attemptId, now) {
      await client.billingCheckoutAttempt.updateMany({
        where: { id: attemptId, settledAt: null },
        data: { state: BillingCheckoutState.EXPIRED, settledAt: now },
      });
    },

    async recordCheckoutPayment({ workspaceId, providerSubscriptionId, paymentId, now }) {
      const attempt = await client.billingCheckoutAttempt.findFirst({ where: { workspaceId, providerSubscriptionId }, select: { id: true, verifiedAt: true } });
      if (!attempt) return false;
      const stored = await client.billingSubscription.updateMany({
        where: { workspaceId, providerSubscriptionId, checkoutVerifiedAt: null }, data: { checkoutVerifiedAt: now },
      });
      const isStored = stored.count > 0 || Boolean(await client.billingSubscription.findFirst({ where: { workspaceId, providerSubscriptionId }, select: { id: true } }));
      await client.billingCheckoutAttempt.update({
        where: { id: attempt.id },
        // A checkout that looked closed and was paid after all is watched again.
        data: { paymentId, verifiedAt: attempt.verifiedAt ?? now, ...(isStored ? {} : { settledAt: null }) },
      });
      return true;
    },
  };
}
