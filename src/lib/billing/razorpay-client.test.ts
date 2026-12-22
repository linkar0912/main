import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { RazorpayClient, RazorpayError } = await import("./razorpay-client");

describe("RazorpayClient", () => {
  const fetchMock = vi.fn();
  const client = new RazorpayClient({
    keyId: "rzp_test_public",
    keySecret: "provider-secret",
    timeoutMs: 1_000,
    fetchImpl: fetchMock,
  });

  beforeEach(() => fetchMock.mockReset());

  it("creates a bounded subscription with only trusted internal notes", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: "sub_123",
      status: "created",
      plan_id: "plan_creator_monthly",
      customer_id: null,
      current_start: null,
      current_end: null,
    }), { status: 200 }));

    const subscription = await client.createSubscription({
      planId: "plan_creator_monthly",
      totalCount: 120,
      workspaceId: "ws_1",
      attemptId: "attempt_1",
    });

    expect(subscription).toMatchObject({ id: "sub_123", status: "created", planId: "plan_creator_monthly" });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.razorpay.com/v1/subscriptions",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: `Basic ${Buffer.from("rzp_test_public:provider-secret").toString("base64")}`,
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          plan_id: "plan_creator_monthly",
          total_count: 120,
          customer_notify: 1,
          notes: { workspace_id: "ws_1", attempt_id: "attempt_1" },
        }),
      }),
    );
  });

  it("schedules plan changes at cycle end", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: "sub_123",
      status: "active",
      plan_id: "plan_growth_annual",
    }), { status: 200 }));

    await client.updateSubscription({ subscriptionId: "sub_123", planId: "plan_growth_annual", when: "cycle_end" });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.razorpay.com/v1/subscriptions/sub_123",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          plan_id: "plan_growth_annual",
          schedule_change_at: "cycle_end",
          customer_notify: 1,
        }),
      }),
    );
  });

  it("schedules cancellation at cycle end", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: "sub_123", status: "active" }), { status: 200 }));

    await client.cancelSubscription("sub_123", { atCycleEnd: true });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.razorpay.com/v1/subscriptions/sub_123/cancel",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ cancel_at_cycle_end: 1 }) }),
    );
  });

  it("starts an upgrade at once and says how many payments are left when the billing period changes", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: "sub_123", status: "active", plan_id: "plan_growth_annual" }), { status: 200 }));

    await client.updateSubscription({ subscriptionId: "sub_123", planId: "plan_growth_annual", when: "now", remainingCount: 9 });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      plan_id: "plan_growth_annual", remaining_count: 9, schedule_change_at: "now", customer_notify: 1,
    });
  });

  it("can cancel at once, and closes a checkout for new payments after a given time", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ id: "sub_123", status: "cancelled" }), { status: 200 }));

    await client.cancelSubscription("sub_123", { atCycleEnd: false });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ cancel_at_cycle_end: 0 });

    await client.createSubscription({
      planId: "plan_creator_monthly", totalCount: 120, workspaceId: "ws_1", attemptId: "attempt_1", expireBy: new Date("2026-12-24T00:00:00.900Z"),
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({ expire_by: Date.parse("2026-12-24T00:00:00Z") / 1_000 });
  });

  it("reads the dates, the payment counts and the payment method of a subscription", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: "sub_123", status: "active", plan_id: "plan_creator_monthly", customer_id: "cust_1",
      current_start: 1_570_213_800, current_end: 1_572_892_200, charge_at: 1_572_892_200,
      total_count: 12, paid_count: 1, remaining_count: 11, payment_method: "UPI",
      has_scheduled_changes: false, change_scheduled_at: null, short_url: "https://rzp.io/i/abc", notes: [],
    }), { status: 200 }));

    await expect(client.fetchSubscription("sub_123")).resolves.toEqual({
      id: "sub_123", status: "active", planId: "plan_creator_monthly", customerId: "cust_1",
      currentStart: new Date(1_570_213_800_000), currentEnd: new Date(1_572_892_200_000), chargeAt: new Date(1_572_892_200_000),
      totalCount: 12, paidCount: 1, remainingCount: 11, paymentMethod: "upi",
      hasScheduledChanges: false, changeScheduledAt: undefined, shortUrl: "https://rzp.io/i/abc",
      workspaceId: undefined, attemptId: undefined,
    });
    expect(fetchMock).toHaveBeenCalledWith("https://api.razorpay.com/v1/subscriptions/sub_123", expect.objectContaining({ method: "GET" }));
    expect(fetchMock.mock.calls[0][1]).not.toHaveProperty("body");
  });

  it("finds the end of the last paid period in the invoices, not in an unpaid one", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ entity: "collection", items: [
      { status: "issued", billing_start: 1_597_084_200, billing_end: 1_599_762_600 },
      { status: "paid", billing_start: 1_594_405_800, billing_end: 1_597_084_200 },
      { status: "paid", billing_start: 1_591_878_205, billing_end: 1_594_405_800 },
    ] }), { status: 200 }));
    await expect(client.fetchPaidThrough("sub_123")).resolves.toEqual(new Date(1_597_084_200_000));

    fetchMock.mockResolvedValue(new Response(JSON.stringify({ entity: "collection", items: [] }), { status: 200 }));
    await expect(client.fetchPaidThrough("sub_123")).resolves.toBeNull();
  });

  it("answers null when no plan change is waiting", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      error: { code: "BAD_REQUEST_ERROR", description: "No Pending update for this subscription." },
    }), { status: 400 }));
    await expect(client.fetchScheduledChange("sub_123")).resolves.toBeNull();
  });

  // Descriptions as Razorpay's API reference lists them.
  it.each([
    ["subscriptions cannot be updated when payment mode is UPI", "payment_method"],
    ["You cannot update a Subscription authorised via UPI mode or Emandate.", "payment_method"],
    ["subscriptions cannot be updated when payment mode is emandate.", "payment_method"],
    ["Can't update Subscription when Subscription is not in Authenticated or Active state", "not_active"],
    ["Subscription is not cancellable in cancelled status.", "already_ended"],
    ["Subscription is not cancellable in expired status.", "already_ended"],
    ["Subscription cannot be cancelled since no billing cycle is going on.", "no_billing_cycle"],
    ["The subscription is in its final cycle and cannot be cancelled now.", "final_cycle"],
    ["The id provided does not exist", "not_found"],
    ["Something Razorpay has not documented", "other"],
  ])("tells the refusal %j apart from an outage", async (description, refusal) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { code: "BAD_REQUEST_ERROR", description } }), { status: 400 }));
    await expect(client.updateSubscription({ subscriptionId: "sub_123", planId: "plan_x", when: "now" }))
      .rejects.toMatchObject({ failure: "refused", refusal, status: 400, retryable: false });
  });

  it("tells a running operation, an outage and a lost answer apart", async () => {
    const change = () => client.updateSubscription({ subscriptionId: "sub_123", planId: "plan_x", when: "now" });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { description: "Request failed because another subscription operation is in progress." } }), { status: 400 }));
    await expect(change()).rejects.toMatchObject({ failure: "busy" });
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 429 }));
    await expect(change()).rejects.toMatchObject({ failure: "unavailable" });
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 401 }));
    await expect(change()).rejects.toMatchObject({ failure: "unavailable" });
    // Never left this server.
    fetchMock.mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }));
    await expect(change()).rejects.toMatchObject({ failure: "unavailable" });
    // Left, and may have been carried out.
    fetchMock.mockRejectedValueOnce(new DOMException("This operation was aborted", "AbortError"));
    await expect(change()).rejects.toMatchObject({ failure: "unconfirmed" });
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 504 }));
    await expect(change()).rejects.toMatchObject({ failure: "unconfirmed" });
    fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 200 }));
    await expect(change()).rejects.toMatchObject({ failure: "unconfirmed" });
    // Reading changes nothing, so a lost answer is only an outage.
    fetchMock.mockRejectedValueOnce(new DOMException("This operation was aborted", "AbortError"));
    await expect(client.fetchSubscription("sub_123")).rejects.toMatchObject({ failure: "unavailable" });
  });

  it("normalizes provider failures without exposing response bodies or credentials", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      error: { description: "secret provider diagnostic" },
    }), { status: 503 }));

    const error = await client.createSubscription({
      planId: "plan_creator_monthly",
      totalCount: 120,
      workspaceId: "ws_1",
      attemptId: "attempt_1",
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(RazorpayError);
    expect(error).toMatchObject({ code: "razorpay_request_failed", status: 503, retryable: true });
    expect(String(error)).not.toContain("secret provider diagnostic");
    expect(String(error)).not.toContain("provider-secret");
  });
});
