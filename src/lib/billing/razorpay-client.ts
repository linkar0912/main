import "server-only";

import { logger } from "@/src/lib/logger";

export type RazorpaySubscription = {
  id: string;
  status: string;
  planId?: string;
  customerId?: string;
  currentStart?: Date;
  currentEnd?: Date;
  chargeAt?: Date;
  /** Billing cycles: all of them, those paid, and those still to come. */
  totalCount?: number;
  paidCount?: number;
  remainingCount?: number;
  /** "card", "upi" or "emandate". */
  paymentMethod?: string;
  hasScheduledChanges?: boolean;
  changeScheduledAt?: Date;
  /** Razorpay's own page for this subscription, where an open amount can be paid. */
  shortUrl?: string;
  workspaceId?: string;
  attemptId?: string;
};

export type CreateSubscriptionInput = {
  planId: string;
  totalCount: number;
  workspaceId: string;
  attemptId: string;
  /** Until when the first payment can be made; Razorpay's own default is 30 years. */
  expireBy?: Date;
};

export type UpdateSubscriptionInput = {
  subscriptionId: string;
  planId: string;
  when: "now" | "cycle_end";
  /** Payments still to come on the new plan; needed when the billing period changes. */
  remainingCount?: number;
};

/**
 * What a failed request means for the customer:
 * - `refused`: Razorpay answered no. Nothing changed, and asking again will not help.
 * - `busy`: another operation on the same subscription is still running there.
 * - `unavailable`: Razorpay was not reached, or turned the request away unread. Nothing changed.
 * - `unconfirmed`: the request went out and no usable answer came back. It may have worked.
 */
export type RazorpayFailure = "refused" | "busy" | "unavailable" | "unconfirmed";

/** Razorpay's documented reasons for a refusal, as far as Linkar acts on them. */
export type RazorpayRefusal =
  | "already_ended"
  | "final_cycle"
  | "no_billing_cycle"
  | "no_scheduled_change"
  | "not_active"
  | "not_found"
  | "payment_method"
  | "other";

export class RazorpayError extends Error {
  constructor(
    public readonly code: "razorpay_request_failed" | "razorpay_invalid_response",
    public readonly status: number,
    public readonly retryable: boolean,
    public readonly failure: RazorpayFailure = retryable ? "unavailable" : "refused",
    public readonly refusal?: RazorpayRefusal,
  ) {
    super(code);
    this.name = "RazorpayError";
  }
}

// The descriptions quoted in Razorpay's API reference for updating, cancelling
// and fetching a subscription. An unknown text stays "other": still a refusal,
// never an outage.
const REFUSALS: Array<[RegExp, RazorpayRefusal]> = [
  [/not cancellable in (?:cancelled|expired|completed) status/i, "already_ended"],
  [/final cycle/i, "final_cycle"],
  [/no billing cycle is going on/i, "no_billing_cycle"],
  [/no pending update/i, "no_scheduled_change"],
  [/not in authenticated or active state/i, "not_active"],
  [/does not exist/i, "not_found"],
  [/payment mode is (?:upi|emandate)|via upi|emandate|domestic card/i, "payment_method"],
];
const BUSY = /another subscription operation is in progress/i;

/** Failures before the request left this server; anything else may have reached Razorpay. */
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

type RazorpayClientOptions = {
  keyId: string;
  keySecret: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
};

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalUnixDate(value: unknown): Date | undefined {
  return typeof value === "number" && Number.isFinite(value) ? new Date(value * 1_000) : undefined;
}

function optionalCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function normalizeSubscription(value: unknown): RazorpaySubscription | null {
  if (!value || typeof value !== "object") return null;
  const payload = value as Record<string, unknown>;
  if (typeof payload.id !== "string" || typeof payload.status !== "string") return null;
  // Razorpay sends an empty array when a subscription has no notes.
  const notes = payload.notes && typeof payload.notes === "object" ? payload.notes as Record<string, unknown> : {};
  return {
    id: payload.id,
    status: payload.status,
    planId: optionalString(payload.plan_id),
    customerId: optionalString(payload.customer_id),
    currentStart: optionalUnixDate(payload.current_start),
    currentEnd: optionalUnixDate(payload.current_end),
    chargeAt: optionalUnixDate(payload.charge_at),
    totalCount: optionalCount(payload.total_count),
    paidCount: optionalCount(payload.paid_count),
    remainingCount: optionalCount(payload.remaining_count),
    paymentMethod: optionalString(payload.payment_method)?.toLowerCase(),
    hasScheduledChanges: typeof payload.has_scheduled_changes === "boolean" ? payload.has_scheduled_changes : undefined,
    changeScheduledAt: optionalUnixDate(payload.change_scheduled_at),
    shortUrl: optionalString(payload.short_url),
    workspaceId: optionalString(notes.workspace_id),
    attemptId: optionalString(notes.attempt_id),
  };
}

function errorDescription(value: unknown): string {
  const error = value && typeof value === "object" ? (value as { error?: { description?: unknown } }).error : undefined;
  return typeof error?.description === "string" ? error.description : "";
}

