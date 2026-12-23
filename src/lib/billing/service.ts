import "server-only";

import { AdminAuditPhase } from "@prisma/client";

import { appendAdminAuditEvent, type AdminAuditInput } from "@/src/lib/admin/audit";
import type { ServerEnv } from "@/src/lib/env";
import { getServerEnv } from "@/src/lib/env";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import type { EffectiveEntitlements } from "@/src/lib/entitlements/types";
import { logger } from "@/src/lib/logger";
import { prisma } from "@/src/lib/prisma";
import { isBeingConfirmed, PAYMENT_NOT_RECEIVED } from "./apply-subscription";
import { BILLING_PLANS, razorpayPlanPrice, resolveRazorpayPlanId } from "./catalog";
import { planChange, remainingPayments, TOTAL_PAYMENTS } from "./plan-change";
import { RazorpayClient, RazorpayError, type RazorpayFailure } from "./razorpay-client";
import { createPrismaBillingRepository, type BillingRepository, type OpenCheckout, type OwnerSubscription, type SubscriptionIntent } from "./repository";
import { verifyCheckoutSignature } from "./signatures";
import { accessEndsAt, FIRST_PAYMENT_MS } from "./subscription-state";
import { isLiveSubscriptionStatus } from "./subscription-status";
import { shownSubscription, type ShownSubscription } from "./subscription-words";
import { createBillingSync, type BillingSync } from "./sync";
import type { BillingInterval, BillingPlanKey } from "./types";

export type BillingProvider = Pick<RazorpayClient,
  "createSubscription" | "fetchSubscription" | "updateSubscription" | "fetchScheduledChange" | "cancelScheduledChange" | "cancelSubscription" | "fetchPaidThrough"
>;

export type BillingErrorCode =
  | "billing_not_configured"
  | "invalid_checkout_signature"
  /** The subscription is not in a state for this. */
  | "subscription_conflict"
  | "subscription_exists"
  /** It is set to end; a new plan starts a new subscription. */
  | "subscription_ending"
  | "same_plan"
  | "plan_unavailable"
  /** An earlier payment of this workspace is still being confirmed. */
  | "payment_processing"
  /** Razorpay was not reached. Nothing changed. */
  | "provider_unavailable"
  /** Razorpay is still busy with the same subscription. Nothing changed. */
  | "provider_busy"
  /** Razorpay said no. Nothing changed, and trying again will not help. */
  | "provider_refused"
  /** Razorpay does not change this kind of subscription, as with UPI and eMandate. */
  | "change_refused"
  /** The page the customer agreed on no longer shows how things stand. Nothing changed. */
  | "view_outdated"
  /** The answer was lost: it may have worked, and Linkar keeps checking. */
  | "not_confirmed";

export class BillingServiceError extends Error {
  constructor(public readonly code: BillingErrorCode) {
    super(code);
    this.name = "BillingServiceError";
  }
}

type BillingServiceDependencies = {
  repository: BillingRepository;
  provider: BillingProvider;
  sync: BillingSync;
  env: Pick<ServerEnv, "razorpay">;
  getEntitlements: (workspaceId: string) => Promise<EffectiveEntitlements>;
  audit?: (input: AdminAuditInput) => Promise<void>;
  now?: () => Date;
};

/** A checkout link that is not used within a day can no longer be paid. */
const CHECKOUT_LIFETIME_MS = 24 * 60 * 60 * 1_000;
/** An open checkout with less time left than this is replaced by a new one, so nobody is handed one that ends while they pay. */
const PAYABLE_FOR_MS = 30 * 60 * 1_000;
/** Razorpay is not asked about the same subscription more often than this while a page waits. */
const REFRESH_INTERVAL_MS = 8_000;
/** An immediate change that Razorpay does not show by now was not paid. */
const CHANGE_CONFIRMATION_MS = 15 * 60 * 1_000;
/** Asked about a checkout in one of these states, the check has stored it, closed it, or told the owner. */
const SETTLED_BY_CHECK = new Set(["active", "cancelled", "completed", "expired"]);

export type BillingMutationContext = {
  requestId: string;
  userId: string;
  email: string;
  workspaceId: string;
  ipHash: string;
  userAgent: string;
  origin?: string;
};

function monthStart(value: Date): Date {
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), 1));
}

