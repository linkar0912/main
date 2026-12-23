import type { BillingSubscriptionView, BillingView } from "@/src/lib/client/workspace-data";
import { BILLING_PLANS, catalogPrice } from "./catalog";
import { planChange, type PlanChoice } from "./plan-change";
import type { BillingInterval, BillingPlanKey } from "./types";

/** What the Billing page says about a subscription: every amount, date and consequence a customer agrees to. */

export function formatRupees(paise: number): string {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(paise / 100);
}

/** In the reader's own time zone; a server names one. */
export function formatBillingDate(value: string, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone }).format(new Date(value));
}

function intervalLabel(interval: BillingInterval | undefined): string {
  return interval === "ANNUAL" ? "annual" : "monthly";
}

function priceText(paise: number, interval: BillingInterval | undefined): string {
  return `${formatRupees(paise)} a ${interval === "ANNUAL" ? "year" : "month"}`;
}

function planKey(planId: string | null | undefined): BillingPlanKey | null {
  const key = planId?.replace(/^plan_/, "");
  return key && Object.hasOwn(BILLING_PLANS, key) ? key as BillingPlanKey : null;
}

/** The plan and period the customer pays for. */
export function billedChoice(subscription: BillingSubscriptionView | null): PlanChoice | null {
  const plan = planKey(subscription?.planId);
  return plan && { plan, interval: subscription?.interval ?? "MONTHLY" };
}

function planName(subscription: BillingSubscriptionView): string {
  const plan = planKey(subscription.planId);
  return subscription.planName ?? (plan ? BILLING_PLANS[plan].name : "your current plan");
}

function pricePaise(subscription: BillingSubscriptionView): number | null {
  const billed = billedChoice(subscription);
  return subscription.pricePaise ?? (billed && catalogPrice(billed.plan, billed.interval));
}

/**
 * Where a subscription stands: `running` renews by itself; `ending` was
 * cancelled and is paid for a while longer; `starting` waits for its first
 * payment; `payment_failed` and `paused` need the customer; `ended` is over.
 */
export type SubscriptionStanding = "running" | "ending" | "starting" | "payment_failed" | "paused" | "ended";

export function subscriptionStanding({ status, cancelAtPeriodEnd }: BillingSubscriptionView): SubscriptionStanding {
  switch (status) {
    case "ACTIVE": return cancelAtPeriodEnd ? "ending" : "running";
    case "PENDING":
    case "HALTED": return "payment_failed";
    case "PAUSED": return "paused";
    case "CANCELLED":
    case "COMPLETED":
    case "EXPIRED": return "ended";
    default: return "starting";
  }
}

/**
 * The facts a question on this page is built from. They go back with the yes,
 * and the server does nothing once one of them is no longer so: whoever agreed
 * on a page that was left open agreed to something else.
 */
export type ShownSubscription = { standing: SubscriptionStanding; planId: string; interval: BillingInterval; paidThroughAt: string | null };

export function shownSubscription(subscription: BillingSubscriptionView): ShownSubscription {
  return {
    standing: subscriptionStanding(subscription), planId: subscription.planId ?? "", interval: subscription.interval ?? "MONTHLY",
    paidThroughAt: subscription.paidThroughAt ?? subscription.currentPeriodEnd ?? null,
  };
}

function isAhead(value: string | null | undefined, now: Date): value is string {
  return Boolean(value && new Date(value) > now);
}

/** "Paid features stay on until 9 Nov 2026." - or that they have ended. */
function paidFeatures(until: string | null | undefined, now: Date, timeZone?: string): string {
  if (isAhead(until, now)) return `Paid features stay on until ${formatBillingDate(until, timeZone)}.`;
  return until && new Date(until).getTime() > 0 ? `Paid features ended on ${formatBillingDate(until, timeZone)}.` : "Paid features have ended.";
}

/** Price of what is paid now, "₹499 a month"; null when nothing is charged any more or the price is not known. */
export function billedPrice(subscription: BillingSubscriptionView): string | null {
  const paise = pricePaise(subscription);
  if (paise === null || !["running", "ending"].includes(subscriptionStanding(subscription))) return null;
  return priceText(paise, subscription.interval);
}

/** The line under the subscription's status: what happens next, and when (dates as in formatBillingDate). */
export function subscriptionLine(subscription: BillingSubscriptionView, now: Date, timeZone?: string): string | null {
  const { currentPeriodEnd, paidThroughAt, accessEndsAt } = subscription;
  const paidThrough = paidThroughAt ?? currentPeriodEnd;
  switch (subscriptionStanding(subscription)) {
    case "running": {
      if (!currentPeriodEnd) return null;
      const next = planKey(subscription.pendingPlanId);
      const later = next && subscription.unconfirmedAction !== "change_now";
      const paise = later ? catalogPrice(next, subscription.pendingInterval ?? "MONTHLY") : pricePaise(subscription);
      return paise === null ? `Renews on ${formatBillingDate(currentPeriodEnd, timeZone)}` : `Next payment ${formatRupees(paise)} on ${formatBillingDate(currentPeriodEnd, timeZone)}`;
    }
    case "ending": return paidThrough ? `Ends on ${formatBillingDate(paidThrough, timeZone)}` : "Ends with the current billing period";
    case "starting": return "Starts with your first payment";
    case "ended": return paidFeatures(accessEndsAt ?? paidThrough, now, timeZone);
    default: return null;
  }
}

