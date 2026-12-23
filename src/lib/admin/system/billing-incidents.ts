import "server-only";

import type { PrismaClient } from "@prisma/client";

import type { BillingProblem } from "@/src/lib/billing/apply-subscription";
import { UNKNOWN_AT_RAZORPAY } from "@/src/lib/billing/subscription-status";
import { logger } from "@/src/lib/logger";
import { prisma } from "@/src/lib/prisma";
import { billingDay, paymentProblemText, UNKNOWN_SUBSCRIPTION } from "../billing-words";
import { BILLING_PROBLEM_AGE_MS, openPaymentProblems } from "../workspace-billing";
import { reconcileSystemIncidents, type SystemIncidentCandidate } from "./incidents";

type BillingTables = Pick<PrismaClient, "billingCheckoutAttempt" | "billingWebhookEvent" | "billingSubscription">;

const HOUR_MS = 60 * 60 * 1_000;
/** One incident each, so that every new one is announced; more than this at once is one cause, not many. */
const AT_MOST = 20;

const PAYMENT = "billing:payment:";
const UNCONFIRMED = "billing:unconfirmed:";
const SILENT = "billing:webhooks:silent";
const UNKNOWN = "billing:subscriptions:unknown";

function incident(fingerprint: string, severity: SystemIncidentCandidate["severity"], title: string, detail: string): SystemIncidentCandidate {
  return { fingerprint, source: "billing", title: title.slice(0, 160), detail: detail.slice(0, 300), severity };
}

/** The severity and the title of a payment problem of a known workspace. */
function paymentIncident(code: BillingProblem, workspace: string): [SystemIncidentCandidate["severity"], string] {
  switch (code) {
    case "payment_not_received": return ["WARNING", `The first payment of ${workspace} has not arrived`];
    case "charged_after_cancel": return ["CRITICAL", `${workspace} was charged after cancelling`];
    default: return ["CRITICAL", `${workspace} was charged twice`];
  }
}

/** What the billing tables know and a health check cannot see: money that needs the owner, and notices that stopped coming. */
export async function loadBillingIncidents(now: Date, client: BillingTables = prisma): Promise<SystemIncidentCandidate[]> {
  const [known, unknown, unconfirmed, notAtRazorpay, silentSince] = await Promise.all([
    client.billingCheckoutAttempt.findMany({
      where: { providerSubscriptionId: { not: null }, ...openPaymentProblems(now) },
      select: { providerSubscriptionId: true, failureCode: true, workspace: { select: { name: true } } }, orderBy: { updatedAt: "desc" }, take: AT_MOST,
    }),
    client.billingWebhookEvent.findMany({
      where: { failureCode: "paid_unknown_workspace" satisfies BillingProblem, entityId: { not: null }, receivedAt: { gte: new Date(now.getTime() - BILLING_PROBLEM_AGE_MS), lte: now } },
      distinct: ["entityId"], select: { entityId: true }, orderBy: { receivedAt: "desc" }, take: AT_MOST,
    }),
    client.billingSubscription.findMany({
      where: { unconfirmedAction: { not: null }, unconfirmedAt: { lte: new Date(now.getTime() - HOUR_MS) } },
      select: { id: true, unconfirmedAction: true, unconfirmedAt: true, workspace: { select: { name: true } } }, orderBy: { unconfirmedAt: "desc" }, take: AT_MOST,
    }),
    client.billingSubscription.findMany({
      where: { providerStatus: UNKNOWN_AT_RAZORPAY, status: "ACTIVE", cancelAtPeriodEnd: false },
      select: { workspace: { select: { name: true } } }, orderBy: { createdAt: "asc" }, take: 3,
    }),
    noticesMissingSince(client, now),
  ]);
  return [
    ...known.map(({ providerSubscriptionId, failureCode, workspace }) => {
      const code = failureCode as BillingProblem;
      return incident(`${PAYMENT}${providerSubscriptionId}`, ...paymentIncident(code, workspace.name), paymentProblemText(code, providerSubscriptionId!));
    }),
    ...unknown.map(({ entityId }) => incident(`${PAYMENT}${entityId}`, "CRITICAL", "Razorpay charged for a workspace that does not exist", paymentProblemText("paid_unknown_workspace", entityId!))),
    ...unconfirmed.map(({ id, unconfirmedAction, unconfirmedAt, workspace }) => incident(
      `${UNCONFIRMED}${id}`, "WARNING", `Razorpay has not confirmed a ${unconfirmedAction === "cancel" ? "cancellation" : "plan change"} of ${workspace.name}`,
      `It was asked for on ${billingDay(unconfirmedAt!.toISOString())}. Linkar keeps asking. Open the workspace and use “Check with Razorpay”, or look the subscription up in the Razorpay dashboard.`,
    )),
    // One for all of them: there is mostly one cause, the keys.
    ...(notAtRazorpay.length ? [incident(UNKNOWN, "WARNING", `Razorpay does not know the ${subscriptionsOf(notAtRazorpay.map(({ workspace }) => workspace.name))}`, UNKNOWN_SUBSCRIPTION)] : []),
    ...(silentSince ? [incident(
      SILENT, "WARNING", "Razorpay’s notices do not arrive",
      `Razorpay took a payment on ${billingDay(silentSince.toISOString())}, and no notice has reached Linkar since. Linkar asks Razorpay itself meanwhile, so customers keep their plans. Check in the Razorpay dashboard that the webhook is switched on.`,
    )] : []),
  ];
}

