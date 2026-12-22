import { createHmac, randomUUID } from "node:crypto";

import { RazorpayError, type CreateSubscriptionInput, type RazorpayFailure, type RazorpayRefusal, type RazorpaySubscription, type UpdateSubscriptionInput } from "@/src/lib/billing/razorpay-client";

/**
 * Stands in for Razorpay in tests: keeps subscriptions the way its
 * documentation describes them, answers like the real client and sends signed
 * webhooks. Never touches the network.
 */
export const razorpayTestEnv = {
  razorpay: {
    keyId: "rzp_test_key",
    keySecret: "key-secret",
    webhookSecret: "webhook-secret",
    planIds: {
      creator: { MONTHLY: "plan_cm", ANNUAL: "plan_ca" },
      growth: { MONTHLY: "plan_gm", ANNUAL: "plan_ga" },
      agency: { MONTHLY: "plan_am", ANNUAL: "plan_aa" },
    },
  },
};

type FakeSubscription = {
  id: string; planId: string; status: string; total: number; paid: number; remaining: number;
  start?: Date; end?: Date; workspaceId?: string; attemptId?: string; paymentMethod?: string;
  cancelAtEnd: boolean; scheduled?: { planId: string; remaining?: number }; paidEnds: Date[];
};

type Operation = "create" | "fetch" | "update" | "cancel" | "scheduled" | "undo" | "invoices";
type Failure = { failure: RazorpayFailure; refusal?: RazorpayRefusal; applied?: boolean };

export class FakeRazorpay {
  readonly calls: Array<{ op: Operation; input: unknown }> = [];
  readonly subscriptions = new Map<string, FakeSubscription>();
  private readonly failures = new Map<Operation, Failure[]>();

  constructor(private readonly now: () => Date) {}

  /** The next call of this kind fails; with `applied`, only its answer is lost. */
  failNext(op: Operation, failure: RazorpayFailure, options: { refusal?: RazorpayRefusal; applied?: boolean; times?: number } = {}) {
    const queue = this.failures.get(op) ?? [];
    for (let index = 0; index < (options.times ?? 1); index += 1) queue.push({ failure, ...options });
    this.failures.set(op, queue);
  }

  called(op: Operation) {
    return this.calls.filter((call) => call.op === op);
  }

  private async run<T>(op: Operation, input: unknown, change: () => T): Promise<T> {
    this.calls.push({ op, input });
    const failure = this.failures.get(op)?.shift();
    if (!failure) return change();
    if (failure.applied) change();
    const status = failure.failure === "refused" || failure.failure === "busy" ? 400 : 503;
    throw new RazorpayError("razorpay_request_failed", status, status === 503, failure.failure, failure.refusal ?? (failure.failure === "refused" ? "other" : undefined));
  }

  private refuse(refusal: RazorpayRefusal): never {
    throw new RazorpayError("razorpay_request_failed", 400, false, "refused", refusal);
  }

  private find(id: string): FakeSubscription {
    return this.subscriptions.get(id) ?? this.refuse("not_found");
  }

  private nextEnd(planId: string, start: Date): Date {
    const end = new Date(start);
    if (planId.endsWith("a")) end.setUTCFullYear(end.getUTCFullYear() + 1);
    else end.setUTCMonth(end.getUTCMonth() + 1);
    return end;
  }

  answer(id: string): RazorpaySubscription {
    const subscription = this.find(id);
    return {
      id, status: subscription.status, planId: subscription.planId, customerId: "cust_1",
      currentStart: subscription.start, currentEnd: subscription.end, chargeAt: subscription.end,
      totalCount: subscription.total, paidCount: subscription.paid, remainingCount: subscription.remaining,
      paymentMethod: subscription.paymentMethod, hasScheduledChanges: Boolean(subscription.scheduled),
      changeScheduledAt: subscription.scheduled ? subscription.end : undefined, shortUrl: `https://rzp.io/i/${id}`,
      workspaceId: subscription.workspaceId, attemptId: subscription.attemptId,
    };
  }

  // The client's own methods.

  createSubscription(input: CreateSubscriptionInput) {
    return this.run("create", input, () => {
      const id = `sub_${randomUUID().replaceAll("-", "").slice(0, 14)}`;
      this.subscriptions.set(id, {
        id, planId: input.planId, status: "created", total: input.totalCount, paid: 0, remaining: input.totalCount,
        workspaceId: input.workspaceId, attemptId: input.attemptId, cancelAtEnd: false, paidEnds: [],
      });
      return this.answer(id);
    });
  }

  fetchSubscription(id: string) {
    return this.run("fetch", id, () => this.answer(id));
  }

