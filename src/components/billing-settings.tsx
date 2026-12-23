"use client";

import { prefersReducedMotion, Presence } from "@/src/components/ui/use-presence";
import { slidingThumbRef } from "@/src/components/ui/use-sliding-thumb";
import { Check } from "lucide-react";
import { Fragment, useCallback, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { openRazorpaySubscriptionCheckout, type RazorpayCheckoutSuccess } from "@/src/lib/client/razorpay-checkout";
import { getBillingView, getWorkspaceBootstrap, invalidateWorkspaceResource, notifyWorkspaceChanged, refreshBillingView, type BillingView } from "@/src/lib/client/workspace-data";
import { clearPlanIntent } from "@/src/lib/client/plan-intent";
import { planIntentCheckoutAction, samePlanIntent, type PlanIntent } from "@/src/lib/billing/plan-intent";
import { BILLING_PLANS, FREE_BILLING_PLAN } from "@/src/lib/billing/catalog";
import type { PlanChoice } from "@/src/lib/billing/plan-change";
import {
  billedPrice, cancelWords, canChoosePlan, formatBillingDate, formatRupees, paymentProblem, pendingChange, planStep, refusedChangeStep,
  subscriptionLine, subscriptionStanding, type PlanStep, type ShownSubscription,
} from "@/src/lib/billing/subscription-words";
import type { BillingInterval, BillingPlanKey } from "@/src/lib/billing/types";
import { ActionNotice } from "./action-notice";
import { useFacebookOffer } from "./facebook-offer";
import { InlineConfirm } from "./inline-confirm";
import { InlineContentSkeleton } from "./skeleton";
import { StatusBadge, type StatusTone } from "./ui/status-badge";
import { PrefsGroupHead, PrefsRow, PrefsSectionHead, UsageMeter } from "./settings/prefs";

const ACTIVATION_POLL_MS = 3_000;
const ACTIVATION_TIMEOUT_MS = 45_000;
const REPORT_TIMEOUT_MS = 15_000;

/** Razorpay subscription states in plain words, with the status tone they deserve. */
const SUBSCRIPTION_STATUS: Record<string, { label: string; tone: StatusTone }> = {
  ACTIVE: { label: "Active", tone: "success" },
  AUTHENTICATED: { label: "Starting", tone: "neutral" },
  CREATED: { label: "Not started", tone: "neutral" },
  PENDING: { label: "Payment pending", tone: "warning" },
  HALTED: { label: "Payment failed", tone: "danger" },
  PAUSED: { label: "Paused", tone: "neutral" },
  CANCELLED: { label: "Cancelled", tone: "neutral" },
  COMPLETED: { label: "Ended", tone: "neutral" },
  EXPIRED: { label: "Expired", tone: "neutral" },
};

function subscriptionStatus(status: string): { label: string; tone: StatusTone } {
  return SUBSCRIPTION_STATUS[status] ?? { label: status.charAt(0) + status.slice(1).toLowerCase().replaceAll("_", " "), tone: "neutral" };
}

const FAILED_MESSAGE = "Billing could not be updated. Check your connection and try again.";
const CHECKOUT_UNAVAILABLE_MESSAGE = "Razorpay’s payment window could not be opened. Nothing was charged. Check your connection, pause any ad blocker, and try again.";
/** The request was sent and no answer came back, so nobody can say that nothing happened. */
const UNANSWERED_MESSAGE = "Linkar did not answer, so this may or may not have worked. Look at your plan above before you try again.";
const SUBSCRIPTION_EXISTS_MESSAGE = "This workspace already has a subscription, so no new checkout was started. Refresh in a moment to manage it here.";
const PAYMENT_PAGE_MESSAGE = "Razorpay’s page could not be opened. Try again in a few minutes, or choose a plan below to start again.";

/** A request that was answered with a no. The server's sentence says what it means. */
class BillingRefusal extends Error {
  constructor(readonly code: string, message: string | undefined) {
    super(message ?? FAILED_MESSAGE);
  }
}

type BillingAnswer = { status?: string; startsAt?: string; keyId?: string; subscriptionId?: string };

async function send(path: string, method: "POST" | "DELETE", body?: unknown): Promise<BillingAnswer> {
  const response = await fetch(path, body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const answer = await response.json().catch(() => ({})) as BillingAnswer & { error?: string; message?: string };
  if (!response.ok) throw new BillingRefusal(answer.error ?? "billing_failed", answer.message);
  return answer;
}

/** Razorpay still owes an answer about a payment or a change. */
function isUnconfirmed(view: BillingView): boolean {
  return Boolean(view.paymentProcessing || view.subscription?.unconfirmedAction);
}

const WAITING_KINDS = [["accounts", "account"], ["automations", "automation"], ["sequences", "sequence"]] as const;

/** What the workspace uses against its plan, when Settings already knows it. */
export type BillingUsage = { instagram: number; facebook: number; seats?: number };

export function BillingSettings({ usage, back, preselect, paymentPageFailed = false }: {
  /** Connected accounts and team seats in use; their meters are left out without it. */
  usage?: BillingUsage;
  /** The phone-only "Settings" back link of the drill-in layout. */
  back?: ReactNode;
  /**
   * A plan picked on /pricing (?plan=&interval= on the Settings URL). Its
   * billing period is pre-selected; when it is also the signed-in owner's
   * saved intent, its checkout opens by itself, once.
   */
  preselect?: PlanIntent | null;
  /** "Fix payment" came back because Razorpay had no page to show. */
  paymentPageFailed?: boolean;
} = {}) {
  const [view, setView] = useState<BillingView | null>(null);
  const facebook = useFacebookOffer(Boolean(usage?.facebook));
  const [pickedInterval, setPickedInterval] = useState<BillingInterval | null>(preselect?.interval ?? null);
  const [busyPlan, setBusyPlan] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState(paymentPageFailed ? PAYMENT_PAGE_MESSAGE : "");
  const [loadFailed, setLoadFailed] = useState(false);
  // Asking Razorpay every few seconds: about a payment made here, or about an
  // earlier payment or change it has not confirmed yet.
  const [confirming, setConfirming] = useState<"payment" | "earlier" | null>(null);
  // Razorpay took a payment in this window: nothing else is sold until the plan runs.
  const [paid, setPaid] = useState(false);
  const unreported = useRef<RazorpayCheckoutSuccess | null>(null);
  const [inviteCode, setInviteCode] = useState("");
  const [redeemingInvite, setRedeemingInvite] = useState(false);
  const [inviteNotice, setInviteNotice] = useState<{ tone: "success" | "error"; message: string } | null>(null);
  // Switching plans and cancelling are confirmed in place, next to the button.
  const [step, setStep] = useState<PlanStep | null>(null);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // What came of a press is said at the top, and on a phone the plans are several screens below it.
  const noticeRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (message || error) noticeRef.current?.scrollIntoView?.({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }, [message, error]);
  // The period they pay by comes first, so a bigger plan can start today.
  const interval = pickedInterval ?? view?.subscription?.interval ?? "MONTHLY";

  const load = useCallback(async (fresh = false) => {
    if (fresh) invalidateWorkspaceResource("billing");
    const next = await getBillingView();
    setView(next);
    return next;
  }, []);

  // A plan change also changes the sidebar plan and limits shown elsewhere.
  const refreshAfterChange = useCallback(() => {
    notifyWorkspaceChanged();
    return load(true);
  }, [load]);

  /** Has the server ask Razorpay, and shows what it says. */
  const lookAgain = useCallback(async () => {
    const next = await refreshBillingView().catch(() => load(true));
    setView(next);
    return next;
  }, [load]);

  useEffect(() => {
    const controller = new AbortController();
    void getBillingView(controller.signal)
      .then((next) => {
        setView(next);
        if (isUnconfirmed(next)) setConfirming("earlier");
      })
      .catch((reason) => {
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        setLoadFailed(true);
      });
    return () => controller.abort();
  }, [loadAttempt]);

  // One question at a time: the next one is only asked after the last answer.
  useEffect(() => {
    if (!confirming) return;
    let stopped = false;
    let pollTimer: number | undefined;
    const ask = async () => {
      if (unreported.current) await reportPayment(unreported.current);
      const next = await lookAgain().catch(() => null);
      if (stopped) return;
      const settled = next && !isUnconfirmed(next) && (confirming === "earlier" || next.subscription?.status === "ACTIVE");
      if (!settled) {
        pollTimer = window.setTimeout(() => void ask(), ACTIVATION_POLL_MS);
        return;
      }
      setConfirming(null);
      setPaid(false);
      if (confirming === "payment") setMessage("Your plan is active.");
      notifyWorkspaceChanged();
    };
    pollTimer = window.setTimeout(() => void ask(), ACTIVATION_POLL_MS);
    const timeoutTimer = window.setTimeout(() => {
      setConfirming(null);
      if (confirming === "payment") setMessage("Payment received. Razorpay is still confirming your plan. It starts by itself, so please don’t pay again.");
    }, ACTIVATION_TIMEOUT_MS);
    return () => {
      stopped = true;
      window.clearTimeout(pollTimer);
      window.clearTimeout(timeoutTimer);
    };
  }, [confirming, lookAgain]);

  // A failed payment is put right on Razorpay's page in another tab, so look again on the way back.
  const problem = view?.subscription ? paymentProblem(view.subscription, new Date()) : null;
  const hasProblem = problem !== null;
  useEffect(() => {
    if (!hasProblem) return;
    const onFocus = () => {
      void lookAgain().then((next) => { if (next.subscription?.status === "ACTIVE") notifyWorkspaceChanged(); }).catch(() => undefined);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [hasProblem, lookAgain]);

  useEffect(() => {
    if (!inviteNotice) return;
    const timer = window.setTimeout(() => setInviteNotice(null), 6_000);
    return () => window.clearTimeout(timer);
  }, [inviteNotice]);

  // A plan picked on /pricing opens its checkout here, through the same
  // choosePlan as the plan buttons. The URL alone never opens a checkout: it
  // must match the owner's saved intent (an HttpOnly cookie, surfaced on the
  // shell payload), and onboarding must be out of the way. The intent is used
  // up either way, so a dismissed checkout never reopens by itself; a
  // workspace that already has the plan or a subscription just sees Billing.
  const intentHandled = useRef(false);
  const openPlanIntent = useEffectEvent(async (current: BillingView, wanted: PlanIntent) => {
    const shell = await getWorkspaceBootstrap().catch(() => null);
    if (!shell || !samePlanIntent(shell.planIntent, wanted) || shell.onboarding?.required) return;
    void clearPlanIntent();
    if (planIntentCheckoutAction(current, wanted) === "checkout") await choosePlan(wanted.plan, wanted.interval);
  });
  const preselectPlan = preselect?.plan;
  const preselectInterval = preselect?.interval;
  useEffect(() => {
    if (!view || !preselectPlan || !preselectInterval || intentHandled.current) return;
    intentHandled.current = true;
    void openPlanIntent(view, { plan: preselectPlan, interval: preselectInterval });
  }, [view, preselectPlan, preselectInterval]);

  /** Tells the server about a payment. A lost report is sent again with the next question to Razorpay. */
  async function reportPayment(payment: RazorpayCheckoutSuccess): Promise<void> {
    unreported.current = payment;
    try {
      const response = await fetch("/api/billing/checkout/verify", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payment), signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
      });
      if (response.ok || (response.status >= 400 && response.status < 500)) unreported.current = null;
    } catch {
      // Kept for the next round.
    }
  }

  function showFailure(reason: unknown, unanswered = FAILED_MESSAGE): void {
    if (reason instanceof BillingRefusal) setError(reason.message);
    else setError(reason instanceof Error && reason.message === "checkout_unavailable" ? CHECKOUT_UNAVAILABLE_MESSAGE : unanswered);
    // The question was about how things stood before, so it has to be asked anew.
    if (reason instanceof BillingRefusal && reason.code === "view_outdated") {
      setStep(null);
      notifyWorkspaceChanged();
    }
    // A refusal or a lost answer often means that things stand differently than this page shows.
    void load(true).then((next) => { if (isUnconfirmed(next)) setConfirming("earlier"); }).catch(() => undefined);
  }

  /** Opens Razorpay's window for a new subscription and follows the payment. */
  async function pay(path: "/api/billing/checkout" | "/api/billing/start-over", choice: PlanChoice & { shown?: ShownSubscription }): Promise<void> {
    let checkout: BillingAnswer;
    try {
      checkout = await send(path, "POST", choice);
    } catch (reason) {
      if (!(reason instanceof BillingRefusal) || reason.code !== "subscription_exists") throw reason;
      // The cached view was stale: the workspace already pays, so switch
      // plans on that subscription rather than opening a second checkout.
      const latest = await refreshAfterChange();
      const question = planStep(latest.subscription, choice, new Date());
      setStep(question);
      if (!question) setError(SUBSCRIPTION_EXISTS_MESSAGE);
      return;
    }
    setStep(null);
    if (checkout.status === "processing") {
      setMessage("Preparing secure checkout. Try again in a moment.");
      return;
    }
    if (!checkout.keyId || !checkout.subscriptionId) throw new Error("checkout_failed");
    const outcome = await openRazorpaySubscriptionCheckout({ key: checkout.keyId, subscriptionId: checkout.subscriptionId });
    if ("dismissed" in outcome) {
      // A bank or UPI step may have gone through all the same.
      const next = await lookAgain().catch(() => null);
      if (next && isUnconfirmed(next)) setConfirming("earlier");
      return;
    }
    // From here on the money is taken, whatever Linkar's own server answers.
    setPaid(true);
    setMessage("Payment received. We’re activating your plan now.");
    await reportPayment(outcome);
    setConfirming("payment");
    notifyWorkspaceChanged();
  }

  async function changePlan(agreed: PlanChoice & { when: "now" | "cycle_end"; shown: ShownSubscription }): Promise<void> {
    const subscription = view?.subscription;
    const next = BILLING_PLANS[agreed.plan].name;
    let answer: BillingAnswer;
    try {
      answer = await send("/api/billing/change-plan", "POST", agreed);
    } catch (reason) {
      if (!(reason instanceof BillingRefusal) || reason.code !== "change_refused" || !subscription) throw reason;
      setStep(refusedChangeStep(subscription, { plan: agreed.plan, interval: agreed.interval }, new Date()));
      return;
    }
    setStep(null);
    const startsAt = answer.startsAt ?? subscription?.currentPeriodEnd;
    if (answer.status === "changed") setMessage(`You’re on ${next} now.`);
    else if (answer.status === "kept") setMessage(`The scheduled change is taken back. You stay on ${next}.`);
    else if (answer.status === "confirming") setConfirming("earlier");
    else setMessage(`Plan change scheduled. ${next} starts ${startsAt ? `on ${formatBillingDate(startsAt)}` : "when your current billing cycle ends"}.`);
    await refreshAfterChange().catch(() => undefined);
  }

  async function choosePlan(plan: BillingPlanKey, chosenInterval: BillingInterval = interval) {
    if (!view?.canManage || busyPlan) return;
    const choice = { plan, interval: chosenInterval };
    setError("");
    setMessage("");
    const question = planStep(view.subscription, choice, new Date());
    if (question) {
      // Asked first, in the plan card: nothing is sent until the owner agrees there.
      setConfirmingCancel(false);
      setStep(question);
      return;
    }
    setBusyPlan(plan);
    try {
      await pay("/api/billing/checkout", choice);
    } catch (reason) {
      showFailure(reason);
    } finally {
      setBusyPlan("");
    }
  }

  async function confirmStep(): Promise<void> {
    if (!step || busyPlan) return;
    const { plan, interval: chosenInterval, shown } = step;
    setBusyPlan(plan);
    setError("");
    setMessage("");
    try {
      if (step.action === "change") await changePlan({ plan, interval: chosenInterval, when: step.when, shown });
      else if (step.action === "start_over") await pay("/api/billing/start-over", { plan, interval: chosenInterval, shown });
      else await cancelSubscription();
    } catch (reason) {
      showFailure(reason, UNANSWERED_MESSAGE);
    } finally {
      setBusyPlan("");
    }
  }

  async function undoPlanChange(): Promise<void> {
    if (undoing) return;
    setUndoing(true);
    setError("");
    setMessage("");
    try {
      await send("/api/billing/change-plan", "DELETE");
      setMessage("The scheduled change is taken back. Your plan stays as it is.");
      await refreshAfterChange().catch(() => undefined);
    } catch (reason) {
      showFailure(reason, UNANSWERED_MESSAGE);
    } finally {
      setUndoing(false);
    }
  }

  async function cancelSubscription() {
    if (!view?.canManage || cancelling) return;
    setError("");
    setMessage("");
    setCancelling(true);
    try {
      const { status } = await send("/api/billing/cancel", "POST");
      setConfirmingCancel(false);
      setStep(null);
      // Without Razorpay's answer the danger zone says so until it has come.
      if (status === "confirming") setConfirming("earlier");
      else if (status === "ended") setMessage("Subscription cancelled. Nothing more is charged.");
      else setMessage("Cancellation scheduled. Paid access stays active through the current billing period.");
      await refreshAfterChange().catch(() => undefined);
    } catch (reason) {
      showFailure(reason, UNANSWERED_MESSAGE);
    } finally {
      setCancelling(false);
    }
  }

  async function redeemInvite() {
    if (!view?.canManage || !inviteCode.trim() || redeemingInvite) return;
    setRedeemingInvite(true);
    setInviteNotice(null);
    try {
      const response = await fetch("/api/billing/invite-code", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: inviteCode }),
      });
      const payload = await response.json() as { data?: { plan: { key: string; name: string }; expiresAt: string }; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "invite_code_redemption_failed");
      if (!payload.data) throw new Error("invite_code_redemption_failed");
      setInviteCode("");
      // The invite is already applied; a failed refresh must not report failure.
      await refreshAfterChange().catch(() => undefined);
      setInviteNotice({
        tone: "success",
        message: `Invite applied. ${payload.data.plan.name} access is active until ${formatBillingDate(payload.data.expiresAt)}. Your paid subscription was not changed.`,
      });
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : "invite_code_redemption_failed";
      const message = code === "invite_code_used" ? "This invite has already been used"
        : code === "premium_access_already_active" ? "This workspace already has invite access"
          : code === "invite_code_not_needed" ? "Your plan already has everything in this invite. The invite stays unused, so you can keep it for later"
          : code === "invite_code_expired" || code === "invite_code_revoked" ? "This invite is no longer active"
            : code === "invite_code_invalid" ? "We couldn’t find that invite. Check the code and try again"
              : code === "rate_limited" ? "Too many attempts. Try again in an hour"
                : "We couldn’t apply the invite. Try again.";
      setInviteNotice({ tone: "error", message });
    } finally {
      setRedeemingInvite(false);
    }
  }

  const head = (
    <PrefsSectionHead
      id="billing-section-title"
      title="Billing"
      description="Your plan, what this workspace has used this month, and the other plans. Prices include applicable GST."
      back={back}
    />
  );
  if (!view && !loadFailed) return <section className="billing-shell" aria-label="Billing">{head}<InlineContentSkeleton label="Loading billing" rows={4} /></section>;
  if (!view) {
    return (
      <section className="billing-shell" aria-label="Billing">
        {head}
        <div className="notice-banner notice-warning billing-load-error" role="alert">
          <p>Billing details could not be loaded. Try again.</p>
          <button className="button button-secondary button-small" type="button" onClick={() => { setLoadFailed(false); setLoadAttempt((attempt) => attempt + 1); }}>Try again</button>
        </div>
      </section>
    );
  }

  const now = new Date();
  const plan = [FREE_BILLING_PLAN, ...Object.values(BILLING_PLANS)].find(({ key }) => key === view.entitlementPlanKey) ?? FREE_BILLING_PLAN;
  const planName = view.entitlementPlanName ?? plan.name;
  // What the server enforces: a plan the owner made, and limits changed for this workspace, count here too.
  const limits = { ...plan, ...view.limits };
  const { subscription } = view;
  const standing = subscription && subscriptionStanding(subscription);
  const price = subscription && billedPrice(subscription);
  const line = subscription && subscriptionLine(subscription, now);
  const change = subscription && pendingChange(subscription);
  const cancel = subscription && cancelWords(subscription, now);
  const paymentOpen = paid || Boolean(view.paymentProcessing);
  const waiting = WAITING_KINDS.flatMap(([kind, noun]) => {
    const items = view.waiting?.[kind] ?? [];
    return items.length ? [{ kind, label: `${items.length} ${noun}${items.length === 1 ? "" : "s"}`, names: items.map((item) => item.name).join(", ") }] : [];
  });
  return (
    <section className="billing-shell" aria-labelledby="billing-section-title">
      <Presence>{inviteNotice ? <ActionNotice tone={inviteNotice.tone} message={inviteNotice.message} onDismiss={() => setInviteNotice(null)} /> : null}</Presence>
      {head}

      {!view.canManage && <p className="notice-banner notice-warning">Only the workspace owner can change billing. You can still review plans and usage.</p>}
      {!view.billingConfigured && <p className="notice-banner notice-warning">Secure checkout is unavailable because the payment connection is incomplete. Plan changes will be enabled once the setup is finished.</p>}
      {message && <p ref={noticeRef} className="notice-banner notice-success" role="status"><Check size={17} /> {message}</p>}
      {error && <p ref={noticeRef} className="notice-banner notice-warning" role="alert">{error}</p>}
      {view.paymentProcessing && !paid && (
        <p className="notice-banner notice-warning" role="status">Razorpay is still confirming an earlier payment. Your plan starts by itself, so please don’t pay again. With a bank mandate this can take a day or two.</p>
      )}
      {view.paymentNotReceived && !paid && !view.paymentProcessing && (
        <p className="notice-banner notice-warning" role="status">The payment for the plan you chose did not arrive, so that plan has not started. Choose a plan below to try again.</p>
      )}
      {problem && (
        <div className="notice-banner notice-warning billing-load-error" role="group" aria-label="Payment problem">
          <p>{problem}</p>
          {view.canManage && standing === "payment_failed" ? <a className="button button-secondary button-small" href="/api/billing/fix-payment" target="_blank" rel="noreferrer">Fix payment</a> : null}
        </div>
      )}
      {change && (
        <div className="notice-banner notice-success billing-load-error" role="group" aria-label="Plan change">
          <p>{change.message}</p>
          {change.canUndo && view.canManage ? <button className="button button-secondary button-small" type="button" disabled={undoing || Boolean(busyPlan)} onClick={() => void undoPlanChange()}>{undoing ? "Taking it back…" : "Undo"}</button> : null}
        </div>
      )}

      <section className="prefs-group" aria-labelledby="billing-title">
        <PrefsGroupHead id="billing-title" title="Plan and usage" />
        <div className="prefs-card billing-summary" aria-label="Current billing summary" role="group">
          <div className="billing-summary-head">
            <div className="billing-summary-plan">
              <span className="plan-tag">{planName}</span>
              <strong>{planName} plan</strong>
              {price ? <span className="billing-summary-price">{price}{subscription?.planName && subscription.planName !== planName ? ` for ${subscription.planName}` : ""}</span> : null}
            </div>
            {subscription ? (
              <div className="billing-summary-status">
                <p className="billing-subscription-line">Subscription <StatusBadge {...subscriptionStatus(subscription.status)} /></p>
                {line ? <p className="muted">{line}</p> : null}
              </div>
            ) : (
              <p className="billing-summary-status muted">No paid subscription.{view.entitlementPlanKey === "free" ? " Choose a plan below to upgrade." : ""}</p>
            )}
          </div>
          <div className="billing-meters">
            <UsageMeter label="Deliveries this month" ariaLabel="Monthly delivery usage" used={view.deliveriesUsed} limit={limits.monthlyDeliveryLimit} />
            {usage ? (
              <>
                <UsageMeter kind="count" label="Instagram accounts" used={usage.instagram} limit={limits.instagramConnectionLimit} />
                {facebook.offered ? <UsageMeter kind="count" label="Facebook Pages" used={usage.facebook} limit={limits.facebookConnectionLimit} /> : null}
                {usage.seats !== undefined ? <UsageMeter kind="count" label="Team seats" used={usage.seats} limit={limits.memberLimit} /> : null}
              </>
            ) : null}
          </div>
          {limits.monthlyDeliveryLimit === null ? null : (
            <p className="billing-remaining muted">{Math.max(0, limits.monthlyDeliveryLimit - view.deliveriesUsed).toLocaleString("en-IN")} deliveries left this month</p>
          )}
        </div>
      </section>

      {waiting.length ? (
        <section className="prefs-group" aria-labelledby="billing-waiting-title">
          <PrefsGroupHead
            id="billing-waiting-title"
            title="Waiting for room in your plan"
            description="Nothing was deleted. These come back by themselves when you move to a bigger plan."
          />
          <div className="prefs-card">
            {waiting.map(({ kind, label, names }) => <PrefsRow key={kind} label={label} helper={names} />)}
          </div>
        </section>
      ) : null}

      <section className="prefs-group" aria-labelledby="billing-plans-title">
        <PrefsGroupHead
          id="billing-plans-title"
          title="Plans"
          description={`A bigger plan starts right away. A smaller one starts when your current billing cycle ends.${facebook.waiting ? ` ${facebook.waiting}` : ""}`}
          action={(
            <fieldset ref={slidingThumbRef} className="segmented billing-period" aria-label="Billing period">
              <legend>Billing period</legend>
              <label className="segmented-option"><input type="radio" name="billing-period" value="MONTHLY" checked={interval === "MONTHLY"} onChange={() => { setPickedInterval("MONTHLY"); setStep(null); }} /> Monthly</label>
              <label className="segmented-option"><input type="radio" name="billing-period" value="ANNUAL" checked={interval === "ANNUAL"} onChange={() => { setPickedInterval("ANNUAL"); setStep(null); }} /> Annual <span className="segmented-badge">Save 2 months</span></label>
            </fieldset>
          )}
        />
        <div className="billing-plan-grid">
          {view.catalog.map((plan) => {
            const current = view.entitlementPlanKey === plan.key;
            const currentBillingSelection = standing === "running"
              && subscription?.planId === `plan_${plan.key}`
              && subscription.interval === interval;
            const price = interval === "ANNUAL" ? plan.annualPaise : plan.monthlyPaise;
            return (
              <Fragment key={plan.key}>
                <article className={`billing-plan${current ? " is-current" : ""}`} aria-label={`${plan.name} plan`}>
                  <div className="billing-plan-top">
                    <h4>{plan.name}</h4>
                    {current ? <span className="billing-plan-flag">Current</span> : plan.key === "growth" ? <span className="billing-plan-flag is-quiet">Best fit</span> : null}
                  </div>
                  <p className="billing-price"><strong>{formatRupees(price)}</strong><span>/{interval === "ANNUAL" ? "year" : "month"}</span></p>
                  <p className="billing-saving">{interval === "ANNUAL" ? "2 months free" : "Billed monthly"}</p>
                  <ul className="billing-capacity" aria-label={`${plan.name} limits`}>
                    <li><strong>{plan.monthlyDeliveryLimit.toLocaleString("en-IN")}</strong> deliveries a month</li>
                    <li><strong>{plan.automationLimit}</strong> automations</li>
                    {facebook.offered
                      ? <li><strong>{plan.instagramConnectionLimit} + {plan.facebookConnectionLimit}</strong> Instagram + Facebook</li>
                      : <li><strong>{plan.instagramConnectionLimit}</strong> Instagram accounts</li>}
                    <li><strong>{plan.memberLimit}</strong> team {plan.memberLimit === 1 ? "seat" : "seats"}</li>
                  </ul>
                  <ul className="billing-features">{plan.features.map((feature) => <li key={feature}><Check size={14} aria-hidden="true" />{feature}</li>)}</ul>
                  <button className={`button ${currentBillingSelection ? "button-secondary" : current ? "button-secondary" : "button-primary"}`} type="button" aria-expanded={step ? step.plan === plan.key : undefined} disabled={currentBillingSelection || paymentOpen || !canChoosePlan(view) || !view.canManage || !view.billingConfigured || Boolean(busyPlan)} onClick={() => void choosePlan(plan.key)}>
                    {currentBillingSelection ? "Your current plan" : busyPlan === plan.key && !step ? "Opening…" : `Choose ${plan.name}`}
                  </button>
                </article>
                {step?.plan === plan.key ? (
                  <div className="billing-plan-confirm">
                    <InlineConfirm
                      key={step.action}
                      label={step.action === "change" ? `Confirm switching to ${plan.name}` : step.confirmLabel}
                      message={step.message}
                      confirmLabel={step.confirmLabel}
                      cancelLabel={step.cancelLabel}
                      busyLabel={step.busyLabel}
                      busy={busyPlan === plan.key}
                      tone={step.action === "change" ? "primary" : "danger"}
                      onConfirm={() => void confirmStep()}
                      onCancel={() => setStep(null)}
                    />
                  </div>
                ) : null}
              </Fragment>
            );
          })}
        </div>
      </section>

      <section className="prefs-group" aria-labelledby="premium-invite-title">
        <PrefsGroupHead id="premium-invite-title" title="Invite code" />
        <div className="prefs-card">
          {view.inviteAccess ? <PrefsRow label={`${view.inviteAccess.planName} from an invite`} helper={`Active until ${formatBillingDate(view.inviteAccess.expiresAt)}.`} /> : null}
          <div className="prefs-row billing-code">
            <div className="prefs-row-copy">
              <strong>Have an invite code?</strong>
              <small>It unlocks the plan in your invite for 30 days. Your subscription doesn’t change, and a higher plan you already pay for stays.</small>
            </div>
            <div className="billing-code-form">
              <label className="sr-only" htmlFor="premium-invite-code">Premium invite code</label>
              <input id="premium-invite-code" value={inviteCode} onChange={(event) => setInviteCode(event.target.value.toUpperCase())} placeholder="LINKAR-XXXX-XXXX-XXXX" autoComplete="off" spellCheck={false} />
              <button className="button button-secondary billing-code-submit" type="button" disabled={!view.canManage || !inviteCode.trim() || redeemingInvite} onClick={() => void redeemInvite()}>{redeemingInvite ? "Applying…" : "Apply invite"}</button>
            </div>
          </div>
        </div>
      </section>

      {cancel && standing !== "ended" && (standing === "ending" || view.canManage) ? (
        <section className="prefs-group prefs-danger-zone" aria-labelledby="billing-danger-title">
          <PrefsGroupHead id="billing-danger-title" title="Danger zone" />
          <div className="prefs-card">
            <div className="prefs-row billing-cancel-row">
              <div className="prefs-row-copy">
                <strong>Cancel subscription</strong>
                <small>{cancel.helper}</small>
              </div>
              <div className="prefs-row-control">
                {standing === "ending"
                  ? <span className="billing-ending">Cancellation scheduled</span>
                  : !confirmingCancel && <button className="button button-secondary button-small prefs-danger-text billing-cancel" type="button" onClick={() => { setStep(null); setConfirmingCancel(true); }}>{cancel.button}</button>}
              </div>
              {confirmingCancel && standing !== "ending" ? (
                <InlineConfirm
                  label="Confirm cancelling the subscription"
                  message={cancel.question}
                  confirmLabel="Cancel subscription"
                  cancelLabel="Keep subscription"
                  busyLabel="Cancelling…"
                  busy={cancelling}
                  onConfirm={() => void cancelSubscription()}
                  onCancel={() => setConfirmingCancel(false)}
                />
              ) : null}
            </div>
          </div>
        </section>
      ) : null}
    </section>
  );
}
