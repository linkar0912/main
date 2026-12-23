import "server-only";

import { BILLING_PROBLEMS, type BillingProblem } from "@/src/lib/billing/apply-subscription";
import { sweepLapsedBillingEntitlements } from "@/src/lib/billing/expiry-sweep";
import { reconcileProductionBilling } from "@/src/lib/billing/reconcile";
import { BillingServiceError, getBillingService, type BillingErrorCode } from "@/src/lib/billing/service";
import { prisma } from "@/src/lib/prisma";
import { loadBillingSummary } from "./billing-summary";
import type { AdminBillingSummary } from "./billing-words";
import { AdminWorkspaceError } from "./workspace-service";

/** What the console shows about a workspace's payments. */
export type WorkspaceBilling = {
  subscription: AdminBillingSummary | null;
  /** Money Razorpay took that Linkar cannot act on by itself, or never got. */
  problems: Array<{ code: BillingProblem; subscriptionId: string; at: string }>;
};

/** `scheduled`: it ends with the paid period. `ended`: at once. `confirming`: Razorpay's answer was lost and Linkar keeps asking. */
export type RenewalStop = "scheduled" | "ended" | "confirming";

/** A refund and an ended subscription are the operator's to arrange; a week later it is no longer news. */
export const BILLING_PROBLEM_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

/** Payments of known customers that need the operator: until they are over, or a week after a charge that came after cancelling. */
export function openPaymentProblems(now: Date) {
  return {
    OR: [
      { settledAt: null, failureCode: { in: [...BILLING_PROBLEMS] } },
      { failureCode: "charged_after_cancel" satisfies BillingProblem, updatedAt: { gte: new Date(now.getTime() - BILLING_PROBLEM_AGE_MS) } },
    ],
  };
}

export async function loadWorkspaceBilling(workspaceId: string, now = new Date()): Promise<WorkspaceBilling> {
  const [subscription, problems] = await Promise.all([
    loadBillingSummary(prisma, workspaceId),
    prisma.billingCheckoutAttempt.findMany({
      where: { workspaceId, providerSubscriptionId: { not: null }, ...openPaymentProblems(now) },
      select: { providerSubscriptionId: true, failureCode: true, updatedAt: true }, orderBy: { updatedAt: "desc" }, take: 10,
    }),
  ]);
  return {
    subscription,
    problems: problems.map((problem) => ({ code: problem.failureCode as BillingProblem, subscriptionId: problem.providerSubscriptionId!, at: problem.updatedAt.toISOString() })),
  };
}

const REFUSALS: Partial<Record<BillingErrorCode, { status: number; message: string }>> = {
  billing_not_configured: { status: 503, message: "Razorpay’s keys are not set on the web server, so nothing was changed." },
  provider_unavailable: { status: 502, message: "Razorpay could not be reached, so nothing was changed. Try again in a few minutes." },
  provider_busy: { status: 409, message: "Razorpay is still busy with this subscription, so nothing was changed. Try again in a minute." },
  provider_refused: { status: 409, message: "Razorpay refused to stop this subscription, so nothing was changed. Cancel it in the Razorpay dashboard." },
  subscription_conflict: { status: 409, message: "This workspace has no subscription." },
};

function forOperator(error: unknown): unknown {
  const refusal = error instanceof BillingServiceError ? REFUSALS[error.code] : undefined;
  return refusal ? new AdminWorkspaceError(refusal.status, (error as BillingServiceError).code, refusal.message) : error;
}

/** Ends the subscription after the paid period, as the customer's own Cancel button does. */
export async function stopWorkspaceRenewal(workspaceId: string): Promise<RenewalStop> {
  try {
    return (await getBillingService().cancelRenewal(workspaceId)).status;
  } catch (error) {
    throw forOperator(error);
  }
}

/** Asks Razorpay about everything this workspace has there, without waiting for the regular check. */
export async function checkWorkspaceBilling(workspaceId: string): Promise<WorkspaceBilling & { changed: number }> {
  const result = await reconcileProductionBilling({ workspaceId, force: true });
  if (!result) throw forOperator(new BillingServiceError("billing_not_configured"));
  if (result.unavailable) throw new AdminWorkspaceError(502, "provider_unavailable", "Razorpay could not be reached. What you see here is from the last check. Try again in a few minutes.");
  const { downgraded } = await sweepLapsedBillingEntitlements({ workspaceId });
  return { ...await loadWorkspaceBilling(workspaceId), changed: result.changed + downgraded };
}

/**
 * A suspended customer can't open Billing any more, so the operator decides
 * what happens to a plan that renews. The renewal stops first: when Razorpay
 * does not go along, nothing is suspended either, and the operator can choose
 * again.
 */
export async function settleRenewalBeforeSuspending(workspaceId: string, stopRenewal: boolean | undefined): Promise<RenewalStop | "left_running" | undefined> {
  const subscription = await loadBillingSummary(prisma, workspaceId);
  if (!subscription?.live || subscription.cancelAtPeriodEnd) return undefined;
  if (stopRenewal === undefined) {
    throw new AdminWorkspaceError(409, "billing_choice_required", "This customer has a subscription at Razorpay that goes on. Reload the page, then choose whether to stop it.");
  }
  return stopRenewal ? stopWorkspaceRenewal(workspaceId) : "left_running";
}
