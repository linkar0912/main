import { randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;

describe.skipIf(!url)("incidents about payments, on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { loadBillingIncidents, reconcileWithBilling } = await import("./billing-incidents");

  // Far from every other test's dates, because these checks look at all workspaces.
  const NOW = new Date(Date.UTC(randomInt(3_000, 9_000), 5, 15, 12));
  const ago = (ms: number) => new Date(NOW.getTime() - ms);
  let workspaceId: string;
  const events: string[] = [];
  const mine = async (id: string, now = NOW) => (await loadBillingIncidents(now)).find(({ fingerprint }) => fingerprint.endsWith(id));
  const silent = async (now = NOW) => (await loadBillingIncidents(now)).find(({ fingerprint }) => fingerprint === "billing:webhooks:silent");

  async function checkout(data: object) {
    const id = `sub_${randomUUID()}`;
    await prisma.billingCheckoutAttempt.create({ data: { id: `checkout_${randomUUID()}`, workspaceId, planId: "plan_growth", interval: "MONTHLY", providerSubscriptionId: id, expiresAt: NOW, state: "READY", ...data } });
    return id;
  }
  async function event(data: object) {
    const id = `event_${randomUUID()}`;
    events.push(id);
    await prisma.billingWebhookEvent.create({ data: { id, eventId: id, eventType: "subscription.charged", providerCreatedAt: NOW, payloadHash: id, state: "PROCESSED", ...data } });
  }
  async function subscription(data: object) {
    const id = `billing_${randomUUID()}`;
    await prisma.billingSubscription.create({ data: { id, workspaceId, planId: "plan_growth", interval: "MONTHLY", providerSubscriptionId: `sub_${randomUUID()}`, providerPlanId: "plan_gm", providerStatus: "active", status: "ACTIVE", ...data } });
    return id;
  }

  beforeEach(async () => {
    workspaceId = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id: workspaceId, name: "Bloom", slug: workspaceId } });
  });
  afterEach(async () => {
    await prisma.workspace.delete({ where: { id: workspaceId } });
    await prisma.billingWebhookEvent.deleteMany({ where: { id: { in: events.splice(0) } } });
  });
  afterAll(async () => { await prisma.$disconnect(); });

  it("tells about a second subscription that was charged until it is over", async () => {
    const id = await checkout({ failureCode: "paid_second_subscription" });
    expect(await mine(id)).toMatchObject({ severity: "CRITICAL", source: "billing", title: "Bloom was charged twice", detail: expect.stringContaining("Cancel and refund it in the Razorpay dashboard.") });
    await prisma.billingCheckoutAttempt.updateMany({ where: { providerSubscriptionId: id }, data: { settledAt: ago(2 * DAY), failureCode: null } });
    expect(await mine(id)).toBeUndefined();
  });

  it("warns about a first payment that never came, and gets louder when that subscription is charged beside another", async () => {
    const id = await checkout({ failureCode: "payment_not_received", verifiedAt: ago(5 * DAY) });
    expect(await mine(id)).toMatchObject({ severity: "WARNING", source: "billing", title: "The first payment of Bloom has not arrived", detail: expect.stringMatching(/bank mandate failed\..*can choose a plan again.*in about a week\.$/) });
    await prisma.billingCheckoutAttempt.updateMany({ where: { providerSubscriptionId: id }, data: { failureCode: "paid_second_subscription" } });
    expect(await mine(id)).toMatchObject({ severity: "CRITICAL" });
    await prisma.billingCheckoutAttempt.updateMany({ where: { providerSubscriptionId: id }, data: { failureCode: "payment_not_received", settledAt: ago(HOUR) } });
    expect(await mine(id)).toBeUndefined();
  });

  it("tells about a charge after a cancellation for a week", async () => {
    const id = await checkout({ failureCode: "charged_after_cancel", settledAt: ago(DAY), state: "VERIFIED" });
    await prisma.$executeRaw`UPDATE "BillingCheckoutAttempt" SET "updatedAt" = ${ago(DAY)} WHERE "providerSubscriptionId" = ${id}`;
    expect(await mine(id)).toMatchObject({ title: "Bloom was charged after cancelling" });
    expect(await mine(id, new Date(NOW.getTime() + 7 * DAY))).toBeUndefined();
  });

  it("tells once about each subscription that belongs to no workspace, and not about what Linkar ignores rightly", async () => {
    const id = `sub_${randomUUID()}`;
    await event({ entityId: id, failureCode: "paid_unknown_workspace", receivedAt: ago(DAY) });
    await event({ entityId: id, failureCode: "paid_unknown_workspace", receivedAt: ago(HOUR) });
    const ignored = `sub_${randomUUID()}`;
    await event({ entityId: ignored, state: "IGNORED", receivedAt: ago(HOUR) });
    expect((await loadBillingIncidents(NOW)).filter(({ fingerprint }) => fingerprint.endsWith(id))).toHaveLength(1);
    expect(await mine(id)).toMatchObject({ severity: "CRITICAL", title: "Razorpay charged for a workspace that does not exist" });
    expect(await mine(ignored)).toBeUndefined();
    expect(await mine(id, new Date(NOW.getTime() + 8 * DAY))).toBeUndefined();
  });

  it("tells about a cancellation Razorpay has not confirmed within an hour", async () => {
    const id = await subscription({ unconfirmedAction: "cancel", unconfirmedAt: ago(HOUR / 2) });
    expect(await mine(id)).toBeUndefined();
    await prisma.billingSubscription.update({ where: { id }, data: { unconfirmedAt: ago(2 * HOUR) } });
    expect(await mine(id)).toMatchObject({ severity: "WARNING", title: "Razorpay has not confirmed a cancellation of Bloom" });
  });

  it("tells in one incident about all subscriptions Razorpay does not know, until each is settled", async () => {
    const others = await Promise.all(["Casa", "Dora"].map(async (name, index) => {
      const id = `workspace_${randomUUID()}`;
      await prisma.workspace.create({ data: { id, name, slug: id } });
      await prisma.billingSubscription.create({ data: {
        id: `billing_${id}`, workspaceId: id, planId: "plan_growth", interval: "MONTHLY", providerSubscriptionId: `sub_${id}`, providerPlanId: "plan_gm",
        providerStatus: "active", status: "ACTIVE", createdAt: new Date(NOW.getTime() + index + 1),
      } });
      return id;
    }));
    // Other test files leave rows of their own.
    const client = {
      billingCheckoutAttempt: prisma.billingCheckoutAttempt,
      billingWebhookEvent: prisma.billingWebhookEvent,
      billingSubscription: {
        findFirst: (args: object) => prisma.billingSubscription.findFirst(args),
        findMany: (args: { where?: object }) => prisma.billingSubscription.findMany({ ...args, where: { AND: [args.where ?? {}, { workspaceId: { in: [workspaceId, ...others] } }] } }),
      },
    } as never;
    const told = async () => (await loadBillingIncidents(NOW, client)).filter(({ fingerprint }) => fingerprint === "billing:subscriptions:unknown");
    const mark = (id: string, data: object = { providerStatus: "not_found" }) => prisma.billingSubscription.updateMany({ where: { workspaceId: id }, data });
    try {
      await subscription({ createdAt: NOW });
      expect(await told()).toEqual([]);
      await mark(workspaceId);
      expect(await told()).toMatchObject([{ severity: "WARNING", source: "billing", title: "Razorpay does not know the subscription of Bloom", detail: expect.stringMatching(/the plan stays on.*Razorpay keys.*“Stop the subscription” on the workspace’s page\.$/) }]);
      await mark(others[0]!);
      expect(await told()).toMatchObject([{ title: "Razorpay does not know the subscriptions of Bloom and Casa" }]);
      await mark(others[1]!);
      expect(await told()).toMatchObject([{ title: "Razorpay does not know the subscriptions of Bloom, Casa and others" }]);

      // Stopped by the operator, set to end, and known again.
      await mark(workspaceId, { status: "CANCELLED" });
      await mark(others[0]!, { cancelAtPeriodEnd: true });
      await mark(others[1]!, { providerStatus: "active" });
      expect(await told()).toEqual([]);
    } finally {
      await prisma.workspace.deleteMany({ where: { id: { in: others } } });
    }
  });

  describe("notices that do not arrive", () => {
    it("says nothing while nobody has paid", async () => {
      await checkout({ createdAt: ago(3 * HOUR) });
      await subscription({ currentPeriodStart: ago(20 * DAY), currentPeriodEnd: new Date(NOW.getTime() + 10 * DAY), paidThroughAt: new Date(NOW.getTime() + 10 * DAY), lastCheckedAt: ago(19 * DAY) });
      expect(await silent()).toBeUndefined();
    });

    it("tells when Linkar found a payment itself and nothing has come since", async () => {
      await checkout({ state: "VERIFIED", settledAt: ago(2 * HOUR), verifiedAt: ago(2 * HOUR) });
      expect(await silent()).toMatchObject({ severity: "WARNING", detail: expect.stringContaining("Check in the Razorpay dashboard that the webhook is switched on.") });
      // Within the hour a notice may simply be late.
      expect(await silent(ago(1.5 * HOUR))).toBeUndefined();
      await event({ receivedAt: ago(2 * HOUR + 60_000) });
      expect(await silent()).toBeUndefined();
    });

    it("tells about a renewal it had to ask for", async () => {
      const paid = { currentPeriodStart: ago(DAY + HOUR), currentPeriodEnd: new Date(NOW.getTime() + 29 * DAY), paidThroughAt: new Date(NOW.getTime() + 29 * DAY) };
      await event({ receivedAt: ago(5 * DAY) });
      await subscription({ ...paid, lastCheckedAt: ago(2 * HOUR) });
      expect(await silent()).toBeTruthy();
      await prisma.billingSubscription.updateMany({ where: { workspaceId }, data: { lastCheckedAt: null } });
      expect(await silent()).toBeUndefined();
    });
  });

  it("adds to the other incidents, and closes nothing while the billing tables can't be read", async () => {
    const id = await checkout({ failureCode: "paid_second_subscription" });
    const repository = {
      listActive: vi.fn(async () => [{ id: "1", fingerprint: `billing:payment:${id}`, severity: "CRITICAL" as const, status: "OPEN" as const }, { id: "2", fingerprint: "component:redis", severity: "CRITICAL" as const, status: "OPEN" as const }]),
      open: vi.fn(async () => ({ id: "3" })), refresh: vi.fn(async () => ({ id: "1" })), resolve: vi.fn(async (incident: string) => ({ id: incident })),
    };
    await reconcileWithBilling([], repository, NOW);
    expect(repository.refresh).toHaveBeenCalledWith("1", expect.objectContaining({ title: "Bloom was charged twice" }), NOW, false);
    expect(repository.resolve.mock.calls.map(([incident]) => incident)).toEqual(["2"]);

    repository.resolve.mockClear();
    const reading = vi.spyOn(prisma.billingWebhookEvent, "findFirst").mockRejectedValueOnce(new Error("timeout"));
    await reconcileWithBilling([], repository, NOW);
    expect(repository.resolve.mock.calls.map(([incident]) => incident)).toEqual(["2"]);
    reading.mockRestore();
  });
});
