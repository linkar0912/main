import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { createPrismaBillingWebhookRepository, createWebhookProcessor, isStaleProviderEvent, normalizeRazorpaySubscriptionEvent, WebhookError } = await import("./webhook");

// What the events do to a subscription and its plan is proved on a real
// database in billing.postgres.test.ts.

const env = {
  razorpay: {
    webhookSecret: "webhook-secret",
    planIds: {
      creator: { MONTHLY: "plan_creator_monthly", ANNUAL: "plan_creator_annual" },
      growth: { MONTHLY: "plan_growth_monthly", ANNUAL: "plan_growth_annual" },
      agency: { MONTHLY: "plan_agency_monthly", ANNUAL: "plan_agency_annual" },
    },
  },
};

function body(event = "subscription.activated", overrides: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({
    event,
    created_at: 1_788_528_000,
    payload: {
      subscription: {
        entity: {
          id: "sub_1",
          plan_id: "plan_creator_monthly",
          customer_id: "cust_1",
          status: event.split(".")[1],
          current_start: 1_788_528_000,
          current_end: 1_791_120_000,
          notes: { workspace_id: "ws_1", attempt_id: "attempt_1" },
          ...overrides,
        },
      },
    },
  }));
}

function signature(rawBody: Buffer): string {
  return createHmac("sha256", "webhook-secret").update(rawBody).digest("hex");
}

