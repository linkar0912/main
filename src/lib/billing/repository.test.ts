import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createPrismaBillingRepository } from "./repository";

const claim = {
  workspaceId: "ws_1", planId: "plan_creator", interval: "MONTHLY" as const,
  now: new Date("2026-09-04T12:00:00Z"), expiresAt: new Date("2026-09-05T12:00:00Z"),
};

describe("billing repository concurrency", () => {
  it("retries a serializable checkout conflict and then waits for the winning claim", async () => {
    const transaction = {
      billingSubscription: { findUnique: vi.fn().mockResolvedValue(null) },
      billingCheckoutAttempt: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findFirst: vi.fn().mockResolvedValue({ id: "checkout_winner" }),
        create: vi.fn(),
      },
    };
    const client = {
      $transaction: vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error("serialization failure"), { code: "P2034" }))
        .mockImplementationOnce((operation: (tx: typeof transaction) => unknown) => operation(transaction)),
    };

    await expect(createPrismaBillingRepository(client as never).claimCheckout(claim)).resolves.toEqual({ kind: "processing", attemptId: "checkout_winner" });
    expect(client.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.billingCheckoutAttempt.create).not.toHaveBeenCalled();
  });

  it.each(["CREATED", "AUTHENTICATED", "ACTIVE", "PENDING", "HALTED", "PAUSED"])(
    "refuses a second checkout while the workspace subscription is %s",
    async (status) => {
      const transaction = {
        billingSubscription: { findUnique: vi.fn().mockResolvedValue({ status }) },
        billingCheckoutAttempt: { updateMany: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
      };
      const client = { $transaction: vi.fn((operation: (tx: typeof transaction) => unknown) => operation(transaction)) };

      await expect(createPrismaBillingRepository(client as never).claimCheckout(claim)).resolves.toEqual({ kind: "subscription_exists" });
      expect(transaction.billingCheckoutAttempt.create).not.toHaveBeenCalled();
    },
  );

  it.each(["CANCELLED", "COMPLETED", "EXPIRED"])("allows a new checkout after a %s subscription", async (status) => {
    const transaction = {
      billingSubscription: { findUnique: vi.fn().mockResolvedValue({ status }) },
      billingCheckoutAttempt: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "checkout_new" }),
      },
    };
    const client = { $transaction: vi.fn((operation: (tx: typeof transaction) => unknown) => operation(transaction)) };

    await expect(createPrismaBillingRepository(client as never).claimCheckout(claim)).resolves.toEqual({ kind: "create", attemptId: "checkout_new" });
  });
});
