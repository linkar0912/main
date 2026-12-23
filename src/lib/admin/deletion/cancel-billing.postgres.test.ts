import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FakeRazorpay, razorpayTestEnv } from "@/src/test/fake-razorpay";
import { testDatabaseUrl } from "@/src/test/postgres";

const razorpay = vi.hoisted(() => ({ current: null as unknown, configured: true }));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/queue", () => ({ deleteQueuedWorkspaceEventsBatch: vi.fn(async () => undefined) }));
vi.mock("@/src/lib/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/src/lib/env")>();
  return {
    ...original,
    getServerEnv: () => ({ ...original.getServerEnv(), platformOwnerUserIds: [], razorpay: razorpay.configured ? razorpayTestEnv.razorpay : { ...razorpayTestEnv.razorpay, keySecret: undefined } }),
  };
});
vi.mock("@/src/lib/billing/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/billing/service")>()),
  createRazorpayClient: () => razorpay.current,
}));

const url = testDatabaseUrl();

describe.skipIf(!url)("deleting a workspace that pays, on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { createPrismaBillingRepository } = await import("@/src/lib/billing/repository");
  const { createBillingService } = await import("@/src/lib/billing/service");
  const { createBillingSync } = await import("@/src/lib/billing/sync");
  const { createDeletionJob, resetFailedDeletion } = await import("./repository");
  const { previewDeletion } = await import("./impact");
  const { processAdminDeletion } = await import("./processor");
  const { cancelWorkspaceBilling } = await import("./cancel-billing");

  let provider: FakeRazorpay;
  let workspaceId: string;
  const service = () => createBillingService({
    repository: createPrismaBillingRepository(), provider, env: razorpayTestEnv, getEntitlements: async () => { throw new Error("not needed"); },
    sync: createBillingSync({ client: prisma, provider, env: razorpayTestEnv, invalidate: () => undefined }),
  });
  async function checkout(plan: "creator" | "growth" = "growth") {
    const result = await service().createCheckout(workspaceId, plan, "MONTHLY");
    if (result.status !== "ready") throw new Error(result.status);
    return result.subscriptionId;
  }
  /** A customer who has paid. */
  async function paying() {
    const id = await checkout();
    provider.pay(id);
    await service().verifyCheckout(workspaceId, { paymentId: "pay_1", subscriptionId: id, signature: provider.checkoutSignature("pay_1", id) });
    return id;
  }
  async function deletion() {
    const target = { kind: "WORKSPACE" as const, id: workspaceId };
    const context = { owner: { userId: "admin", email: "admin@example.test" }, reason: "Customer asked", idempotencyKey: randomUUID() };
    return createDeletionJob({ target, preview: await previewDeletion(target), includeAuthUsers: false, context: context as never });
  }
  const exists = async () => await prisma.workspace.count({ where: { id: workspaceId } }) === 1;
  const jobOf = (id: string) => prisma.adminDeletionJob.findUniqueOrThrow({ where: { id } });
  const status = (id: string) => provider.answer(id).status;

  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(async () => {
    provider = new FakeRazorpay(() => new Date());
    Object.assign(razorpay, { current: provider, configured: true });
    workspaceId = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id: workspaceId, name: "Shop", slug: workspaceId, entitlement: { create: { planId: "plan_free" } } } });
  });

  it("shows the plan, the price and the next payment before anything is confirmed", async () => {
    const id = await paying();
    const { impact } = await previewDeletion({ kind: "WORKSPACE", id: workspaceId });
    expect(impact.billing).toMatchObject({ subscriptionId: id, live: true, planName: "Growth", interval: "MONTHLY", pricePaise: 49_900, nextPaymentAt: provider.answer(id).currentEnd!.toISOString() });
    expect(impact.structure?.subscriptionId).toBe(id);
    expect(impact.warnings[0]).toMatch(/^This customer has a paid plan: Growth, ₹499 a month, next payment on \d+ \w+ \d{4}\. Linkar first cancels it at Razorpay/);
  });

  it("stops the payments at once, deletes, and keeps the subscription's id with the job", async () => {
    const id = await paying();
    const job = await deletion();
    await expect(processAdminDeletion(job.id)).resolves.toEqual({ state: "COMPLETED" });
    expect(provider.called("cancel").map((call) => call.input)).toEqual([{ id, atCycleEnd: false }]);
    expect(status(id)).toBe("cancelled");
    expect(await exists()).toBe(false);
    expect((await jobOf(job.id)).impact).toMatchObject({ cancelledSubscriptionIds: [id], billing: { subscriptionId: id } });
  });

  it("deletes nothing while Razorpay can't be reached, and finishes on a retry", async () => {
    const id = await paying();
    const job = await deletion();
    provider.failNext("cancel", "unavailable", { times: 3 });
    provider.failNext("fetch", "unavailable", { times: 3 });
    // The pauses between the tries, without the wait.
    const timer = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", (run: () => void, ms?: number) => timer(run, ms === 2_000 || ms === 4_000 ? 1 : ms));
    try {
      await expect(processAdminDeletion(job.id)).rejects.toThrow("billing_provider_unavailable");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(provider.called("cancel")).toHaveLength(3);
    expect(await exists()).toBe(true);
    expect(await jobOf(job.id)).toMatchObject({ state: "FAILED", terminalErrorCode: "BILLING_PROVIDER_UNAVAILABLE", irreversibleAt: null });
    expect(status(id)).toBe("active");

    await resetFailedDeletion(job.id);
    await expect(processAdminDeletion(job.id)).resolves.toEqual({ state: "COMPLETED" });
    expect(status(id)).toBe("cancelled");
  });

  it("deletes nothing when Razorpay refuses, until the subscription has ended there", async () => {
    const id = await paying();
    const job = await deletion();
    provider.failNext("cancel", "refused");
    await expect(processAdminDeletion(job.id)).rejects.toThrow("billing_cancel_refused");
    expect(await exists()).toBe(true);
    // The operator ends it in the Razorpay dashboard and retries.
    provider.set(id, { status: "cancelled" });
    await resetFailedDeletion(job.id);
    await expect(processAdminDeletion(job.id)).resolves.toEqual({ state: "COMPLETED" });
  });

  it("deletes nothing while nobody has seen that Razorpay does not know the subscription", async () => {
    const id = await paying();
    const job = await deletion();
    // The worker's keys are for another account or for test mode, or it was only a test purchase.
    provider.subscriptions.delete(id);
    await expect(processAdminDeletion(job.id)).rejects.toThrow("billing_subscription_unknown");
    expect(await exists()).toBe(true);
    expect(await jobOf(job.id)).toMatchObject({ state: "FAILED", terminalErrorCode: "BILLING_SUBSCRIPTION_UNKNOWN", irreversibleAt: null });
    // The operator knows now, and goes on.
    await resetFailedDeletion(job.id);
    await expect(processAdminDeletion(job.id)).resolves.toEqual({ state: "COMPLETED" });
    expect(await exists()).toBe(false);
  });

  it("says before a deletion that Razorpay does not know the subscription, and then goes on without it", async () => {
    const id = await paying();
    provider.subscriptions.delete(id);
    // The regular check found out before.
    await createBillingSync({ client: prisma, provider, env: razorpayTestEnv, invalidate: () => undefined }).check(id, () => new Date()).catch(() => null);
    const { impact } = await previewDeletion({ kind: "WORKSPACE", id: workspaceId });
    expect(impact.warnings[0]).toBe("Razorpay does not know this customer’s subscription (Growth, ₹499 a month), so Linkar can’t cancel it. If it belongs to another Razorpay account, cancel it there first.");
    const job = await deletion();
    await expect(processAdminDeletion(job.id)).resolves.toEqual({ state: "COMPLETED" });
    expect(await exists()).toBe(false);
  });

  it("stops once for several workspaces, not once for each", async () => {
    const first = await paying();
    const others = [workspaceId];
    workspaceId = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id: workspaceId, name: "Shop", slug: workspaceId, entitlement: { create: { planId: "plan_free" } } } });
    const second = await paying();
    for (const id of [first, second]) provider.subscriptions.delete(id);
    await expect(cancelWorkspaceBilling([...others, workspaceId])).rejects.toThrow("billing_subscription_unknown");
    expect((await cancelWorkspaceBilling([...others, workspaceId])).sort()).toEqual([first, second].sort());
  });

  it("stops once for a payment it has proof of, also before Razorpay has confirmed it", async () => {
    const id = await checkout();
    await service().verifyCheckout(workspaceId, { paymentId: "pay_1", subscriptionId: id, signature: provider.checkoutSignature("pay_1", id) });
    provider.subscriptions.delete(id);
    await expect(cancelWorkspaceBilling([workspaceId])).rejects.toThrow("billing_subscription_unknown");
    await expect(cancelWorkspaceBilling([workspaceId])).resolves.toEqual([id]);
  });

  it("names the unknown subscription first when Razorpay can't be reached after that", async () => {
    const id = await paying();
    const { id: open } = await provider.createSubscription({ planId: "plan_cm", totalCount: 120, workspaceId, attemptId: "attempt_old" });
    await prisma.billingCheckoutAttempt.create({ data: { id: `checkout_${randomUUID()}`, workspaceId, planId: "plan_creator", interval: "MONTHLY", state: "READY", providerSubscriptionId: open, expiresAt: new Date() } });
    provider.subscriptions.delete(id);
    provider.failNext("cancel", "refused", { refusal: "not_found" });
    provider.failNext("cancel", "unavailable", { times: 3 });
    // A retry goes past the unknown one, so this is the only time the operator reads about it.
    await expect(cancelWorkspaceBilling([workspaceId], { waitMs: 0 })).rejects.toThrow("billing_subscription_unknown");
    await expect(cancelWorkspaceBilling([workspaceId])).resolves.toEqual([id, open]);
  });

  it("goes on without Razorpay when the customer had cancelled a subscription it does not know", async () => {
    const id = await paying();
    await service().cancelRenewal(workspaceId);
    provider.subscriptions.delete(id);
    await expect(cancelWorkspaceBilling([workspaceId])).resolves.toEqual([id]);
  });

  it("goes by how the subscription stands when the answer was lost", async () => {
    const id = await paying();
    provider.failNext("cancel", "unconfirmed", { applied: true });
    await expect(cancelWorkspaceBilling([workspaceId])).resolves.toEqual([id]);
    expect(provider.called("cancel")).toHaveLength(1);
    expect(await prisma.billingSubscription.findUnique({ where: { workspaceId } })).toMatchObject({ status: "CANCELLED" });
    // Asked again, there is nothing left to stop.
    await expect(cancelWorkspaceBilling([workspaceId])).resolves.toEqual([]);
  });

  it("ends one that is only going to end, and one whose payment failed", async () => {
    const id = await paying();
    await service().cancelRenewal(workspaceId);
    await expect(cancelWorkspaceBilling([workspaceId])).resolves.toEqual([id]);
    expect(status(id)).toBe("cancelled");

    workspaceId = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id: workspaceId, name: "Shop", slug: workspaceId, entitlement: { create: { planId: "plan_free" } } } });
    const failed = await paying();
    provider.endCycle(failed, "failed");
    await prisma.billingSubscription.update({ where: { workspaceId }, data: { status: "HALTED" } });
    await expect(cancelWorkspaceBilling([workspaceId])).resolves.toEqual([failed]);
    expect(status(failed)).toBe("cancelled");
  });

  it("closes a checkout that is still open, and lets one that was never paid stop nothing", async () => {
    const open = await checkout();
    await expect(cancelWorkspaceBilling([workspaceId])).resolves.toEqual([open]);
    expect(status(open)).toBe("cancelled");

    const stubborn = await checkout("creator");
    provider.failNext("cancel", "refused");
    const job = await deletion();
    await expect(processAdminDeletion(job.id)).resolves.toEqual({ state: "COMPLETED" });
    expect(status(stubborn)).toBe("created");
  });

  it("needs Razorpay's keys only when there is something to stop", async () => {
    razorpay.configured = false;
    await expect(cancelWorkspaceBilling([workspaceId])).resolves.toEqual([]);
    razorpay.configured = true;
    await paying();
    razorpay.configured = false;
    const job = await deletion();
    await expect(processAdminDeletion(job.id)).rejects.toThrow("billing_not_configured");
    expect(await exists()).toBe(true);
  });

  it("asks for a new preview when a plan was bought since, and goes on when one has ended", async () => {
    const before = await deletion();
    await paying();
    await expect(processAdminDeletion(before.id)).rejects.toThrow("impact_changed");
    expect(await exists()).toBe(true);
    await prisma.adminDeletionJob.update({ where: { id: before.id }, data: { state: "CANCELLED" } });

    const job = await deletion();
    await cancelWorkspaceBilling([workspaceId]);
    await expect(processAdminDeletion(job.id)).resolves.toEqual({ state: "COMPLETED" });
  });
});