/** What went wrong with a payment, what it means, and what helps. Null when nothing is wrong. */
export function paymentProblem(subscription: BillingSubscriptionView, now: Date, timeZone?: string): string | null {
  const standing = subscriptionStanding(subscription);
  if (standing !== "payment_failed" && standing !== "paused") return null;
  const access = paidFeatures(subscription.accessEndsAt ?? subscription.currentPeriodEnd, now, timeZone);
  return standing === "paused"
    ? `Your subscription is paused at Razorpay, so nothing is charged. ${access} To go on, choose a plan below.`
    : `Your last payment did not go through. ${access} You can try it again or pay another way on Razorpay’s page, or choose a plan below to start again.`;
}

/** A plan change that is on its way, with whether it can still be taken back. */
export function pendingChange(subscription: BillingSubscriptionView, timeZone?: string): { message: string; canUndo: boolean } | null {
  const next = planKey(subscription.pendingPlanId);
  if (!next || subscriptionStanding(subscription) !== "running") return null;
  const name = `${BILLING_PLANS[next].name} (${intervalLabel(subscription.pendingInterval ?? undefined)})`;
  if (subscription.unconfirmedAction) {
    return { message: `Razorpay has not confirmed your switch to ${name} yet. It may have worked already, so please don’t repeat it. This page shows it as soon as it is confirmed.`, canUndo: false };
  }
  const starts = subscription.currentPeriodEnd ? `on ${formatBillingDate(subscription.currentPeriodEnd, timeZone)}` : "when your current billing cycle ends";
  return { message: `${name} starts ${starts}. You keep ${planName(subscription)} until then.`, canUndo: true };
}

/** What stopping a subscription does. One with a failed payment has no paid period left to run, so it ends at once. */
export function cancelWords(subscription: BillingSubscriptionView, now: Date): { helper: string; button: string; question: string } {
  const paidThrough = subscription.paidThroughAt ?? subscription.currentPeriodEnd;
  const standing = subscriptionStanding(subscription);
  if (standing === "ending") {
    const until = paidThrough ? `until ${formatBillingDate(paidThrough)}` : "through the current billing period";
    const helper = subscription.unconfirmedAction === "cancel"
      ? `Razorpay has not confirmed the cancellation yet. Linkar keeps asking, so you don’t need to do anything. Paid access stays active ${until}.`
      : `Cancellation is scheduled. Paid access stays active ${until}. Razorpay can’t undo it: to go on, choose a plan again on that day.`;
    return { helper, button: "", question: "" };
  }
  if (standing === "running") {
    return {
      helper: `Stops renewal at the end of the current billing cycle. Paid features stay on ${paidThrough ? `until ${formatBillingDate(paidThrough)}` : "until then"}.`,
      button: "Cancel at period end",
      question: `Cancel at the end of the current billing cycle? Paid access stays active ${paidThrough ? `until ${formatBillingDate(paidThrough)}` : "through the current billing period"}.`,
    };
  }
  const access = standing === "starting" ? "" : isAhead(paidThrough, now) ? ` Paid features stay on until ${formatBillingDate(paidThrough)}.` : " The time you paid for is over, so paid features end now.";
  return {
    helper: "Ends the subscription right away. Nothing more is charged.",
    button: "Cancel now",
    question: `End the subscription now? Nothing more is charged.${access}`,
  };
}

/** One question before anything is sent: what the customer agrees to, and what a yes does. */
export type PlanStep = PlanChoice & {
  message: string;
  confirmLabel: string;
  busyLabel: string;
  /** Names what a no keeps. */
  cancelLabel?: string;
  shown: ShownSubscription;
} & (
  /** A change that starts now is charged today. */
  | { action: "change"; when: "now" | "cycle_end" }
  | { action: "start_over" | "cancel" }
);

function changeOf(subscription: BillingSubscriptionView, billed: PlanChoice, wanted: PlanChoice, now: Date) {
  const { currentPeriodStart, currentPeriodEnd } = subscription;
  return planChange({
    ...billed, pricePaise: pricePaise(subscription),
    periodStart: currentPeriodStart ? new Date(currentPeriodStart) : null, periodEnd: currentPeriodEnd ? new Date(currentPeriodEnd) : null,
  }, wanted, now);
}