function missingRazorpayConfig(razorpay: ServerEnv["razorpay"]): string[] {
  const values: Array<[string, string | undefined]> = [
    ["RAZORPAY_KEY_ID", razorpay.keyId],
    ["RAZORPAY_KEY_SECRET", razorpay.keySecret],
    ["RAZORPAY_WEBHOOK_SECRET", razorpay.webhookSecret],
    ["RAZORPAY_PLAN_CREATOR_MONTHLY_ID", razorpay.planIds.creator.MONTHLY],
    ["RAZORPAY_PLAN_CREATOR_ANNUAL_ID", razorpay.planIds.creator.ANNUAL],
    ["RAZORPAY_PLAN_GROWTH_MONTHLY_ID", razorpay.planIds.growth.MONTHLY],
    ["RAZORPAY_PLAN_GROWTH_ANNUAL_ID", razorpay.planIds.growth.ANNUAL],
    ["RAZORPAY_PLAN_AGENCY_MONTHLY_ID", razorpay.planIds.agency.MONTHLY],
    ["RAZORPAY_PLAN_AGENCY_ANNUAL_ID", razorpay.planIds.agency.ANNUAL],
  ];
  return values.filter(([, value]) => !value).map(([name]) => name);
}

function planKeyOf(planId: string): BillingPlanKey | null {
  const key = planId.replace(/^plan_/, "");
  return key in BILLING_PLANS ? key as BillingPlanKey : null;
}

function failureOf(error: unknown): RazorpayFailure {
  return error instanceof RazorpayError ? error.failure : "unconfirmed";
}

function refusalOf(error: unknown) {
  return error instanceof RazorpayError ? error.refusal : undefined;
}

/** What to tell the customer about a request that certainly changed nothing. */
function nothingChanged(error: unknown): BillingServiceError {
  const failure = failureOf(error);
  return new BillingServiceError(failure === "refused" ? "provider_refused" : failure === "busy" ? "provider_busy" : "provider_unavailable");
}

/** What the page said when the customer agreed to a plan change. */
export type AgreedChange = { when: "now" | "cycle_end"; shown: ShownSubscription };

export type PlanChangeOutcome = {
  /** `changed`: in force now. `scheduled`: starts at `startsAt`. `confirming`: Razorpay has not confirmed it yet. `kept`: the scheduled change was dropped. */
  status: "changed" | "scheduled" | "confirming" | "kept";
  startsAt?: string;
};

