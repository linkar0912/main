"use client";

import { Info, TriangleAlert } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { IdChip } from "@/src/components/ui/id-chip";
import { RelativeTime } from "@/src/components/ui/relative-time";
import { StatusBadge } from "@/src/components/ui/status-badge";
import { Presence } from "@/src/components/ui/use-presence";
import { billedPlan, billingDay, billingStatus, describeBilling, paymentMethodName, paymentProblemText, UNKNOWN_SUBSCRIPTION, type AdminBillingSummary } from "@/src/lib/admin/billing-words";
import type { RenewalStop, WorkspaceBilling } from "@/src/lib/admin/workspace-billing";
import { adminCommand, adminErrorMessage } from "./shared/admin-request";
import { ReasonDialog } from "./shared/reason-dialog";

type Command = "check" | "stop_renewal";

/** It goes on charging until somebody stops it. */
export function goesOn(subscription: AdminBillingSummary | null | undefined): boolean {
  return Boolean(subscription?.live && !subscription.cancelAtPeriodEnd);
}

/** What became of the request to stop a subscription. */
export function renewalStopped(renewal: RenewalStop | undefined): string {
  if (renewal === "ended") return "The subscription has ended, and nothing more is charged.";
  if (renewal === "confirming") return "Razorpay has not confirmed yet that the subscription is stopped. Linkar keeps asking, and Payments shows when it is done.";
  return "The subscription ends with the paid period, and nothing more is charged.";
}

/** What stopping does, before it is confirmed. */
function stopWarning({ status, unknown, paidThroughAt }: AdminBillingSummary): string {
  if (unknown) {
    const plan = paidThroughAt && new Date(paidThroughAt) > new Date() ? `The plan runs until ${billingDay(paidThroughAt)}.` : "The plan ends now.";
    return `Razorpay has nothing to stop, so this ends it in Linkar only. ${plan} If it belongs to another Razorpay account, cancel it there too.`;
  }
  return `${status === "ACTIVE" ? "Nothing more is charged. The plan runs until the paid period ends." : "The subscription ends right away and nothing more is charged."} Razorpay can’t undo this: to go on, the customer has to buy a plan again.`;
}