describe("Razorpay webhook processing", () => {
  it("classifies only a duplicate receipt insert as a duplicate webhook", async () => {
    const duplicate = Object.assign(new Error("unique conflict"), { code: "P2002" });
    const input = {
      ...normalizeRazorpaySubscriptionEvent(JSON.parse(body().toString("utf8")), env)!,
      eventId: "evt_1", payloadHash: "a".repeat(64), now: new Date("2026-09-04T12:00:00Z"),
    };
    const duplicateClient = {
      $transaction: (operation: (tx: unknown) => unknown) => operation({
        billingWebhookEvent: { deleteMany: vi.fn(), findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockRejectedValue(duplicate) },
      }),
    };
    await expect(createPrismaBillingWebhookRepository(duplicateClient as never).applyEvent(input))
      .resolves.toEqual({ outcome: "duplicate" });

    const downstreamClient = {
      $transaction: (operation: (tx: unknown) => unknown) => operation({
        billingWebhookEvent: { deleteMany: vi.fn(), findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "receipt_1" }) },
        billingSubscription: { findUnique: vi.fn().mockResolvedValue(null), upsert: vi.fn().mockRejectedValue(duplicate) },
        billingCheckoutAttempt: { findFirst: vi.fn().mockResolvedValue({ workspaceId: "ws_1", planId: "plan_creator" }) },
        workspaceEntitlement: { findUnique: vi.fn().mockResolvedValue({ planId: "plan_free" }) },
      }),
    };
    await expect(createPrismaBillingWebhookRepository(downstreamClient as never).applyEvent(input))
      .rejects.toMatchObject({ code: "P2002" });
  });

  it("rejects a signed payload replayed under a mutated event id", async () => {
    const input = {
      ...normalizeRazorpaySubscriptionEvent(JSON.parse(body().toString("utf8")), env)!,
      eventId: "evt_mutated", payloadHash: "b".repeat(64), now: new Date("2026-09-04T12:00:00Z"),
    };
    const create = vi.fn();
    const client = {
      $transaction: (operation: (tx: unknown) => unknown) => operation({
        billingWebhookEvent: { deleteMany: vi.fn(), findFirst: vi.fn().mockResolvedValue({ id: "receipt_1" }), create },
      }),
    };

    await expect(createPrismaBillingWebhookRepository(client as never).applyEvent(input))
      .resolves.toEqual({ outcome: "duplicate" });
    expect(create).not.toHaveBeenCalled();
  });

  it("normalizes only the subscription fields Linkar needs", () => {
    const normalized = normalizeRazorpaySubscriptionEvent(JSON.parse(body().toString("utf8")), env);
    expect(normalized).toMatchObject({
      eventType: "subscription.activated",
      subscriptionId: "sub_1",
      linkarPlanId: "plan_creator",
      interval: "MONTHLY",
      providerStatus: "activated",
      workspaceId: "ws_1",
      attemptId: "attempt_1",
    });
    expect(normalized).not.toHaveProperty("payload");
  });

  it("reads the payment facts, and copes with Razorpay's empty notes", () => {
    const raw = JSON.parse(body("subscription.charged", { notes: [], total_count: 120, paid_count: 2, remaining_count: 118, payment_method: "UPI", has_scheduled_changes: false }).toString("utf8"));
    raw.payload.payment = { entity: { id: "pay_1", status: "captured" } };
    expect(normalizeRazorpaySubscriptionEvent(raw, env)).toMatchObject({
      totalCount: 120, paidCount: 2, remainingCount: 118, paymentMethod: "upi", paymentCaptured: true, hasScheduledChanges: false, workspaceId: undefined, attemptId: undefined,
    });
  });

  it("ignores unknown event types but rejects malformed relevant events", () => {
    expect(normalizeRazorpaySubscriptionEvent({ event: "payment.authorized" }, env)).toBeNull();
    expect(() => normalizeRazorpaySubscriptionEvent({ event: "subscription.activated", payload: {} }, env)).toThrow("invalid_webhook_payload");
  });

  it("rejects older events and orders same-second events by lifecycle, never by event id", () => {
    const lastAt = new Date("2026-09-04T12:00:00Z");
    expect(isStaleProviderEvent(lastAt, "CANCELLED", new Date("2026-09-04T11:59:59Z"), "EXPIRED")).toBe(true);
    expect(isStaleProviderEvent(lastAt, "ACTIVE", new Date("2026-09-04T12:00:01Z"), "AUTHENTICATED")).toBe(false);
    // activated + charged commonly share a second: equal precedence always applies.
    expect(isStaleProviderEvent(lastAt, "ACTIVE", lastAt, "ACTIVE")).toBe(false);
    expect(isStaleProviderEvent(lastAt, "AUTHENTICATED", lastAt, "ACTIVE")).toBe(false);
    expect(isStaleProviderEvent(lastAt, "ACTIVE", lastAt, "AUTHENTICATED")).toBe(true);
    expect(isStaleProviderEvent(lastAt, "ACTIVE", lastAt, "PENDING")).toBe(false);
    expect(isStaleProviderEvent(lastAt, "HALTED", lastAt, "PENDING")).toBe(true);
    expect(isStaleProviderEvent(lastAt, "CANCELLED", lastAt, "ACTIVE")).toBe(true);
    expect(isStaleProviderEvent(lastAt, "CANCELLED", lastAt, "COMPLETED")).toBe(false);
    expect(isStaleProviderEvent(null, null, lastAt, "AUTHENTICATED")).toBe(false);
  });

  it("normalizes an unknown Razorpay plan id instead of rejecting the event", () => {
    const normalized = normalizeRazorpaySubscriptionEvent(JSON.parse(body("subscription.charged", { plan_id: "plan_retired" }).toString("utf8")), env);
    expect(normalized).toMatchObject({ providerPlanId: "plan_retired", linkarPlanId: null, interval: null });
  });

  it("verifies exact raw bytes and invalidates only after an applied event", async () => {
    const applyEvent = vi.fn().mockResolvedValue({ outcome: "applied", workspaceId: "ws_1" });
    const invalidate = vi.fn();
    const recordFailure = vi.fn().mockResolvedValue(undefined);
    const processor = createWebhookProcessor({ repository: { applyEvent, recordFailure }, env, invalidate, now: () => new Date("2026-09-04T12:00:00Z") });
    const rawBody = body();

    await expect(processor.process({ eventId: "evt_1", rawBody, signature: signature(rawBody) })).resolves.toEqual({ outcome: "applied" });
    expect(applyEvent).toHaveBeenCalledWith(expect.objectContaining({ eventId: "evt_1", payloadHash: expect.stringMatching(/^[a-f0-9]{64}$/) }));
    expect(invalidate).toHaveBeenCalledWith("ws_1");

    await expect(processor.process({ eventId: "evt_2", rawBody, signature: "0".repeat(64) })).rejects.toEqual(new WebhookError("invalid_webhook_signature"));
    // Anybody can send that, so it leaves no trace.
    expect(recordFailure).not.toHaveBeenCalled();

    applyEvent.mockRejectedValue(new Error("database away"));
    await expect(processor.process({ eventId: "evt_3", rawBody, signature: signature(rawBody) })).rejects.toThrow("database away");
    expect(recordFailure).toHaveBeenCalledWith(expect.objectContaining({ eventId: "evt_3", eventType: "subscription.activated", failureCode: "processing_failed" }));
  });
});
