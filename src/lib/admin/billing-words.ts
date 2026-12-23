import type { StatusTone } from "@/src/components/ui/status-badge";
import type { BillingProblem } from "@/src/lib/billing/apply-subscription";
import { formatBillingDate, formatRupees, subscriptionStanding } from "@/src/lib/billing/subscription-words";

/** What the owner console says about a customer's payments. Plain data in, plain words out: it runs on both sides. */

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
  /** The plan it changes to after the paid period. */
  nextPlanName: string | null;
  paymentMethod: string | null;
  /** Asked of Razorpay, and its answer was lost: `cancel`, `change_now` or `change_later`. */
  unconfirmedAction: string | null;
  lastCheckedAt: string | null;
  /** Razorpay says it has no such subscription. The plan stays on until somebody decides. */
  unknown?: boolean;
};

/** Razorpay's billing days are Indian ones, wherever the server or the reader is. */
export function billingDay(value: string): string {
  return formatBillingDate(value, "Asia/Kolkata");
}

/** "Growth, ₹499 a month" */
export function billedPlan({ planName, pricePaise, interval }: AdminBillingSummary): string {
  return `${planName}${pricePaise === null ? "" : `, ${formatRupees(pricePaise)} a ${interval === "ANNUAL" ? "year" : "month"}`}`;
}

/** "Growth, ₹499 a month, next payment on 4 Nov 2026" */
export function describeBilling(billing: AdminBillingSummary): string {
  const { nextPaymentAt, paidThroughAt } = billing;
  if (billing.unknown) return `${billedPlan(billing)}, not known to Razorpay`;
  const happens = {
    running: nextPaymentAt ? `next payment on ${billingDay(nextPaymentAt)}` : "renews by itself",
    ending: `cancelled${paidThroughAt ? `, paid until ${billingDay(paidThroughAt)}` : ""}`,
    starting: "waiting for the first payment",
    payment_failed: "the last payment failed",
    paused: "paused at Razorpay",
    ended: "ended",
  }[subscriptionStanding(billing)];
  return `${billedPlan(billing)}, ${happens}`;
}

/** Wrong keys give the same answer as a subscription that was never there, so both are named. */
export const UNKNOWN_SUBSCRIPTION = "Linkar can’t tell whether it is still paid, so the plan stays on. Check that the server has the right Razorpay keys. "
  + "If it was a test purchase or belongs to another Razorpay account, choose “Stop the subscription” on the workspace’s page.";

export function billingStatus(billing: AdminBillingSummary): { tone: StatusTone; label: string } {
  if (billing.unknown) return { tone: "warning", label: "Not known to Razorpay" };
  switch (subscriptionStanding(billing)) {
    case "running": return { tone: "success", label: "Active" };
    case "ending": return { tone: "neutral", label: billing.paidThroughAt ? `Ends on ${billingDay(billing.paidThroughAt)}` : "Ends with the paid period" };
    case "starting": return { tone: "neutral", label: "Waiting for the first payment" };
    case "payment_failed": return { tone: "danger", label: "Last payment failed" };
    case "paused": return { tone: "warning", label: "Paused at Razorpay" };
    default: return { tone: "neutral", label: "Ended" };
  }
}

const METHODS: Record<string, string> = { card: "Card", upi: "UPI", emandate: "eMandate", nach: "NACH mandate" };

export function paymentMethodName(method: string | null): string {
  return method ? METHODS[method] ?? method : "Not known yet";
}

/** What is left to do about money that arrived and that Linkar cannot act on by itself, or that never came. */
export function paymentProblemText(code: BillingProblem, subscriptionId: string): string {
  switch (code) {
    case "paid_second_subscription": return `Razorpay charged a second subscription, ${subscriptionId}, on top of the one in use. Cancel and refund it in the Razorpay dashboard.`;
    case "charged_after_cancel": return `Razorpay charged ${subscriptionId} after the customer had cancelled it. Linkar has asked again to stop it. Refund the payment in the Razorpay dashboard.`;
    case "payment_not_received": return `Razorpay has not received the first payment for ${subscriptionId}, often because the debit of a bank mandate failed. Its plan has not started, and the customer can choose a plan again in Billing. If nothing comes, Linkar ends the subscription at Razorpay in about a week.`;
    default: return `Razorpay charged ${subscriptionId}, which belongs to no workspace. Cancel and refund it in the Razorpay dashboard.`;
  }
}