/** Switching the plan of a running subscription. */
function changeStep(subscription: BillingSubscriptionView, billed: PlanChoice, wanted: PlanChoice, now: Date): PlanStep {
  const current = planName(subscription);
  const next = BILLING_PLANS[wanted.plan].name;
  const price = priceText(catalogPrice(wanted.plan, wanted.interval), wanted.interval);
  const renewal = subscription.currentPeriodEnd ? formatBillingDate(subscription.currentPeriodEnd) : null;
  const { when, chargePaise } = changeOf(subscription, billed, wanted, now);
  const question = `Switch from ${current} (${intervalLabel(billed.interval)}) to ${next} (${intervalLabel(wanted.interval)})?`;
  const step = {
    ...wanted, action: "change" as const, when, shown: shownSubscription(subscription), confirmLabel: `Switch to ${next}`, busyLabel: when === "now" ? "Switching…" : "Scheduling…",
  };
  if (when === "now") {
    const charge = chargePaise === undefined ? "the difference" : `about ${formatRupees(chargePaise)}`;
    return {
      ...step,
      message: billed.interval === wanted.interval
        ? `${question} ${next} starts right away. Razorpay charges ${charge} today for the rest of this billing period, then ${price}${renewal ? ` from ${renewal}` : ""}.`
        : `${question} ${next} starts right away, and so does a new billing period. Razorpay charges ${charge} today, which is the new price less your unused days of ${current}, then ${price}.`,
    };
  }
  const smaller = catalogPrice(wanted.plan, "MONTHLY") < catalogPrice(billed.plan, "MONTHLY");
  return {
    ...step,
    message: `${question} The change takes effect ${renewal ? `on ${renewal}, when your current billing cycle ends` : "when your current billing cycle ends"}. You keep ${current} until then. `
      + `Nothing is charged today; from then on it is ${price}.`
      + (smaller ? ` Accounts, automations and sequences that don’t fit ${next} are paused then. Nothing is deleted.` : ""),
  };
}

/** Ending the subscription there is and paying for a new one today. */
function startOverStep(subscription: BillingSubscriptionView, wanted: PlanChoice, reason: string, now: Date): PlanStep {
  const next = BILLING_PLANS[wanted.plan].name;
  const price = formatRupees(catalogPrice(wanted.plan, wanted.interval));
  const paidThrough = subscription.paidThroughAt ?? subscription.currentPeriodEnd;
  const lost = isAhead(paidThrough, now) ? ` The time you already paid for, until ${formatBillingDate(paidThrough)}, is not refunded.` : "";
  return {
    ...wanted, action: "start_over", shown: shownSubscription(subscription), confirmLabel: `Start ${next} today`, busyLabel: "Opening…", cancelLabel: "Not now",
    message: `${reason} To start ${next} (${intervalLabel(wanted.interval)}) today, your current subscription ends now and you pay ${price} for a new one.${lost}`,
  };
}

/** What choosing a plan asks first. Null without a subscription: then the payment window opens at once. */
export function planStep(subscription: BillingSubscriptionView | null, wanted: PlanChoice, now: Date): PlanStep | null {
  if (!subscription) return null;
  const billed = billedChoice(subscription);
  switch (subscriptionStanding(subscription)) {
    case "running": return billed && changeStep(subscription, billed, wanted, now);
    case "ending": {
      const until = subscription.paidThroughAt ?? subscription.currentPeriodEnd;
      const wait = until ? ` It is paid until ${formatBillingDate(until)}: choose ${BILLING_PLANS[wanted.plan].name} on that day to go on without paying twice.` : "";
      return startOverStep(subscription, wanted, `Your subscription is cancelled, and Razorpay can’t undo that.${wait}`, now);
    }
    case "payment_failed": return startOverStep(subscription, wanted, "Your last payment did not go through.", now);
    case "paused": return startOverStep(subscription, wanted, "Your subscription is paused at Razorpay.", now);
    default: return null;
  }
}

/** After Razorpay refused a change, which it does for UPI and bank mandates: the way that does work. */
export function refusedChangeStep(subscription: BillingSubscriptionView, wanted: PlanChoice, now: Date): PlanStep {
  const method = subscription.paymentMethod?.toLowerCase();
  const reason = method === "upi" ? "Razorpay can’t change a subscription that is paid by UPI."
    : method === "emandate" || method === "nach" ? "Razorpay can’t change a subscription that is paid by bank mandate."
      : "Razorpay can’t change this subscription.";
  const billed = billedChoice(subscription);
  if (!billed || changeOf(subscription, billed, wanted, now).when === "now") return startOverStep(subscription, wanted, `${reason} Nothing was changed or charged.`, now);
  const current = planName(subscription);
  const next = BILLING_PLANS[wanted.plan].name;
  const until = subscription.paidThroughAt ?? subscription.currentPeriodEnd;
  return {
    ...wanted, action: "cancel", shown: shownSubscription(subscription), confirmLabel: "Cancel subscription", busyLabel: "Cancelling…", cancelLabel: `Keep ${current}`,
    message: `${reason} Nothing was changed or charged. To move to ${next} (${intervalLabel(wanted.interval)}), cancel this subscription. `
      + `You keep ${current} ${until ? `until ${formatBillingDate(until)}` : "until your billing cycle ends"} and choose ${next} then.`,
  };
}

/** Whether the plan buttons can do anything now, seen from the subscription alone. */
export function canChoosePlan(view: Pick<BillingView, "subscription">): boolean {
  const { subscription } = view;
  return !subscription || (subscriptionStanding(subscription) !== "starting" && !subscription.unconfirmedAction);
}