export function createBillingService(dependencies: BillingServiceDependencies) {
  const { repository, provider, sync } = dependencies;
  const now = dependencies.now ?? (() => new Date());

  async function audited<T>(
    context: BillingMutationContext | undefined,
    action: string,
    before: unknown,
    operation: () => Promise<T>,
    summarize: (result: T) => unknown,
  ): Promise<T> {
    if (!context || !dependencies.audit) return operation();
    const base = {
      requestId: context.requestId,
      actorUserId: context.userId,
      actorEmail: context.email,
      sessionId: context.userId,
      action,
      targetType: "billing_subscription",
      targetId: context.workspaceId,
      workspaceId: context.workspaceId,
      reason: "Workspace owner billing action",
      ipHash: context.ipHash,
      userAgent: context.userAgent,
      origin: context.origin,
    };
    await dependencies.audit({ ...base, phase: AdminAuditPhase.ATTEMPT, before });
    let result: T;
    try {
      result = await operation();
    } catch (error) {
      await finish({ ...base, phase: AdminAuditPhase.FAILURE, before, errorCode: error instanceof BillingServiceError ? error.code : "billing_operation_failed" });
      throw error;
    }
    await finish({ ...base, phase: AdminAuditPhase.SUCCESS, before, after: summarize(result) });
    return result;
  }

  // Razorpay has already done, or refused, what the customer asked for. A log
  // that can't be written changes nothing about that, so it never reaches them;
  // Service health lists the gap (see the audit check in admin/system).
  async function finish(outcome: AdminAuditInput): Promise<void> {
    try {
      await dependencies.audit?.(outcome);
    } catch (error) {
      logger.error("A billing action's result could not be written to the audit log", {
        requestId: outcome.requestId, action: outcome.action, phase: outcome.phase, workspaceId: outcome.workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function configuredCredentials(): { keyId: string; keySecret: string } {
    const { keyId, keySecret } = dependencies.env.razorpay;
    if (!keyId || !keySecret) throw new BillingServiceError("billing_not_configured");
    return { keyId, keySecret };
  }

  async function offeredPlan(plan: BillingPlanKey, interval: BillingInterval): Promise<string> {
    let providerPlanId: string;
    try {
      providerPlanId = resolveRazorpayPlanId(plan, interval, dependencies.env);
    } catch {
      throw new BillingServiceError("billing_not_configured");
    }
    if (!(await repository.getOfferedPlanIds()).includes(`plan_${plan}`)) throw new BillingServiceError("plan_unavailable");
    return providerPlanId;
  }

  function subscriptionView(subscription: OwnerSubscription) {
    const plan = planKeyOf(subscription.planId);
    const pending = subscription.pendingPlanId && planKeyOf(subscription.pendingPlanId);
    return {
      status: subscription.status,
      planId: subscription.planId,
      planName: plan ? BILLING_PLANS[plan].name : null,
      interval: subscription.interval,
      pricePaise: razorpayPlanPrice(subscription.providerPlanId, dependencies.env),
      currentPeriodStart: subscription.currentPeriodStart?.toISOString() ?? null,
      currentPeriodEnd: subscription.currentPeriodEnd?.toISOString() ?? null,
      paidThroughAt: (subscription.paidThroughAt ?? subscription.currentPeriodEnd)?.toISOString() ?? null,
      accessEndsAt: accessEndsAt(subscription)?.toISOString() ?? null,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      pendingPlanId: subscription.pendingPlanId,
      pendingPlanName: pending ? BILLING_PLANS[pending].name : null,
      pendingInterval: subscription.pendingInterval,
      unconfirmedAction: subscription.unconfirmedAction,
      paymentMethod: subscription.paymentMethod,
    };
  }

  async function getBillingView(workspaceId: string, role: string) {
    const [subscription, deliveriesUsed, entitlements, waiting, inviteAccess, offered, checkouts] = await Promise.all([
      repository.getSubscription(workspaceId),
      repository.getUsage(workspaceId, monthStart(now())),
      dependencies.getEntitlements(workspaceId),
      repository.getWaitingForPlan(workspaceId),
      repository.getInviteAccess(workspaceId, now()),
      repository.getOfferedPlanIds(),
      repository.getOpenCheckouts(workspaceId),
    ]);
    const canManage = role === "OWNER";
    const billingMissing = missingRazorpayConfig(dependencies.env.razorpay);
    const { planKey, planName, ...limits } = entitlements;
    return {
      subscription: subscription && subscriptionView(subscription),
      deliveriesUsed,
      entitlementPlanKey: planKey,
      entitlementPlanName: planName,
      limits,
      waiting,
      inviteAccess: inviteAccess && { planName: inviteAccess.planName, expiresAt: inviteAccess.expiresAt.toISOString() },
      /** A payment the browser reported and Razorpay has not confirmed yet. */
      paymentProcessing: checkouts.some((checkout) => isBeingConfirmed(checkout, now())),
      /** The payment for a new plan failed or never came, so that plan did not start. */
      paymentNotReceived: !(subscription && isLiveSubscriptionStatus(subscription.status)) && checkouts.some(({ failureCode }) => failureCode === PAYMENT_NOT_RECEIVED),
      catalog: Object.values(BILLING_PLANS).filter((plan) => offered.includes(`plan_${plan.key}`)),
      canManage,
      billingConfigured: billingMissing.length === 0,
      ...(canManage ? { billingMissing } : {}),
    };
  }

  /** Asks Razorpay how things stand, at most every few seconds, and answers with the view that follows from it. */
  async function refreshBilling(workspaceId: string, role: string) {
    configuredCredentials();
    const due = (lastCheckedAt: Date | null) => !lastCheckedAt || now().getTime() - lastCheckedAt.getTime() >= REFRESH_INTERVAL_MS;
    try {
      const subscription = await repository.getSubscription(workspaceId);
      if (subscription && isLiveSubscriptionStatus(subscription.status) && due(subscription.lastCheckedAt)) {
        if (subscription.unconfirmedAction) await settleUnconfirmed(subscription);
        await sync.check(subscription.providerSubscriptionId, now);
      }
      for (const checkout of await repository.getOpenCheckouts(workspaceId)) {
        if (!due(checkout.lastCheckedAt)) continue;
        await repository.markCheckoutChecked(checkout.id, now());
        await sync.check(checkout.providerSubscriptionId, now);
      }
    } catch (error) {
      // The regular check asks again; what is stored is still worth showing.
      if (!(error instanceof RazorpayError)) throw error;
    }
    return getBillingView(workspaceId, role);
  }

  async function liveSubscription(workspaceId: string): Promise<OwnerSubscription | null> {
    const subscription = await repository.getSubscription(workspaceId);
    return subscription && isLiveSubscriptionStatus(subscription.status) ? subscription : null;
  }

  /** Stores how a subscription stands at Razorpay now. Null when Razorpay does not know it; without an answer nothing goes on. */
  async function askRazorpay(subscriptionId: string) {
    try {
      return await sync.check(subscriptionId, now);
    } catch (error) {
      if (refusalOf(error) === "not_found") return null;
      throw nothingChanged(error);
    }
  }

  /** Closes a checkout nobody paid, so an old tab cannot start a second subscription. */
  async function closeUnpaidCheckout(checkout: Pick<OpenCheckout, "id" | "providerSubscriptionId">): Promise<void> {
    const askedAt = now();
    try {
      const closed = await provider.cancelSubscription(checkout.providerSubscriptionId, { atCycleEnd: false });
      if (closed.paidCount) {
        await sync.record(closed, askedAt);
        throw new BillingServiceError("payment_processing");
      }
    } catch (error) {
      if (error instanceof BillingServiceError) throw error;
      const failure = failureOf(error);
      if (failure !== "refused") throw failure === "unconfirmed" ? new BillingServiceError("provider_unavailable") : nothingChanged(error);
      const refusal = refusalOf(error);
      if (refusal !== "already_ended" && refusal !== "not_found") {
        // Whatever the reason, the customer must be able to go on. If it is paid after all, the payment counts, or the owner hears of it.
        logger.warn("Razorpay did not end an unpaid checkout, so it is closed in Linkar only", { checkoutId: checkout.id, subscriptionId: checkout.providerSubscriptionId, refusal });
      }
    }
    await repository.closeCheckout(checkout.id, now());
  }

  /**
   * Razorpay keeps a checkout payable, also in an old tab. Every one that is
   * still open is paid, picked up again or closed; while that is not certain,
   * nothing goes on. Returns the one to pick up again for the wanted plan, if any.
   */
  async function settleOpenCheckouts(workspaceId: string, providerPlanId?: string): Promise<OpenCheckout | null> {
    let reusable: OpenCheckout | null = null;
    for (const checkout of await repository.getOpenCheckouts(workspaceId)) {
      const answer = await askRazorpay(checkout.providerSubscriptionId);
      if (!answer) {
        // Razorpay signed a payment for it, so it is not for this answer to say that there is none.
        if (isBeingConfirmed(checkout, now())) throw new BillingServiceError("payment_processing");
        await repository.closeCheckout(checkout.id, now());
        continue;
      }
      const { subscription, applied } = answer;
      // It counts now, is over, or was paid beside another one: the check has seen to it.
      if (applied?.outcome === "applied" || SETTLED_BY_CHECK.has(subscription.status)) continue;
      // eMandate: signed today, and Razorpay confirms the payment a day later. The browser's report of it can get lost.
      const signed = subscription.status === "authenticated" && !checkout.verifiedAt && now().getTime() - checkout.createdAt.getTime() < FIRST_PAYMENT_MS;
      const onItsWay = applied?.problem !== PAYMENT_NOT_RECEIVED && (signed || isBeingConfirmed(checkout, now()));
      if (subscription.paidCount || onItsWay) throw new BillingServiceError("payment_processing");
      const payable = subscription.status === "created" && !checkout.verifiedAt && checkout.expiresAt.getTime() - now().getTime() >= PAYABLE_FOR_MS;
      if (!reusable && payable && subscription.planId === providerPlanId) reusable = checkout;
      else await closeUnpaidCheckout(checkout);
    }
    return reusable;
  }

  /** Before anything is sold: no other subscription may be running, and no other checkout may still be paid. */
  async function settleEarlierCheckouts(workspaceId: string, providerPlanId: string): Promise<OpenCheckout | null> {
    const current = await liveSubscription(workspaceId);
    // The webhook that says it ended may be late, so ask before refusing.
    if (current) {
      await askRazorpay(current.providerSubscriptionId);
      if (await liveSubscription(workspaceId)) throw new BillingServiceError("subscription_exists");
    }
    const reusable = await settleOpenCheckouts(workspaceId, providerPlanId);
    if (await liveSubscription(workspaceId)) throw new BillingServiceError("subscription_exists");
    return reusable;
  }

  /** Before a workspace is closed: nothing can be paid for it any more, and what was paid a moment ago counts. */
  async function closeOpenCheckouts(workspaceId: string): Promise<void> {
    if (!(await repository.getOpenCheckouts(workspaceId)).length) return;
    configuredCredentials();
    await settleOpenCheckouts(workspaceId);
  }

  async function createCheckout(workspaceId: string, plan: BillingPlanKey, interval: BillingInterval, context?: BillingMutationContext) {
    return audited(context, "billing.checkout.create", { plan, interval }, async () => {
      const { keyId } = configuredCredentials();
      const providerPlanId = await offeredPlan(plan, interval);
      const open = await settleEarlierCheckouts(workspaceId, providerPlanId);
      if (open) return { status: "ready" as const, keyId, subscriptionId: open.providerSubscriptionId, attemptId: open.id };
      const expiresAt = new Date(now().getTime() + CHECKOUT_LIFETIME_MS);
      const claim = await repository.claimCheckout({ workspaceId, planId: `plan_${plan}`, interval, now: now(), expiresAt });
      if (claim.kind === "subscription_exists") throw new BillingServiceError("subscription_exists");
      if (claim.kind === "processing") return { status: "processing" as const, attemptId: claim.attemptId };
      let subscription: { id: string; status: string };
      try {
        subscription = await provider.createSubscription({
          planId: providerPlanId, totalCount: TOTAL_PAYMENTS[interval], workspaceId, attemptId: claim.attemptId, expireBy: expiresAt,
        });
      } catch (error) {
        // Even if Razorpay did create it, nobody was given its id, so nobody can pay it.
        const failure = failureOf(error) === "refused" ? "provider_refused" : "provider_unavailable";
        await repository.markCheckoutFailed(claim.attemptId, failure, now());
        throw new BillingServiceError(failure);
      }
      await repository.markCheckoutReady(claim.attemptId, { providerSubscriptionId: subscription.id, providerPlanId });
      return { status: "ready" as const, keyId, subscriptionId: subscription.id, attemptId: claim.attemptId };
    }, (result) => ({ plan, interval, state: result.status, providerSubscriptionId: "subscriptionId" in result ? result.subscriptionId : undefined }));
  }

  /** The browser reports a payment. From the signature on it is real, so nothing after that may read as a failure. */
  async function verifyCheckout(workspaceId: string, input: { paymentId: string; subscriptionId: string; signature: string }) {
    const { keySecret } = configuredCredentials();
    if (!verifyCheckoutSignature({ ...input, secret: keySecret })) throw new BillingServiceError("invalid_checkout_signature");
    const known = await repository.recordCheckoutPayment({
      workspaceId, providerSubscriptionId: input.subscriptionId, paymentId: input.paymentId, now: now(),
    });
    if (!known) throw new BillingServiceError("subscription_conflict");
    try {
      await sync.check(input.subscriptionId, now);
    } catch (error) {
      logger.warn("A reported payment is not confirmed yet; the regular check asks again", {
        workspaceId, subscriptionId: input.subscriptionId, error: error instanceof Error ? error.message : String(error),
      });
    }
    const subscription = await repository.getSubscription(workspaceId).catch(() => null);
    const active = subscription?.providerSubscriptionId === input.subscriptionId && subscription.status === "ACTIVE";
    return { status: active ? "active" as const : "processing" as const };
  }

  /**
   * A page can be hours old, and another device or a renewal may have changed
   * things since. Whoever agrees there agrees to what it says, so when that is
   * no longer so, nothing is changed, charged or ended.
   */
  function assertStillAsShown(subscription: OwnerSubscription, shown: ShownSubscription): void {
    const { standing, planId, interval, paidThroughAt } = shownSubscription(subscriptionView(subscription));
    const same = standing === shown.standing && planId === shown.planId && interval === shown.interval && paidThroughAt === shown.paidThroughAt;
    if (!same) throw new BillingServiceError("view_outdated");
  }

  /** An active subscription that can still be changed. */
  async function changeableSubscription(workspaceId: string, shown?: ShownSubscription): Promise<OwnerSubscription> {
    const subscription = await repository.getSubscription(workspaceId);
    if (subscription && shown) assertStillAsShown(subscription, shown);
    if (!subscription || subscription.status !== "ACTIVE") throw new BillingServiceError("subscription_conflict");
    if (subscription.cancelAtPeriodEnd) throw new BillingServiceError("subscription_ending");
    return subscription;
  }

  const noChange: SubscriptionIntent = { pendingPlanId: null, pendingInterval: null, unconfirmedAction: null, unconfirmedAt: null };

  function startsAt(subscription: OwnerSubscription): { startsAt?: string } {
    return subscription.currentPeriodEnd ? { startsAt: subscription.currentPeriodEnd.toISOString() } : {};
  }

  /** Whether an upgrade is paid for and in force, or a scheduled change is on Razorpay's books. */
  async function planChangeArrived(subscription: OwnerSubscription, action: "change_now" | "change_later", wantedProviderPlanId: string): Promise<boolean> {
    if (action === "change_later") {
      const scheduled = await provider.fetchScheduledChange(subscription.providerSubscriptionId);
      if (scheduled?.planId !== wantedProviderPlanId) return false;
      await repository.recordIntent(subscription.id, { unconfirmedAction: null, unconfirmedAt: null });
      return true;
    }
    await sync.check(subscription.providerSubscriptionId, now);
    const stored = await repository.getSubscription(subscription.workspaceId);
    return stored?.providerPlanId === wantedProviderPlanId;
  }

  async function changePlan(workspaceId: string, plan: BillingPlanKey, interval: BillingInterval, agreed: AgreedChange, context?: BillingMutationContext): Promise<PlanChangeOutcome> {
    return audited(context, "billing.plan.change", { plan, interval }, async () => {
      configuredCredentials();
      const subscription = await changeableSubscription(workspaceId, agreed.shown);
      const currentPlan = planKeyOf(subscription.planId);
      if (!currentPlan) throw new BillingServiceError("subscription_conflict");
      const current = { plan: currentPlan, interval: subscription.interval };
      if (current.plan === plan && current.interval === interval) {
        if (!subscription.pendingPlanId) throw new BillingServiceError("same_plan");
        await dropScheduledChange(subscription);
        return { status: "kept" as const };
      }
      const providerPlanId = await offeredPlan(plan, interval);
      const { when } = planChange({
        ...current, pricePaise: razorpayPlanPrice(subscription.providerPlanId, dependencies.env),
        periodStart: subscription.currentPeriodStart, periodEnd: subscription.currentPeriodEnd,
      }, { plan, interval }, now());
      // The page said whether anything is charged today.
      if (when !== agreed.when) throw new BillingServiceError("view_outdated");
      let remaining: number | undefined;
      if (current.interval !== interval) {
        try {
          remaining = remainingPayments(current.interval, interval, (await provider.fetchSubscription(subscription.providerSubscriptionId)).remainingCount);
        } catch (error) {
          throw nothingChanged(error);
        }
      }
      if (subscription.pendingPlanId) await dropScheduledChange(subscription);
      const action = when === "now" ? "change_now" : "change_later";
      // Written down first: if the answer is lost, the regular check finds out what became of it.
      await repository.recordIntent(subscription.id, { pendingPlanId: `plan_${plan}`, pendingInterval: interval, unconfirmedAction: action, unconfirmedAt: now() });
      try {
        await provider.updateSubscription({ subscriptionId: subscription.providerSubscriptionId, planId: providerPlanId, when, remainingCount: remaining });
      } catch (error) {
        const failure = failureOf(error);
        if (failure !== "unconfirmed") {
          await repository.recordIntent(subscription.id, noChange);
          throw failure === "refused" ? new BillingServiceError("change_refused") : nothingChanged(error);
        }
        const arrived = await planChangeArrived(subscription, action, providerPlanId).catch(() => false);
        if (!arrived) return { status: "confirming" as const };
        return when === "now" ? { status: "changed" as const } : { status: "scheduled" as const, ...startsAt(subscription) };
      }
      if (when === "cycle_end") {
        await repository.recordIntent(subscription.id, { unconfirmedAction: null, unconfirmedAt: null });
        return { status: "scheduled" as const, ...startsAt(subscription) };
      }
      const arrived = await planChangeArrived(subscription, action, providerPlanId).catch(() => false);
      return { status: arrived ? "changed" as const : "confirming" as const };
    }, (result) => ({ plan, interval, state: result.status }));
  }

  async function dropScheduledChange(subscription: OwnerSubscription): Promise<void> {
    try {
      await provider.cancelScheduledChange(subscription.providerSubscriptionId);
    } catch (error) {
      if (refusalOf(error) !== "no_scheduled_change") {
        if (failureOf(error) !== "unconfirmed") throw nothingChanged(error);
        const scheduled = await provider.fetchScheduledChange(subscription.providerSubscriptionId).catch(() => undefined);
        if (scheduled !== null) throw new BillingServiceError("not_confirmed");
      }
    }
    await repository.recordIntent(subscription.id, noChange);
  }

  async function undoPlanChange(workspaceId: string, context?: BillingMutationContext) {
    return audited(context, "billing.plan.change.undo", {}, async () => {
      configuredCredentials();
      const subscription = await changeableSubscription(workspaceId);
      if (subscription.pendingPlanId) await dropScheduledChange(subscription);
      return { status: "kept" as const };
    }, (result) => ({ state: result.status }));
  }

  /**
   * Stops the renewals. A paid period runs to its end; a subscription whose
   * payment failed has none, so that one ends at once and whatever was paid
   * for stays usable.
   */
  async function cancelRenewal(workspaceId: string, context?: BillingMutationContext): Promise<{ status: "scheduled" | "ended" | "confirming" }> {
    return audited(context, "billing.subscription.cancel", {}, async () => {
      configuredCredentials();
      const subscription = await repository.getSubscription(workspaceId);
      if (!subscription) throw new BillingServiceError("subscription_conflict");
      if (!isLiveSubscriptionStatus(subscription.status)) return { status: "ended" as const };
      if (subscription.cancelAtPeriodEnd && subscription.unconfirmedAction !== "cancel") return { status: "scheduled" as const };
      return stopRenewal(subscription, subscription.status === "ACTIVE");
    }, (result) => ({ state: result.status }));
  }

  async function stopRenewal(subscription: OwnerSubscription, atCycleEnd: boolean): Promise<{ status: "scheduled" | "ended" | "confirming" }> {
    const before: SubscriptionIntent = {
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd, unconfirmedAction: subscription.unconfirmedAction, unconfirmedAt: subscription.unconfirmedAt,
    };
    const confirmed: SubscriptionIntent = { cancelAtPeriodEnd: true, ...noChange };
    await repository.recordIntent(subscription.id, {
      ...(atCycleEnd ? { cancelAtPeriodEnd: true } : {}), unconfirmedAction: "cancel",
      unconfirmedAt: subscription.unconfirmedAction === "cancel" ? subscription.unconfirmedAt : now(),
    });
    for (let attempt = 1; ; attempt += 1) {
      const askedAt = now();
      try {
        const answer = await provider.cancelSubscription(subscription.providerSubscriptionId, { atCycleEnd });
        await repository.recordIntent(subscription.id, confirmed);
        await sync.record(answer, askedAt, now());
        return { status: isLiveSubscriptionStatus((await repository.getSubscription(subscription.workspaceId))?.status ?? "CANCELLED") ? "scheduled" : "ended" };
      } catch (error) {
        const failure = failureOf(error);
        const refusal = refusalOf(error);
        if (refusal === "already_ended" || refusal === "not_found") {
          await sync.check(subscription.providerSubscriptionId, now).catch(() => null);
          return { status: "ended" };
        }
        // Its last payment is made: it ends by itself after this period.
        if (refusal === "final_cycle") {
          await repository.recordIntent(subscription.id, confirmed);
          return { status: "scheduled" };
        }
        if (refusal === "no_billing_cycle" && atCycleEnd) {
          await repository.recordIntent(subscription.id, before);
          return stopRenewal(subscription, false);
        }
        // Asking to stop twice does no harm, so ask once more before giving up on an answer.
        if (failure === "unconfirmed" && attempt === 1) continue;
        if (failure === "unconfirmed") return { status: "confirming" };
        await repository.recordIntent(subscription.id, before);
        throw nothingChanged(error);
      }
    }
  }

  /** Finds out what became of a request whose answer was lost, and asks again where that is safe. */
  async function settleUnconfirmed(subscription: OwnerSubscription): Promise<void> {
    const { unconfirmedAction, unconfirmedAt, pendingPlanId, pendingInterval } = subscription;
    if (unconfirmedAction === "cancel") {
      await stopRenewal(subscription, subscription.status === "ACTIVE");
      return;
    }
    if (unconfirmedAction !== "change_now" && unconfirmedAction !== "change_later") return;
    const plan = pendingPlanId && planKeyOf(pendingPlanId);
    const wanted = plan && pendingInterval && dependencies.env.razorpay.planIds[plan][pendingInterval];
    const arrived = wanted && await planChangeArrived(subscription, unconfirmedAction, wanted).catch((error: unknown) => {
      // Only an outage leaves it open: a refusal does not show the change either.
      if (failureOf(error) !== "refused") throw error;
      return false;
    });
    if (arrived) return;
    if (!unconfirmedAt || now().getTime() - unconfirmedAt.getTime() >= CHANGE_CONFIRMATION_MS) await repository.recordIntent(subscription.id, noChange);
  }

  /**
   * For a subscription Razorpay does not change (UPI, eMandate), or one that is
   * stuck on a failed payment: end it now and start the wanted plan today.
   */
  async function startOver(workspaceId: string, plan: BillingPlanKey, interval: BillingInterval, shown: ShownSubscription, context?: BillingMutationContext) {
    configuredCredentials();
    await offeredPlan(plan, interval);
    const current = await liveSubscription(workspaceId);
    // Ending can't be undone, and the news that a payment went through after all may be late.
    if (current) await askRazorpay(current.providerSubscriptionId);
    const subscription = await liveSubscription(workspaceId);
    if (subscription) {
      assertStillAsShown(subscription, shown);
      const { status } = await audited(context, "billing.subscription.cancel", { plan, interval, startOver: true },
        () => stopRenewal(subscription, false), (result) => ({ state: result.status }));
      if (status !== "ended") throw new BillingServiceError("not_confirmed");
    }
    return createCheckout(workspaceId, plan, interval, context ? { ...context, requestId: `${context.requestId}_checkout` } : undefined);
  }

  /** Razorpay's own page for an open amount: pay it, or change the card or bank. */
  async function getPaymentPage(workspaceId: string): Promise<string | null> {
    configuredCredentials();
    const subscription = await repository.getSubscription(workspaceId);
    if (!subscription || !isLiveSubscriptionStatus(subscription.status)) return null;
    const { shortUrl } = await provider.fetchSubscription(subscription.providerSubscriptionId).catch((error: unknown) => { throw nothingChanged(error); });
    if (!shortUrl) return null;
    const { protocol, hostname } = new URL(shortUrl);
    return protocol === "https:" && (hostname === "rzp.io" || hostname === "razorpay.com" || hostname.endsWith(".razorpay.com")) ? shortUrl : null;
  }

  return {
    getBillingView, refreshBilling, createCheckout, verifyCheckout, changePlan, undoPlanChange, cancelRenewal, startOver, getPaymentPage, settleUnconfirmed,
    closeUnpaidCheckout, closeOpenCheckouts,
  };
}

export type BillingService = ReturnType<typeof createBillingService>;

export function createRazorpayClient(env: Pick<ServerEnv, "razorpay" | "providerRequestTimeoutMs">): RazorpayClient {
  return new RazorpayClient({
    keyId: env.razorpay.keyId ?? "",
    keySecret: env.razorpay.keySecret ?? "",
    timeoutMs: env.providerRequestTimeoutMs,
  });
}

let productionService: BillingService | undefined;

export function getBillingService(): BillingService {
  if (productionService) return productionService;
  const env = getServerEnv();
  const provider = createRazorpayClient(env);
  productionService = createBillingService({
    repository: createPrismaBillingRepository(),
    provider,
    sync: createBillingSync({ client: prisma, provider, env, invalidate: (workspaceId) => getEntitlementService().invalidateWorkspace(workspaceId) }),
    env,
    getEntitlements: (workspaceId) => getEntitlementService().getEffectiveEntitlements(workspaceId),
    audit: appendAdminAuditEvent,
  });
  return productionService;
}