export class RazorpayClient {
  private readonly authorization: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: RazorpayClientOptions) {
    this.authorization = `Basic ${Buffer.from(`${options.keyId}:${options.keySecret}`).toString("base64")}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async send(path: string, method: "GET" | "POST" | "PATCH", body?: unknown): Promise<unknown> {
    // A request that only reads can always be repeated; one that changes
    // something may have been carried out even when no answer came back.
    const lost: RazorpayFailure = method === "GET" ? "unavailable" : "unconfirmed";
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      const response = await this.fetchImpl(`https://api.razorpay.com/v1${path}`, {
        method,
        headers: {
          authorization: this.authorization,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const description = errorDescription(await response.json().catch(() => null));
        if (response.status === 429) throw new RazorpayError("razorpay_request_failed", 429, true, "unavailable");
        if (response.status >= 500) throw new RazorpayError("razorpay_request_failed", response.status, true, lost);
        if (BUSY.test(description)) throw new RazorpayError("razorpay_request_failed", response.status, true, "busy");
        // A rejected key says nothing about the subscription, so it is not a refusal.
        if (response.status === 401 || response.status === 403) {
          logger.error("Razorpay rejected the API key", { method, status: response.status });
          throw new RazorpayError("razorpay_request_failed", response.status, false, "unavailable");
        }
        const refusal = REFUSALS.find(([pattern]) => pattern.test(description))?.[1] ?? "other";
        // The reason is the one thing that tells an operator what to do about it.
        logger.warn("Razorpay refused a request", { method, status: response.status, refusal, description: description.slice(0, 200) });
        throw new RazorpayError("razorpay_request_failed", response.status, false, "refused", refusal);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof RazorpayError) throw error;
      const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
      const failure = typeof cause === "string" && NOT_SENT.has(cause) ? "unavailable" : lost;
      throw new RazorpayError("razorpay_request_failed", 503, true, failure);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async request(path: string, method: "GET" | "POST" | "PATCH", body?: unknown): Promise<RazorpaySubscription> {
    const subscription = normalizeSubscription(await this.send(path, method, body));
    if (!subscription) {
      throw new RazorpayError("razorpay_invalid_response", 502, false, method === "GET" ? "unavailable" : "unconfirmed");
    }
    return subscription;
  }

  createSubscription(input: CreateSubscriptionInput): Promise<RazorpaySubscription> {
    return this.request("/subscriptions", "POST", {
      plan_id: input.planId,
      total_count: input.totalCount,
      customer_notify: 1,
      ...(input.expireBy ? { expire_by: Math.floor(input.expireBy.getTime() / 1_000) } : {}),
      notes: { workspace_id: input.workspaceId, attempt_id: input.attemptId },
    });
  }

  fetchSubscription(subscriptionId: string): Promise<RazorpaySubscription> {
    return this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}`, "GET");
  }

  updateSubscription(input: UpdateSubscriptionInput): Promise<RazorpaySubscription> {
    return this.request(`/subscriptions/${encodeURIComponent(input.subscriptionId)}`, "PATCH", {
      plan_id: input.planId,
      ...(input.remainingCount === undefined ? {} : { remaining_count: input.remainingCount }),
      schedule_change_at: input.when,
      customer_notify: 1,
    });
  }

  /** The change waiting for the end of the cycle, with the plan it switches to; null when none is waiting. */
  async fetchScheduledChange(subscriptionId: string): Promise<RazorpaySubscription | null> {
    try {
      return await this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}/retrieve_scheduled_changes`, "GET");
    } catch (error) {
      if (error instanceof RazorpayError && error.refusal === "no_scheduled_change") return null;
      throw error;
    }
  }

  cancelScheduledChange(subscriptionId: string): Promise<RazorpaySubscription> {
    return this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}/cancel_scheduled_changes`, "POST", {});
  }

  /** Stops the renewals: at the end of the paid cycle, or at once. Razorpay cannot take it back. */
  cancelSubscription(subscriptionId: string, options: { atCycleEnd: boolean }): Promise<RazorpaySubscription> {
    return this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, "POST", {
      cancel_at_cycle_end: options.atCycleEnd ? 1 : 0,
    });
  }

  /** The end of the last billing period with a paid invoice: proof that does not depend on the counts. */
  async fetchPaidThrough(subscriptionId: string): Promise<Date | null> {
    const body = await this.send(`/invoices?subscription_id=${encodeURIComponent(subscriptionId)}`, "GET");
    const items = (body as { items?: unknown } | null)?.items;
    if (!Array.isArray(items)) throw new RazorpayError("razorpay_invalid_response", 502, false, "unavailable");
    const ends = items.flatMap((item) => {
      const invoice = item && typeof item === "object" ? item as Record<string, unknown> : {};
      return invoice.status === "paid" && typeof invoice.billing_end === "number" ? [invoice.billing_end] : [];
    });
    return ends.length ? new Date(Math.max(...ends) * 1_000) : null;
  }
}