/** "subscriptions of Bloom, Casa and others" */
function subscriptionsOf([first, second, third]: string[]): string {
  return second ? `subscriptions of ${third ? `${first}, ${second} and others` : `${first} and ${second}`}` : `subscription of ${first}`;
}

/**
 * Razorpay sends a notice about every payment. When Linkar found out about one
 * by asking, and nothing at all has come in since, the notices do not arrive.
 * While nobody pays there is nothing to hear, so silence alone says nothing.
 */
async function noticesMissingSince(client: BillingTables, now: Date): Promise<Date | null> {
  const lately = { gte: new Date(now.getTime() - BILLING_PROBLEM_AGE_MS), lte: new Date(now.getTime() - HOUR_MS) };
  const [bought, renewed, notice] = await Promise.all([
    client.billingCheckoutAttempt.findFirst({ where: { state: "VERIFIED", settledAt: lately }, orderBy: { settledAt: "desc" }, select: { settledAt: true } }),
    client.billingSubscription.findFirst({
      where: { status: "ACTIVE", currentPeriodStart: lately, paidThroughAt: { gt: now }, lastCheckedAt: { lte: lately.lte } },
      orderBy: { currentPeriodStart: "desc" }, select: { currentPeriodStart: true },
    }),
    client.billingWebhookEvent.findFirst({ orderBy: { receivedAt: "desc" }, select: { receivedAt: true } }),
  ]);
  const paidAt = Math.max(bought?.settledAt?.getTime() ?? 0, renewed?.currentPeriodStart?.getTime() ?? 0);
  return paidAt && (notice?.receivedAt.getTime() ?? 0) < paidAt - HOUR_MS ? new Date(paidAt) : null;
}

/** The monitor's incidents with those of the billing tables. While these can't be read, their open incidents stay as they are. */
export const reconcileWithBilling: typeof reconcileSystemIncidents = async (candidates, repository, now = new Date(), unobserved = new Set()) => {
  const billing = await loadBillingIncidents(now).catch((error: unknown) => {
    logger.error("Billing incidents could not be checked", { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  if (billing) return reconcileSystemIncidents([...candidates, ...billing], repository, now, unobserved);
  const open = (await repository.listActive()).map(({ fingerprint }) => fingerprint).filter((fingerprint) => [PAYMENT, UNCONFIRMED, SILENT, UNKNOWN].some((prefix) => fingerprint.startsWith(prefix)));
  return reconcileSystemIncidents(candidates, repository, now, new Set([...unobserved, ...open]));
};