/** The workspace's subscription at Razorpay: what is paid, what comes next, and what needs the operator. */
export function WorkspaceBillingCard({ workspaceId, billing }: { workspaceId: string; billing: WorkspaceBilling | null }) {
  const router = useRouter();
  const [command, setCommand] = useState<Command | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const subscription = billing?.subscription ?? null;

  function open(next: Command) {
    setError(null);
    setNotice(null);
    setCommand(next);
  }

  async function run(action: Command, reason: string) {
    setBusy(true);
    setError(null);
    try {
      const data = await adminCommand<Partial<WorkspaceBilling> & { renewal?: RenewalStop; changed?: number }>(`/api/admin/workspaces/${workspaceId}/billing`, { body: { action }, reason, fallback: "workspace_billing_failed" });
      setNotice(action === "stop_renewal" ? renewalStopped(data?.renewal)
        : data?.subscription?.unknown ? "Razorpay was asked, and does not know this subscription."
          : data?.changed ? "Updated from Razorpay." : "Razorpay says the same as Linkar.");
      setCommand(null);
      router.refresh();
    } catch (cause) {
      setError(adminErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="admin-card" aria-labelledby="overview-billing-title">
      <div className="admin-card-head">
        <h2 id="overview-billing-title">Payments</h2>
        <button type="button" className="button button-ghost button-small" onClick={() => open("check")}>Check with Razorpay</button>
      </div>
      {notice ? <div className="form-success admin-message" role="status">{notice}</div> : null}
      {billing?.problems.map((problem) => (
        <p key={`${problem.code}:${problem.subscriptionId}`} className={`admin-callout${problem.code === "payment_not_received" ? "" : " is-danger"}`}><TriangleAlert size={16} aria-hidden /><span>{paymentProblemText(problem.code, problem.subscriptionId)}</span></p>
      ))}
      {subscription?.unknown ? (
        <p className="admin-callout"><TriangleAlert size={16} aria-hidden /><span>Razorpay does not know this subscription. {UNKNOWN_SUBSCRIPTION}</span></p>
      ) : null}
      {subscription?.unconfirmedAction ? (
        <p className="admin-callout"><Info size={16} aria-hidden /><span>Razorpay has not confirmed the {subscription.unconfirmedAction === "cancel" ? "cancellation" : "plan change"} yet. Linkar keeps asking.</span></p>
      ) : null}
      {!billing ? <p className="admin-hint">The payments could not be read. Reload the page to try again.</p>
        : !subscription ? <p className="admin-hint">This workspace has no subscription at Razorpay.</p> : (
          <>
            <dl className="admin-kv is-grid">
              <div><dt>Status</dt><dd><StatusBadge {...billingStatus(subscription)} /></dd></div>
              <div><dt>Plan</dt><dd>{billedPlan(subscription)}</dd></div>
              <div><dt>Next payment</dt><dd>{subscription.nextPaymentAt ? billingDay(subscription.nextPaymentAt) : "None"}</dd></div>
              <div><dt>Paid until</dt><dd>{subscription.paidThroughAt ? billingDay(subscription.paidThroughAt) : "Nothing paid yet"}</dd></div>
              {subscription.nextPlanName ? <div><dt>Changes to</dt><dd>{subscription.nextPlanName}</dd></div> : null}
              <div><dt>Pays by</dt><dd>{paymentMethodName(subscription.paymentMethod)}</dd></div>
              <div><dt>Razorpay subscription</dt><dd><IdChip id={subscription.subscriptionId} prefix="Subscription ID" /></dd></div>
              <div><dt>Last checked with Razorpay</dt><dd><RelativeTime inline value={subscription.lastCheckedAt} fallback="Not yet" /></dd></div>
            </dl>
            {goesOn(subscription) ? <button type="button" className="button button-secondary is-danger button-small" onClick={() => open("stop_renewal")}>Stop the subscription</button> : null}
          </>
        )}

      <Presence>{command === "check" ? (
        <ReasonDialog
          title="Check with Razorpay"
          intro="Asks Razorpay how this workspace’s payments stand and updates Linkar. This also happens by itself every few minutes when something is due."
          busy={busy}
          error={error}
          confirmLabel="Check now"
          onCancel={() => setCommand(null)}
          onConfirm={(reason) => void run("check", reason)}
        />
      ) : null}</Presence>
      <Presence>{command === "stop_renewal" && subscription ? (
        <ReasonDialog
          danger
          title="Stop the subscription"
          intro={`${describeBilling(subscription)}.`}
          warning={stopWarning(subscription)}
          busy={busy}
          error={error}
          confirmLabel="Stop the subscription"
          onCancel={() => setCommand(null)}
          onConfirm={(reason) => void run("stop_renewal", reason)}
        />
      ) : null}</Presence>
    </section>
  );
}

/** `null` until the operator has chosen. */
export type RenewalChoice = "stop" | "leave" | null;

/** In the suspend dialog: a suspended customer can't open Billing, so the operator decides about their payments. */
export function SuspendedPayments({ billing, choice, onChoose }: { billing: WorkspaceBilling | null; choice: RenewalChoice; onChoose: (choice: RenewalChoice) => void }) {
  if (!billing) return <p className="admin-callout"><Info size={16} aria-hidden /><span>Whether this customer pays could not be read. Reload the page before you suspend them.</span></p>;
  const { subscription } = billing;
  if (!subscription?.live) return null;
  if (!goesOn(subscription)) return <p className="admin-hint">Payments: {describeBilling(subscription)}.</p>;
  return (
    <fieldset className="admin-segmented">
      <legend>Payments</legend>
      <p className="admin-hint">{describeBilling(subscription)}. While the workspace is suspended, the customer can’t cancel this themselves.</p>
      <label className="admin-check"><input type="radio" name="suspended-payments" checked={choice === "stop"} onChange={() => onChoose("stop")} /> Stop the subscription. Nothing more is charged, and it can’t be undone.</label>
      <label className="admin-check"><input type="radio" name="suspended-payments" checked={choice === "leave"} onChange={() => onChoose("leave")} /> Leave it running. The customer goes on being charged.</label>
    </fieldset>
  );
}