  updateSubscription(input: UpdateSubscriptionInput) {
    return this.run("update", input, () => {
      const subscription = this.find(input.subscriptionId);
      if (subscription.status !== "active" && subscription.status !== "authenticated") this.refuse("not_active");
      if (input.when === "cycle_end") subscription.scheduled = { planId: input.planId, remaining: input.remainingCount };
      else {
        const longerCycle = subscription.planId.slice(-1) !== input.planId.slice(-1);
        subscription.planId = input.planId;
        subscription.scheduled = undefined;
        if (input.remainingCount !== undefined) {
          subscription.remaining = input.remainingCount;
          subscription.total = subscription.paid + input.remainingCount;
        }
        if (longerCycle) this.startCycle(subscription, this.now());
      }
      return this.answer(input.subscriptionId);
    });
  }

  fetchScheduledChange(id: string) {
    return this.run("scheduled", id, () => {
      const { scheduled } = this.find(id);
      return scheduled ? { ...this.answer(id), planId: scheduled.planId } : null;
    });
  }

  cancelScheduledChange(id: string) {
    return this.run("undo", id, () => {
      const subscription = this.find(id);
      if (!subscription.scheduled) this.refuse("no_scheduled_change");
      subscription.scheduled = undefined;
      return this.answer(id);
    });
  }

  cancelSubscription(id: string, options: { atCycleEnd: boolean }) {
    return this.run("cancel", { id, ...options }, () => {
      const subscription = this.find(id);
      if (["cancelled", "completed", "expired"].includes(subscription.status)) this.refuse("already_ended");
      if (!options.atCycleEnd) subscription.status = "cancelled";
      else if (!subscription.end) this.refuse("no_billing_cycle");
      else subscription.cancelAtEnd = true;
      return this.answer(id);
    });
  }

  fetchPaidThrough(id: string) {
    return this.run("invoices", id, () => this.find(id).paidEnds.at(-1) ?? null);
  }

  // What happens at Razorpay between the calls.

  private startCycle(subscription: FakeSubscription, start: Date, paid = true) {
    subscription.start = start;
    subscription.end = this.nextEnd(subscription.planId, start);
    if (paid) { subscription.paid += 1; subscription.paidEnds.push(subscription.end); }
  }

  /** The customer completes the checkout. */
  pay(id: string, paymentMethod = "card") {
    const subscription = this.find(id);
    if (subscription.status !== "created" && subscription.status !== "authenticated") throw new Error(`cannot pay a ${subscription.status} subscription`);
    Object.assign(subscription, { status: "active", paymentMethod, remaining: subscription.remaining - 1 });
    this.startCycle(subscription, this.now());
  }

  /** The end of a cycle: a scheduled change or cancellation takes effect, or the renewal is charged or fails. */
  endCycle(id: string, charge: "charged" | "failed" = "charged") {
    const subscription = this.find(id);
    if (subscription.cancelAtEnd) { subscription.status = "cancelled"; return; }
    if (subscription.scheduled) {
      subscription.planId = subscription.scheduled.planId;
      if (subscription.scheduled.remaining !== undefined) subscription.remaining = subscription.scheduled.remaining;
      subscription.scheduled = undefined;
    }
    subscription.remaining -= 1;
    subscription.status = charge === "charged" ? "active" : "pending";
    this.startCycle(subscription, subscription.end!, charge === "charged");
    subscription.total = Math.max(subscription.total, subscription.paid + subscription.remaining);
  }

  set(id: string, values: Partial<FakeSubscription>) {
    Object.assign(this.find(id), values);
  }

  /** A signed webhook about the subscription as it stands now, or with some fields as they were. */
  webhook(event: string, id: string, options: { at?: Date; entity?: Record<string, unknown>; captured?: boolean; eventId?: string } = {}) {
    const { status, planId, start, end, total, paid, remaining, workspaceId, attemptId } = this.find(id);
    const seconds = (date?: Date) => (date ? Math.floor(date.getTime() / 1_000) : null);
    const rawBody = Buffer.from(JSON.stringify({
      entity: "event", event, created_at: seconds(options.at ?? this.now()), contains: ["subscription"],
      payload: {
        subscription: { entity: {
          id, plan_id: planId, customer_id: "cust_1", status, current_start: seconds(start), current_end: seconds(end),
          total_count: total, paid_count: paid, remaining_count: remaining, notes: { workspace_id: workspaceId, attempt_id: attemptId }, ...options.entity,
        } },
        ...(options.captured ? { payment: { entity: { id: "pay_1", status: "captured" } } } : {}),
      },
    }));
    return {
      eventId: options.eventId ?? `evt_${randomUUID()}`,
      rawBody,
      signature: createHmac("sha256", razorpayTestEnv.razorpay.webhookSecret).update(rawBody).digest("hex"),
    };
  }

  checkoutSignature(paymentId: string, subscriptionId: string) {
    return createHmac("sha256", razorpayTestEnv.razorpay.keySecret).update(`${paymentId}|${subscriptionId}`).digest("hex");
  }
}
