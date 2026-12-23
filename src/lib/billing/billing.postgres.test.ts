import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FakeRazorpay, razorpayTestEnv } from "@/src/test/fake-razorpay";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
const DAY = 86_400_000;

// Every rule about money here depends on transactions and stored state, so it
// runs against a real database, with a stand-in only for Razorpay itself.
describe.skipIf(!url)("billing on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { createPrismaBillingRepository } = await import("./repository");
  const { createBillingService } = await import("./service");
  const { planStep, shownSubscription } = await import("./subscription-words");
  const { createBillingSync } = await import("./sync");
  const { createPrismaBillingWebhookRepository, createWebhookProcessor } = await import("./webhook");
  const { reconcileBilling } = await import("./reconcile");
  const { sweepLapsedBillingEntitlements } = await import("./expiry-sweep");
  const { paymentFailedUntil } = await import("./failed-payment");
  const { createEntitlementService } = await import("@/src/lib/entitlements/service");
  const { createPrismaEntitlementRepository } = await import("@/src/lib/entitlements/repository");

  let clock: Date;
  let workspaceId: string;
  let razorpay: FakeRazorpay;
  const now = () => clock;
  const later = (days: number) => { clock = new Date(clock.getTime() + days * DAY); };
  const env = razorpayTestEnv;

  const effective = async () => createEntitlementService(createPrismaEntitlementRepository(prisma, now), now).getEffectiveEntitlements(workspaceId);
  const repository = createPrismaBillingRepository();
  const sync = () => createBillingSync({ client: prisma, provider: razorpay, env, invalidate: () => undefined });
  const service = () => createBillingService({ repository, provider: razorpay, sync: sync(), env, getEntitlements: effective, now });
  const reconcile = (force = false) => reconcileBilling({ client: prisma, repository, sync: sync(), service: service(), now, workspaceId, force });
  const processor = () => createWebhookProcessor({ repository: createPrismaBillingWebhookRepository(), env, invalidate: () => undefined, now });
  const deliver = (event: string, id: string, options?: Parameters<FakeRazorpay["webhook"]>[2]) => processor().process(razorpay.webhook(event, id, options));
  const sweep = () => sweepLapsedBillingEntitlements({ now: clock, invalidate: () => undefined, workspaceId });
  const row = () => prisma.billingSubscription.findUnique({ where: { workspaceId } });
  const plan = async () => (await prisma.workspaceEntitlement.findUniqueOrThrow({ where: { workspaceId } })).planId;
  const lastEvent = () => prisma.billingWebhookEvent.findFirst({ where: { workspaceId }, orderBy: { receivedAt: "desc" } });

  async function checkout(planKey: "creator" | "growth" | "agency" = "creator", interval: "MONTHLY" | "ANNUAL" = "MONTHLY") {
    const result = await service().createCheckout(workspaceId, planKey, interval);
    if (result.status !== "ready") throw new Error(result.status);
    return result.subscriptionId;
  }
  /** A customer who pays and whose webhooks arrive. */
  async function subscribed(planKey: "creator" | "growth" | "agency" = "creator", interval: "MONTHLY" | "ANNUAL" = "MONTHLY", method = "card") {
    const id = await checkout(planKey, interval);
    razorpay.pay(id, method);
    await deliver("subscription.activated", id);
    await deliver("subscription.charged", id, { captured: true });
    return id;
  }
  /** The Billing page as it is now, with what it sends when the customer agrees to a plan there. */
  async function openPage() {
    const subscription = (await service().getBillingView(workspaceId, "OWNER")).subscription!;
    const openedAt = clock;
    const agreed = (planKey: "creator" | "growth" | "agency", interval: "MONTHLY" | "ANNUAL") => {
      const step = planStep(subscription, { plan: planKey, interval }, openedAt);
      return { when: step?.action === "change" ? step.when : "now", shown: shownSubscription(subscription) } as const;
    };
    return {
      changePlan: (planKey: "creator" | "growth" | "agency", interval: "MONTHLY" | "ANNUAL") => service().changePlan(workspaceId, planKey, interval, agreed(planKey, interval)),
      startOver: (planKey: "creator" | "growth" | "agency", interval: "MONTHLY" | "ANNUAL") => service().startOver(workspaceId, planKey, interval, shownSubscription(subscription)),
    };
  }
  const changePlan = async (planKey: "creator" | "growth" | "agency", interval: "MONTHLY" | "ANNUAL") => (await openPage()).changePlan(planKey, interval);
  const startOver = async (planKey: "creator" | "growth" | "agency", interval: "MONTHLY" | "ANNUAL") => (await openPage()).startOver(planKey, interval);
  const reportPayment = (id: string, paymentId = "pay_1") => service().verifyCheckout(workspaceId, { paymentId, subscriptionId: id, signature: razorpay.checkoutSignature(paymentId, id) });

  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(async () => {
    clock = new Date("2026-12-01T10:00:00Z");
    razorpay = new FakeRazorpay(now);
    workspaceId = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id: workspaceId, name: "Test", slug: workspaceId, entitlement: { create: { planId: "plan_free" } } } });
  });

  describe("webhooks in any order", () => {
    it("gives the plan once paid, whichever of activated and charged comes first", async () => {
      for (const order of [["subscription.activated", "subscription.charged"], ["subscription.charged", "subscription.activated"]]) {
        await prisma.billingSubscription.deleteMany({ where: { workspaceId } });
        await prisma.billingCheckoutAttempt.deleteMany({ where: { workspaceId } });
        const id = await checkout();
        razorpay.pay(id);
        for (const event of order) await expect(deliver(event, id)).resolves.toEqual({ outcome: "applied" });
        expect(await plan()).toBe("plan_creator");
        expect(await row()).toMatchObject({ status: "ACTIVE", paidThroughAt: new Date("2027-01-01T10:00:00Z") });
      }
    });

    it("drops an older event, and one from the same second that says less", async () => {
      const id = await subscribed();
      await expect(deliver("subscription.authenticated", id)).resolves.toEqual({ outcome: "stale" });
      await expect(deliver("subscription.pending", id, { at: new Date(clock.getTime() - 60_000) })).resolves.toEqual({ outcome: "stale" });
      expect(await row()).toMatchObject({ status: "ACTIVE" });
      expect(await lastEvent()).toMatchObject({ state: "IGNORED" });
    });

    it("processes a repeated event once", async () => {
      const id = await checkout();
      razorpay.pay(id);
      const event = razorpay.webhook("subscription.charged", id);
      await expect(processor().process(event)).resolves.toEqual({ outcome: "applied" });
      await expect(processor().process(event)).resolves.toEqual({ outcome: "duplicate" });
      await expect(processor().process({ ...event, eventId: "evt_other" })).resolves.toEqual({ outcome: "duplicate" });
    });

    it("still counts a payment that is reported after the cancellation", async () => {
      const id = await checkout();
      razorpay.pay(id);
      const charged = razorpay.webhook("subscription.charged", id);
      razorpay.set(id, { status: "cancelled" });
      later(0.01);
      // Without its dates and counts, as in one of Razorpay's samples.
      await deliver("subscription.cancelled", id, { entity: { current_start: null, current_end: null, total_count: undefined, paid_count: undefined, remaining_count: undefined } });
      expect(await plan()).toBe("plan_free");
      await expect(processor().process(charged)).resolves.toEqual({ outcome: "applied" });
      expect(await plan()).toBe("plan_creator");
      await reconcile();
      expect(await plan()).toBe("plan_creator");
      expect(await row()).toMatchObject({ status: "CANCELLED", paidThroughAt: new Date("2027-01-01T10:00:00Z") });
    });

    it("lets a new subscription take over from an ended one, but not the old one's late news", async () => {
      const old = await subscribed();
      const lateCharge = razorpay.webhook("subscription.charged", old, { entity: { note: "late" } });
      razorpay.set(old, { status: "cancelled" });
      later(1);
      await deliver("subscription.cancelled", old);
      const fresh = await subscribed("growth");
      expect(await row()).toMatchObject({ providerSubscriptionId: fresh, status: "ACTIVE", cancelAtPeriodEnd: false });
      await expect(processor().process(lateCharge)).resolves.toEqual({ outcome: "ignored" });
      await expect(deliver("subscription.completed", old)).resolves.toEqual({ outcome: "ignored" });
      expect(await row()).toMatchObject({ providerSubscriptionId: fresh });
      expect(await plan()).toBe("plan_growth");
      expect(await prisma.billingWebhookEvent.count({ where: { workspaceId, failureCode: { not: null } } })).toBe(0);
    });

    it("keeps a trace of an event it could not process and takes it when Razorpay sends it again", async () => {
      const id = await checkout();
      razorpay.pay(id);
      const event = razorpay.webhook("subscription.charged", id);
      const broken = createWebhookProcessor({
        env, now, invalidate: () => undefined,
        repository: { ...createPrismaBillingWebhookRepository(), applyEvent: async () => { throw new Error("database away"); } },
      });
      await expect(broken.process(event)).rejects.toThrow("database away");
      expect(await prisma.billingWebhookEvent.findUnique({ where: { eventId: event.eventId } })).toMatchObject({ state: "FAILED", failureCode: "processing_failed", eventType: "subscription.charged" });
      await expect(processor().process(event)).resolves.toEqual({ outcome: "applied" });
      expect(await prisma.billingWebhookEvent.findMany({ where: { eventId: event.eventId } })).toMatchObject([{ state: "PROCESSED", failureCode: null }]);
      expect(await plan()).toBe("plan_creator");
    });

    it("gives the plan of the checkout when Razorpay names a plan that is no longer listed", async () => {
      const id = await checkout();
      razorpay.pay(id);
      razorpay.set(id, { planId: "plan_before_the_price_change_m" });
      await expect(deliver("subscription.charged", id)).resolves.toEqual({ outcome: "applied" });
      expect(await plan()).toBe("plan_creator");
      later(31);
      razorpay.endCycle(id);
      await deliver("subscription.charged", id);
      expect(await row()).toMatchObject({ planId: "plan_creator", interval: "MONTHLY", paidThroughAt: new Date("2027-02-01T10:00:00Z") });
    });

    it("tells the owner about money for a workspace that no longer exists, but not about other businesses' subscriptions", async () => {
      const id = await subscribed();
      const gone = workspaceId;
      const event = razorpay.webhook("subscription.charged", id, { at: new Date(clock.getTime() + 1_000) });
      await prisma.workspace.delete({ where: { id: gone } });
      await expect(processor().process(event)).resolves.toEqual({ outcome: "ignored" });
      expect(await prisma.billingWebhookEvent.findUnique({ where: { eventId: event.eventId } })).toMatchObject({ failureCode: "paid_unknown_workspace", entityId: id });

      const other = razorpay.webhook("subscription.charged", id, { at: new Date(clock.getTime() + 2_000), entity: { id: "sub_other", plan_id: "plan_of_another_shop", notes: [] } });
      await expect(processor().process(other)).resolves.toEqual({ outcome: "ignored" });
      expect(await prisma.billingWebhookEvent.findUnique({ where: { eventId: other.eventId } })).toMatchObject({ failureCode: null });
      await prisma.billingWebhookEvent.deleteMany({ where: { eventId: { in: [event.eventId, other.eventId] } } });
    });
  });

  describe("a failed or paused renewal", () => {
    it("keeps the plan five days past the last paid day, whatever dates the failure carries", async () => {
      for (const dates of ["new cycle", "old cycle", "none"]) {
        clock = new Date("2026-12-01T10:00:00Z");
        workspaceId = `workspace_${randomUUID()}`;
        await prisma.workspace.create({ data: { id: workspaceId, name: "Test", slug: workspaceId, entitlement: { create: { planId: "plan_free" } } } });
        const id = await subscribed("creator", "ANNUAL");
        expect(await paymentFailedUntil(workspaceId)).toBeNull();
        const paid = { current_start: Date.parse("2026-12-01T10:00:00Z") / 1_000, current_end: Date.parse("2027-12-01T10:00:00Z") / 1_000 };
        clock = new Date("2027-12-01T10:05:00Z");
        razorpay.endCycle(id, "failed");
        await deliver("subscription.pending", id, dates === "new cycle" ? {} : { entity: dates === "none" ? { current_start: null, current_end: null } : paid });
        expect(await plan(), dates).toBe("plan_creator");
        expect(await row(), dates).toMatchObject({ status: "PENDING", paidThroughAt: new Date("2027-12-01T10:00:00Z"), currentPeriodEnd: new Date("2027-12-01T10:00:00Z") });
        expect(await paymentFailedUntil(workspaceId), dates).toBe("2027-12-06T10:00:00.000Z");
        later(4);
        await sweep();
        expect(await plan(), dates).toBe("plan_creator");
        razorpay.set(id, { status: "halted" });
        await deliver("subscription.halted", id);
        later(1);
        await sweep();
        expect(await plan(), dates).toBe("plan_free");
      }
    });

    it("keeps a paused plan until the paid period ends, also when the event has no dates", async () => {
      const id = await subscribed();
      later(10);
      razorpay.set(id, { status: "paused" });
      await deliver("subscription.paused", id, { entity: { current_start: null, current_end: null } });
      expect(await plan()).toBe("plan_creator");
      later(22);
      await sweep();
      expect(await plan()).toBe("plan_free");
    });

    it("does not take a changed card for a payment", async () => {
      const id = await subscribed();
      clock = new Date("2027-01-01T10:05:00Z");
      razorpay.endCycle(id, "failed");
      await deliver("subscription.pending", id);
      later(6);
      await sweep();
      expect(await plan()).toBe("plan_free");
      razorpay.set(id, { status: "active" });
      await deliver("subscription.activated", id);
      expect(await row()).toMatchObject({ status: "PENDING", paidThroughAt: new Date("2027-01-01T10:00:00Z") });
      expect(await plan()).toBe("plan_free");
      // The next charge goes through: paid again.
      clock = new Date("2027-02-01T10:05:00Z");
      razorpay.endCycle(id);
      await deliver("subscription.charged", id, { captured: true });
      expect(await plan()).toBe("plan_creator");
      expect(await row()).toMatchObject({ status: "ACTIVE", paidThroughAt: new Date("2027-03-01T10:00:00Z") });
    });

    it("can be cancelled, and then replaced by a new subscription", async () => {
      const id = await subscribed();
      clock = new Date("2027-01-01T10:05:00Z");
      razorpay.endCycle(id, "failed");
      razorpay.set(id, { status: "halted" });
      await deliver("subscription.halted", id);
      await expect(service().createCheckout(workspaceId, "growth", "MONTHLY")).rejects.toMatchObject({ code: "subscription_exists" });
      await expect(service().cancelRenewal(workspaceId)).resolves.toEqual({ status: "ended" });
      expect(razorpay.called("cancel").at(-1)?.input).toEqual({ id, atCycleEnd: false });
      expect(await row()).toMatchObject({ status: "CANCELLED", unconfirmedAction: null });
      const fresh = await subscribed("growth");
      expect(await row()).toMatchObject({ providerSubscriptionId: fresh, status: "ACTIVE" });
      expect(await plan()).toBe("plan_growth");
    });

    it("sends the customer to Razorpay's own page to pay, and to no other address", async () => {
      const id = await subscribed();
      await expect(service().getPaymentPage(workspaceId)).resolves.toBe(`https://rzp.io/i/${id}`);
      vi.spyOn(razorpay, "fetchSubscription").mockResolvedValue({ id, status: "halted", shortUrl: "https://rzp.io.example.com/x" });
      await expect(service().getPaymentPage(workspaceId)).resolves.toBeNull();
    });
  });

  describe("a payment without a webhook", () => {
    it("counts as soon as the browser reports it", async () => {
      const id = await checkout("growth");
      razorpay.pay(id);
      await expect(reportPayment(id)).resolves.toEqual({ status: "active" });
      expect(await plan()).toBe("plan_growth");
      expect(await row()).toMatchObject({ providerSubscriptionId: id, status: "ACTIVE", checkoutVerifiedAt: clock });
      await expect(service().createCheckout(workspaceId, "creator", "MONTHLY")).rejects.toMatchObject({ code: "subscription_exists" });
      // The webhook that follows changes nothing.
      await deliver("subscription.activated", id);
      expect(await plan()).toBe("plan_growth");
    });

    it("is found later when Razorpay cannot be asked right away, and nothing else is sold until then", async () => {
      const id = await checkout();
      razorpay.pay(id);
      razorpay.failNext("fetch", "unavailable", { times: 2 });
      await expect(reportPayment(id)).resolves.toEqual({ status: "processing" });
      await expect(service().getBillingView(workspaceId, "OWNER")).resolves.toMatchObject({ paymentProcessing: true, subscription: null });
      await expect(service().createCheckout(workspaceId, "growth", "MONTHLY")).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(razorpay.called("create")).toHaveLength(1);
      later(0.01);
      await expect(reconcile()).resolves.toMatchObject({ changed: 1 });
      expect(await plan()).toBe("plan_creator");
      await expect(service().getBillingView(workspaceId, "OWNER")).resolves.toMatchObject({ paymentProcessing: false });
    });

    it("waits for a bank mandate that Razorpay confirms a day later", async () => {
      const id = await checkout();
      await expect(reportPayment(id)).resolves.toEqual({ status: "processing" });
      for (const wanted of ["creator", "growth"] as const) {
        await expect(service().createCheckout(workspaceId, wanted, "MONTHLY")).rejects.toMatchObject({ code: "payment_processing" });
      }
      later(1);
      razorpay.pay(id, "emandate");
      await reconcile();
      expect(await row()).toMatchObject({ status: "ACTIVE", paymentMethod: "emandate" });
    });

    describe("that never comes", () => {
      // The first debit of a bank mandate bounced; Razorpay leaves the subscription "created" and says nothing.
      const attempt = (id: string) => prisma.billingCheckoutAttempt.findUniqueOrThrow({ where: { providerSubscriptionId: id } });
      const view = () => service().getBillingView(workspaceId, "OWNER");

      it("keeps the customer waiting for five days, then they can choose again and the owner is told", async () => {
        const id = await checkout("growth");
        await reportPayment(id);
        later(4.9);
        await expect(reconcile()).resolves.toMatchObject({ checked: 1, problems: 0 });
        expect(await view()).toMatchObject({ paymentProcessing: true, paymentNotReceived: false });
        await expect(checkout("growth")).rejects.toMatchObject({ code: "payment_processing" });

        later(0.2);
        await expect(reconcile()).resolves.toMatchObject({ checked: 1, problems: 1 });
        expect(await attempt(id)).toMatchObject({ failureCode: "payment_not_received", settledAt: null });
        expect(await view()).toMatchObject({ paymentProcessing: false, paymentNotReceived: true });
        // Also for the same plan: what was signed and not paid is not offered a second time.
        const next = await checkout("growth");
        expect(next).not.toBe(id);
        expect(razorpay.answer(id).status).toBe("cancelled");
        expect(await view()).toMatchObject({ paymentProcessing: false, paymentNotReceived: false });
        razorpay.pay(next);
        await reportPayment(next, "pay_2");
        expect(await plan()).toBe("plan_growth");
      });

      it.each([["while it is watched", 8], ["when it was given up", 12.1]])("still gives the plan when it does come %s", async (_, days) => {
        const id = await checkout("growth");
        await reportPayment(id);
        later(days);
        // Given up in Linkar only.
        razorpay.failNext("cancel", "refused", { refusal: "other" });
        await reconcile();
        razorpay.pay(id, "emandate");
        await deliver("subscription.charged", id);
        expect(await plan()).toBe("plan_growth");
        expect(await attempt(id)).toMatchObject({ failureCode: null });
        expect(await view()).toMatchObject({ paymentNotReceived: false, subscription: { status: "ACTIVE" } });
        await reconcile(true);
        expect(await attempt(id)).toMatchObject({ state: "VERIFIED", failureCode: null, settledAt: clock });
      });

      it("ends the unpaid subscription a week after the owner was told", async () => {
        const id = await checkout("growth");
        await reportPayment(id);
        later(11.9);
        await reconcile();
        expect(razorpay.called("cancel")).toHaveLength(0);
        later(0.2);
        await reconcile();
        expect(razorpay.called("cancel").map((call) => call.input)).toEqual([{ id, atCycleEnd: false }]);
        expect(await attempt(id)).toMatchObject({ state: "EXPIRED", settledAt: clock });
        later(1);
        await expect(reconcile()).resolves.toMatchObject({ checked: 0 });
      });

      it.each([["pending", "told"], ["halted", "told"], ["paused", "told"], ["halted", "not told"]])("does not keep a customer who still has paid time from buying when the new subscription is %s and Linkar was %s", async (status, news) => {
        const old = await subscribed("creator", "ANNUAL");
        await service().cancelRenewal(workspaceId);
        const next = await startOver("growth", "MONTHLY");
        if (next.status !== "ready") throw new Error(next.status);
        expect(await row()).toMatchObject({ providerSubscriptionId: old, status: "CANCELLED" });
        await reportPayment(next.subscriptionId);
        later(1);
        razorpay.set(next.subscriptionId, { status, remaining: 119, start: clock, end: new Date(clock.getTime() + 31 * DAY) });
        if (news === "told") {
          await deliver(`subscription.${status}`, next.subscriptionId);
          expect(await attempt(next.subscriptionId)).toMatchObject({ failureCode: "payment_not_received", settledAt: null });
          expect(await view()).toMatchObject({ paymentProcessing: false, paymentNotReceived: true, entitlementPlanKey: "creator" });
        }

        const again = await checkout("growth");
        expect(razorpay.answer(next.subscriptionId).status).toBe("cancelled");
        razorpay.pay(again);
        await reportPayment(again, "pay_2");
        expect(await plan()).toBe("plan_growth");
      });

      it("waits just as long for a mandate that was signed without the browser saying so", async () => {
        await subscribed("creator", "ANNUAL");
        await service().cancelRenewal(workspaceId);
        const next = await startOver("growth", "MONTHLY");
        if (next.status !== "ready") throw new Error(next.status);
        razorpay.set(next.subscriptionId, { status: "authenticated" });
        later(4.9);
        await expect(checkout("growth")).rejects.toMatchObject({ code: "payment_processing" });
        later(0.2);
        await expect(checkout("growth")).resolves.toEqual(expect.any(String));
        expect(razorpay.answer(next.subscriptionId).status).toBe("cancelled");
      });
    });

    it("refuses a report with a wrong signature or for somebody else's checkout", async () => {
      const id = await checkout();
      await expect(service().verifyCheckout(workspaceId, { paymentId: "pay_1", subscriptionId: id, signature: "0".repeat(64) })).rejects.toMatchObject({ code: "invalid_checkout_signature" });
      await expect(reportPayment("sub_of_another_workspace")).rejects.toMatchObject({ code: "subscription_conflict" });
    });
  });

  describe("changing one's mind at checkout", () => {
    it("closes the first checkout at Razorpay and opens the other plan at once", async () => {
      const first = await checkout("creator");
      const second = await checkout("growth");
      expect(second).not.toBe(first);
      expect(razorpay.subscriptions.get(first)?.status).toBe("cancelled");
      expect(() => razorpay.pay(first)).toThrow();
      razorpay.pay(second);
      await reportPayment(second);
      expect(await plan()).toBe("plan_growth");
    });

    it("picks the same checkout up again for the same plan, also much later", async () => {
      const first = await checkout("creator");
      later(0.5);
      expect(await checkout("creator")).toBe(first);
      expect(razorpay.called("create")).toHaveLength(1);
    });

    it("opens a new checkout when the first one can hardly be paid any more", async () => {
      const first = await checkout("creator");
      later(23.4 / 24);
      expect(await checkout("creator")).toBe(first);
      later(0.2 / 24);
      const second = await checkout("creator");
      expect(second).not.toBe(first);
      expect(razorpay.answer(first).status).toBe("cancelled");
      expect(razorpay.called("create").at(-1)?.input).toMatchObject({ expireBy: new Date(clock.getTime() + DAY) });
    });

    it("sells another plan also when Razorpay will not end the first checkout, and still notices a payment there", async () => {
      const first = await checkout("creator");
      razorpay.failNext("cancel", "refused", { refusal: "other" });
      const second = await checkout("growth");
      expect(razorpay.answer(first).status).toBe("created");
      expect(await prisma.billingCheckoutAttempt.findUnique({ where: { providerSubscriptionId: first } })).toMatchObject({ state: "EXPIRED", settledAt: clock });

      // Paid in an old tab: the payment counts.
      razorpay.pay(first);
      await deliver("subscription.charged", first);
      expect(await plan()).toBe("plan_creator");
      await expect(service().createCheckout(workspaceId, "growth", "MONTHLY")).rejects.toMatchObject({ code: "subscription_exists" });
      // And when the other one is paid too, the owner hears of it.
      razorpay.pay(second);
      await deliver("subscription.charged", second);
      expect(await lastEvent()).toMatchObject({ entityId: second, failureCode: "paid_second_subscription" });
      expect(await prisma.billingCheckoutAttempt.findUnique({ where: { providerSubscriptionId: second } })).toMatchObject({ failureCode: "paid_second_subscription", settledAt: null });
    });

    it("tells the owner about a payment on a closed checkout beside the plan in use", async () => {
      const first = await checkout("creator");
      razorpay.failNext("cancel", "refused", { refusal: "other" });
      const second = await checkout("growth");
      razorpay.pay(second);
      await reportPayment(second);
      razorpay.pay(first);
      await deliver("subscription.charged", first);
      expect(await plan()).toBe("plan_growth");
      expect(await prisma.billingCheckoutAttempt.findUnique({ where: { providerSubscriptionId: first } })).toMatchObject({ failureCode: "paid_second_subscription", settledAt: null });
    });

    it("sells nothing while the old checkout cannot be closed or may just have been paid", async () => {
      const first = await checkout("creator");
      razorpay.failNext("cancel", "unavailable");
      await expect(service().createCheckout(workspaceId, "growth", "MONTHLY")).rejects.toMatchObject({ code: "provider_unavailable" });
      razorpay.pay(first);
      await expect(service().createCheckout(workspaceId, "growth", "MONTHLY")).rejects.toMatchObject({ code: "subscription_exists" });
      expect(await plan()).toBe("plan_creator");
      expect(razorpay.called("create")).toHaveLength(1);
    });

    it("leaves nothing to pay for a workspace that is being closed, and waits for a payment on its way", async () => {
      const open = await checkout();
      await service().closeOpenCheckouts(workspaceId);
      expect(razorpay.answer(open).status).toBe("cancelled");
      expect(await repository.getOpenCheckouts(workspaceId)).toEqual([]);

      const paid = await checkout();
      await reportPayment(paid);
      await expect(service().closeOpenCheckouts(workspaceId)).rejects.toMatchObject({ code: "payment_processing" });
      expect(razorpay.answer(paid).status).toBe("created");
      razorpay.pay(paid);
      await service().closeOpenCheckouts(workspaceId);
      expect(await row()).toMatchObject({ providerSubscriptionId: paid, status: "ACTIVE" });
    });

    it("never creates two subscriptions for requests sent at the same moment", async () => {
      const results = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => service().createCheckout(workspaceId, index % 2 ? "growth" : "creator", "MONTHLY")));
      const payable = [...razorpay.subscriptions.values()].filter((subscription) => subscription.status === "created");
      expect(payable).toHaveLength(1);
      expect(results.some((result) => result.status === "fulfilled" && result.value.status === "ready")).toBe(true);
    });

    it("sells only plans that are still offered", async () => {
      const offered = vi.spyOn(repository, "getOfferedPlanIds").mockResolvedValue(["plan_free", "plan_growth", "plan_agency"]);
      await expect(service().createCheckout(workspaceId, "creator", "MONTHLY")).rejects.toMatchObject({ code: "plan_unavailable" });
      await expect(service().getBillingView(workspaceId, "OWNER")).resolves.toMatchObject({ catalog: [{ key: "growth" }, { key: "agency" }] });
      offered.mockRestore();
      expect(razorpay.calls).toHaveLength(0);
    });

    it("tells the owner about a second subscription that was paid anyway", async () => {
      const first = await checkout("creator");
      // Sold before this was prevented, and given up here: both get paid.
      const second = await razorpay.createSubscription({ planId: "plan_gm", totalCount: 120, workspaceId, attemptId: "attempt_old" });
      await prisma.billingCheckoutAttempt.create({ data: { id: `checkout_${randomUUID()}`, workspaceId, planId: "plan_growth", interval: "MONTHLY", state: "EXPIRED", settledAt: clock, providerSubscriptionId: second.id, expiresAt: clock, createdAt: clock } });
      razorpay.pay(first);
      razorpay.pay(second.id);
      await deliver("subscription.charged", first);
      await expect(deliver("subscription.charged", second.id)).resolves.toEqual({ outcome: "ignored" });
      expect(await lastEvent()).toMatchObject({ entityId: second.id, failureCode: "paid_second_subscription" });
      expect(await row()).toMatchObject({ providerSubscriptionId: first });
      expect(await prisma.billingCheckoutAttempt.findUnique({ where: { providerSubscriptionId: second.id } })).toMatchObject({ failureCode: "paid_second_subscription", settledAt: null });
      later(1);
      await expect(reconcile()).resolves.toMatchObject({ problems: 1 });
      expect(await prisma.billingCheckoutAttempt.findUnique({ where: { providerSubscriptionId: second.id } })).toMatchObject({ failureCode: "paid_second_subscription", settledAt: null });
      // Once the owner has cancelled it at Razorpay, the matter is closed.
      razorpay.set(second.id, { status: "cancelled" });
      await reconcile(true);
      expect(await prisma.billingCheckoutAttempt.findUnique({ where: { providerSubscriptionId: second.id } })).toMatchObject({ failureCode: null, settledAt: clock });
    });
  });

  describe("cancelling", () => {
    it("runs the paid period to its end, and ends then even if no webhook ever says so", async () => {
      const id = await subscribed("agency");
      await expect(service().cancelRenewal(workspaceId)).resolves.toEqual({ status: "scheduled" });
      expect(await row()).toMatchObject({ status: "ACTIVE", cancelAtPeriodEnd: true, unconfirmedAction: null });
      expect(await plan()).toBe("plan_agency");
      clock = new Date("2027-01-02T11:00:00Z");
      razorpay.endCycle(id);
      await reconcile();
      expect(await row()).toMatchObject({ status: "CANCELLED" });
      expect(await plan()).toBe("plan_free");
    });

    it("ends a day after the paid period when Razorpay cannot be asked either", async () => {
      await subscribed("agency");
      await service().cancelRenewal(workspaceId);
      clock = new Date("2027-01-01T12:00:00Z");
      await sweep();
      expect(await plan()).toBe("plan_agency");
      later(1);
      await sweep();
      expect(await plan()).toBe("plan_free");
    });

    it("keeps the cancellation when an unrelated update arrives", async () => {
      const id = await subscribed();
      await service().cancelRenewal(workspaceId);
      later(1);
      await deliver("subscription.updated", id);
      expect(await row()).toMatchObject({ cancelAtPeriodEnd: true });
      await expect(changePlan("growth", "MONTHLY")).rejects.toMatchObject({ code: "subscription_ending" });
      expect(razorpay.called("update")).toHaveLength(0);
    });

    it("does not say that nothing happened when the answer is lost", async () => {
      const id = await subscribed();
      razorpay.failNext("cancel", "unconfirmed", { applied: true });
      await expect(service().cancelRenewal(workspaceId)).resolves.toEqual({ status: "scheduled" });
      expect(razorpay.subscriptions.get(id)?.cancelAtEnd).toBe(true);
    });

    it("keeps asking until Razorpay has confirmed it", async () => {
      const id = await subscribed();
      razorpay.failNext("cancel", "unconfirmed", { times: 2 });
      await expect(service().cancelRenewal(workspaceId)).resolves.toEqual({ status: "confirming" });
      expect(await row()).toMatchObject({ unconfirmedAction: "cancel", cancelAtPeriodEnd: true });
      await reconcile();
      expect(await row()).toMatchObject({ unconfirmedAction: null, cancelAtPeriodEnd: true });
      expect(razorpay.subscriptions.get(id)?.cancelAtEnd).toBe(true);
    });

    it("changes nothing when Razorpay is not reached", async () => {
      await subscribed();
      razorpay.failNext("cancel", "unavailable");
      await expect(service().cancelRenewal(workspaceId)).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(await row()).toMatchObject({ unconfirmedAction: null, cancelAtPeriodEnd: false });
    });

    it("asks again and tells the owner when the customer is charged after cancelling", async () => {
      const id = await subscribed();
      await service().cancelRenewal(workspaceId);
      razorpay.set(id, { cancelAtEnd: false });
      clock = new Date("2027-01-01T10:05:00Z");
      razorpay.endCycle(id);
      await deliver("subscription.charged", id);
      expect(await lastEvent()).toMatchObject({ failureCode: "charged_after_cancel" });
      expect(await row()).toMatchObject({ cancelAtPeriodEnd: true, unconfirmedAction: "cancel", paidThroughAt: new Date("2027-02-01T10:00:00Z") });
      expect(await plan()).toBe("plan_creator");
      await reconcile();
      expect(razorpay.subscriptions.get(id)?.cancelAtEnd).toBe(true);
      expect(await row()).toMatchObject({ unconfirmedAction: null });
    });
  });

  describe("changing the plan", () => {
    it("starts a bigger plan at once", async () => {
      const id = await subscribed("creator");
      later(9);
      await expect(changePlan("growth", "MONTHLY")).resolves.toEqual({ status: "changed" });
      expect(razorpay.called("update").at(-1)?.input).toEqual({ subscriptionId: id, planId: "plan_gm", when: "now", remainingCount: undefined });
      expect(await plan()).toBe("plan_growth");
      expect((await effective()).monthlyDeliveryLimit).toBe(25_000);
      expect(await row()).toMatchObject({ planId: "plan_growth", providerPlanId: "plan_gm", pendingPlanId: null, unconfirmedAction: null });
    });

    it.each(["MONTHLY", "ANNUAL"] as const)("keeps the bigger plan, billed %s, when the news of its payment comes late and still names the plan before", async (interval) => {
      const id = await subscribed("creator");
      later(9);
      // Razorpay charges the difference first and switches the plan after that.
      const charged = razorpay.webhook("subscription.charged", id, { captured: true });
      await expect(changePlan("growth", interval)).resolves.toEqual({ status: "changed" });
      const { paidThroughAt, currentPeriodStart, currentPeriodEnd } = (await row())!;
      await expect(processor().process(charged)).resolves.toEqual({ outcome: "applied" });
      expect(await plan()).toBe("plan_growth");
      expect(await row()).toMatchObject({ planId: "plan_growth", interval, paidThroughAt, currentPeriodStart, currentPeriodEnd });
    });

    it("lets a smaller plan wait for the end of the paid period, shows it, and can take it back", async () => {
      const id = await subscribed("growth");
      await expect(changePlan("creator", "MONTHLY")).resolves.toEqual({ status: "scheduled", startsAt: "2027-01-01T10:00:00.000Z" });
      await expect(service().getBillingView(workspaceId, "OWNER")).resolves.toMatchObject({
        entitlementPlanKey: "growth", subscription: { planId: "plan_growth", pendingPlanId: "plan_creator", pendingPlanName: "Creator", pendingInterval: "MONTHLY", unconfirmedAction: null },
      });
      // Razorpay may already name the new plan in an update; nothing is taken away early.
      await deliver("subscription.updated", id, { at: new Date(clock.getTime() + 1_000), entity: { plan_id: "plan_cm", has_scheduled_changes: true } });
      await deliver("subscription.updated", id, { at: new Date(clock.getTime() + 2_000), entity: { plan_id: "plan_cm" } });
      expect(await plan()).toBe("plan_growth");
      await expect(service().undoPlanChange(workspaceId)).resolves.toEqual({ status: "kept" });
      expect(razorpay.subscriptions.get(id)?.scheduled).toBeUndefined();
      expect(await row()).toMatchObject({ pendingPlanId: null, pendingInterval: null });

      await changePlan("creator", "MONTHLY");
      clock = new Date("2027-01-01T10:05:00Z");
      razorpay.endCycle(id);
      await deliver("subscription.charged", id);
      expect(await plan()).toBe("plan_creator");
      expect(await row()).toMatchObject({ planId: "plan_creator", pendingPlanId: null });
    });

    it("sends the number of payments left when the billing period changes", async () => {
      const id = await subscribed("creator", "ANNUAL");
      await expect(changePlan("creator", "MONTHLY")).resolves.toMatchObject({ status: "scheduled" });
      expect(razorpay.called("update").at(-1)?.input).toEqual({ subscriptionId: id, planId: "plan_cm", when: "cycle_end", remainingCount: 108 });
      await expect(changePlan("agency", "ANNUAL")).resolves.toMatchObject({ status: "changed" });
      expect(razorpay.called("undo")).toHaveLength(1);
    });

    it("starts a longer period of a bigger plan at once and counts it as paid", async () => {
      await subscribed("creator", "MONTHLY");
      later(10);
      await expect(changePlan("growth", "ANNUAL")).resolves.toEqual({ status: "changed" });
      expect(razorpay.called("update").at(-1)?.input).toMatchObject({ when: "now", remainingCount: 9 });
      expect(await row()).toMatchObject({ planId: "plan_growth", interval: "ANNUAL", paidThroughAt: new Date("2027-12-11T10:00:00Z") });
    });

    it("tells a refusal from an outage, and offers to start the new plan today", async () => {
      const id = await subscribed("creator", "MONTHLY", "upi");
      razorpay.failNext("update", "refused", { refusal: "payment_method" });
      await expect(changePlan("growth", "MONTHLY")).rejects.toMatchObject({ code: "change_refused" });
      razorpay.failNext("update", "unavailable");
      await expect(changePlan("growth", "MONTHLY")).rejects.toMatchObject({ code: "provider_unavailable" });
      razorpay.failNext("update", "busy");
      await expect(changePlan("growth", "MONTHLY")).rejects.toMatchObject({ code: "provider_busy" });
      expect(await row()).toMatchObject({ pendingPlanId: null, unconfirmedAction: null, cancelAtPeriodEnd: false });

      const started = await startOver("growth", "MONTHLY");
      if (started.status !== "ready") throw new Error(started.status);
      expect(razorpay.subscriptions.get(id)?.status).toBe("cancelled");
      // Nothing is lost before the new plan is paid.
      expect(await plan()).toBe("plan_creator");
      await sweep();
      expect(await plan()).toBe("plan_creator");
      razorpay.pay(started.subscriptionId, "upi");
      await reportPayment(started.subscriptionId);
      expect(await plan()).toBe("plan_growth");
      expect(await row()).toMatchObject({ providerSubscriptionId: started.subscriptionId, status: "ACTIVE", cancelAtPeriodEnd: false });
    });

    it("does not start over while the old subscription may still renew", async () => {
      await subscribed("creator");
      razorpay.failNext("cancel", "unconfirmed", { times: 2 });
      await expect(startOver("growth", "MONTHLY")).rejects.toMatchObject({ code: "not_confirmed" });
      expect(razorpay.called("create")).toHaveLength(1);
    });

    it("finds out what became of a change whose answer was lost", async () => {
      await subscribed("creator");
      razorpay.failNext("update", "unconfirmed", { applied: true });
      await expect(changePlan("growth", "MONTHLY")).resolves.toEqual({ status: "changed" });
      expect(await plan()).toBe("plan_growth");

      razorpay.failNext("update", "unconfirmed", { applied: true });
      razorpay.failNext("scheduled", "unavailable");
      await expect(changePlan("creator", "MONTHLY")).resolves.toEqual({ status: "confirming" });
      expect(await row()).toMatchObject({ pendingPlanId: "plan_creator", unconfirmedAction: "change_later" });
      await reconcile();
      expect(await row()).toMatchObject({ pendingPlanId: "plan_creator", unconfirmedAction: null });
    });

    it("drops an unconfirmed change that never happened, but not too early", async () => {
      await subscribed("creator");
      razorpay.failNext("update", "unconfirmed");
      await expect(changePlan("growth", "MONTHLY")).resolves.toEqual({ status: "confirming" });
      later(5 / 1_440);
      await reconcile();
      expect(await row()).toMatchObject({ pendingPlanId: "plan_growth", unconfirmedAction: "change_now" });
      later(11 / 1_440);
      await reconcile();
      expect(await row()).toMatchObject({ planId: "plan_creator", pendingPlanId: null, unconfirmedAction: null });
    });

    it("drops an unconfirmed change when Razorpay refuses to say how it stands", async () => {
      await subscribed("creator");
      razorpay.failNext("update", "unconfirmed");
      await changePlan("growth", "MONTHLY");
      razorpay.failNext("fetch", "refused", { times: 2 });
      await reconcile();
      expect(await row()).toMatchObject({ unconfirmedAction: "change_now" });
      later(16 / 1_440);
      await reconcile();
      expect(await row()).toMatchObject({ planId: "plan_creator", pendingPlanId: null, unconfirmedAction: null });
    });
  });

  // The release before this one took over the plan of a scheduled change as soon
  // as Razorpay named it. The workspace itself kept the plan that was paid for.
  describe("a scheduled change that was stored before its time", () => {
    type Choice = ["creator" | "growth" | "agency", "MONTHLY" | "ANNUAL"];
    const ids = ([key, interval]: Choice) => ({ planId: `plan_${key}`, interval, providerPlanId: env.razorpay.planIds[key][interval] });
    async function storedEarly(from: Choice, to: Choice, row: object = {}) {
      const id = await subscribed(...from);
      await razorpay.updateSubscription({ subscriptionId: id, planId: ids(to).providerPlanId, when: "cycle_end" });
      await prisma.billingSubscription.update({ where: { workspaceId }, data: { ...ids(to), pendingPlanId: ids(to).planId, pendingInterval: to[1], paidThroughAt: null, lastCheckedAt: null, ...row } });
      later(9);
      return id;
    }
    const inTrouble = () => prisma.$queryRaw<unknown[]>`
      SELECT s."workspaceId" FROM "BillingSubscription" s JOIN "WorkspaceEntitlement" e ON e."workspaceId" = s."workspaceId"
      WHERE s."workspaceId" = ${workspaceId} AND s."status" = 'ACTIVE' AND s."pendingPlanId" = s."planId" AND e."planId" <> s."planId"`;
    const renew = async (id: string) => {
      clock = new Date("2027-01-01T10:05:00Z");
      razorpay.endCycle(id);
      await deliver("subscription.charged", id);
    };

    it.each(["the plan in use", "the scheduled plan"])("leaves a bigger plan on until its period ends when Razorpay names %s", async (named) => {
      const id = await storedEarly(["growth", "MONTHLY"], ["creator", "MONTHLY"]);
      expect(await inTrouble()).toHaveLength(1);
      if (named === "the scheduled plan") {
        const fetchSubscription = razorpay.fetchSubscription.bind(razorpay);
        vi.spyOn(razorpay, "fetchSubscription").mockImplementationOnce(async (subscription) => ({ ...await fetchSubscription(subscription), planId: "plan_cm" }));
      }
      await reconcile();
      await sweep();
      expect(await inTrouble()).toHaveLength(0);
      expect(await plan()).toBe("plan_growth");
      expect((await service().getBillingView(workspaceId, "OWNER")).subscription).toMatchObject({ planName: "Growth", pendingPlanName: "Creator", paidThroughAt: "2027-01-01T10:00:00.000Z" });
      await renew(id);
      expect(await plan()).toBe("plan_creator");
      expect(await row()).toMatchObject({ planId: "plan_creator", pendingPlanId: null, paidThroughAt: new Date("2027-02-01T10:00:00Z") });
    });

    it("does so for a late webhook too, and when the release before stored it again later", async () => {
      const id = await storedEarly(["growth", "MONTHLY"], ["creator", "MONTHLY"]);
      await expect(deliver("subscription.charged", id, { at: new Date("2026-12-01T09:59:00Z"), entity: { plan_id: "plan_gm" } })).resolves.toEqual({ outcome: "applied" });
      expect(await plan()).toBe("plan_growth");
      await prisma.billingSubscription.update({ where: { workspaceId }, data: ids(["creator", "MONTHLY"]) });
      await deliver("subscription.updated", id, { entity: { plan_id: "plan_cm" } });
      expect(await plan()).toBe("plan_growth");
      expect(await row()).toMatchObject({ planId: "plan_growth", pendingPlanId: "plan_creator" });
    });

    it("lets a bigger plan wait as well, unless it has started and only the news of that was lost", async () => {
      const id = await storedEarly(["creator", "MONTHLY"], ["growth", "MONTHLY"]);
      await reconcile();
      expect(await plan()).toBe("plan_creator");
      expect(await row()).toMatchObject({ planId: "plan_creator", providerPlanId: "plan_cm", pendingPlanId: "plan_growth" });

      clock = new Date("2027-01-01T10:05:00Z");
      razorpay.endCycle(id);
      const { currentStart, currentEnd } = razorpay.answer(id);
      await prisma.billingSubscription.update({ where: { workspaceId }, data: { ...ids(["growth", "MONTHLY"]), currentPeriodStart: currentStart, currentPeriodEnd: currentEnd, paidThroughAt: null, lastCheckedAt: null } });
      await reconcile();
      expect(await plan()).toBe("plan_growth");
      expect(await row()).toMatchObject({ planId: "plan_growth", pendingPlanId: null });
    });

    it("knows the billing period in force, too", async () => {
      await storedEarly(["growth", "MONTHLY"], ["growth", "ANNUAL"]);
      await reconcile();
      expect((await service().getBillingView(workspaceId, "OWNER")).subscription).toMatchObject({ interval: "MONTHLY", pricePaise: 49_900, pendingPlanId: "plan_growth", pendingInterval: "ANNUAL" });
    });

    it("is not misled by a second change of mind", async () => {
      await storedEarly(["growth", "MONTHLY"], ["creator", "MONTHLY"], { pendingPlanId: "plan_growth" });
      await reconcile();
      expect(await plan()).toBe("plan_growth");
      expect(await row()).toMatchObject({ planId: "plan_growth", pendingPlanId: null });
    });

    it("keeps a plan the owner gave by hand apart from the one that is paid for", async () => {
      await storedEarly(["growth", "MONTHLY"], ["creator", "MONTHLY"]);
      await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { planId: "plan_agency" } });
      await prisma.adminAuditEvent.create({ data: {
        id: `audit_${randomUUID()}`, requestId: `req_${randomUUID()}`, phase: "SUCCESS", actorUserId: "owner", actorEmail: "owner@example.test", sessionId: "s",
        action: "workspace.entitlement.update", targetType: "workspace", targetId: workspaceId, workspaceId, reason: "favour", before: { planId: "plan_growth" }, after: { plan: { id: "plan_agency" } }, ipHash: "x", userAgent: "x",
      } });
      await reconcile();
      expect(await prisma.workspaceEntitlement.findUnique({ where: { workspaceId } })).toMatchObject({ planId: "plan_creator", grantPlanId: "plan_agency" });
    });
  });

  describe("a page that was left open", () => {
    it("charges nothing today when it said that the change waits, or for another plan than it showed", async () => {
      const id = await subscribed("agency");
      await changePlan("creator", "MONTHLY");
      const page = await openPage();
      // The smaller plan begins, so Growth is a bigger one now and would be charged at once.
      clock = new Date("2027-01-01T10:00:05Z");
      razorpay.endCycle(id);
      await deliver("subscription.charged", id);
      expect(await plan()).toBe("plan_creator");
      await expect(page.changePlan("growth", "MONTHLY")).rejects.toMatchObject({ code: "view_outdated" });
      expect(razorpay.called("update")).toHaveLength(1);
      expect(await row()).toMatchObject({ planId: "plan_creator", pendingPlanId: null, unconfirmedAction: null });
      await expect(changePlan("growth", "MONTHLY")).resolves.toEqual({ status: "changed" });
    });

    it("changes nothing after a renewal, because the amounts it named are for the time before", async () => {
      const id = await subscribed("creator");
      const page = await openPage();
      clock = new Date("2027-01-01T10:00:05Z");
      razorpay.endCycle(id);
      await deliver("subscription.charged", id);
      await expect(page.changePlan("growth", "MONTHLY")).rejects.toMatchObject({ code: "view_outdated" });
      expect(razorpay.called("update")).toHaveLength(0);
    });

    it("leaves a scheduled change alone when it does not know how things stand", async () => {
      const id = await subscribed("growth");
      const page = await openPage();
      await changePlan("creator", "MONTHLY");
      const asked = razorpay.calls.length;
      await expect(service().changePlan(workspaceId, "agency", "MONTHLY", { when: "cycle_end", shown: shownSubscription((await service().getBillingView(workspaceId, "OWNER")).subscription!) }))
        .rejects.toMatchObject({ code: "view_outdated" });
      expect(razorpay.calls).toHaveLength(asked);
      expect(razorpay.subscriptions.get(id)?.scheduled).toMatchObject({ planId: "plan_cm" });
      // The plan, the period and the paid date are the same, so an older page still says the right thing.
      await expect(page.changePlan("agency", "MONTHLY")).resolves.toEqual({ status: "changed" });
    });

    it("does not end a subscription that another device started after the failed payment", async () => {
      const first = await subscribed("growth");
      clock = new Date("2027-01-01T10:00:05Z");
      razorpay.endCycle(first, "failed");
      await deliver("subscription.pending", first);
      const page = await openPage();
      later(1);
      const second = await startOver("growth", "MONTHLY");
      if (second.status !== "ready") throw new Error(second.status);
      razorpay.pay(second.subscriptionId);
      await reportPayment(second.subscriptionId);

      await expect(page.startOver("growth", "MONTHLY")).rejects.toMatchObject({ code: "view_outdated" });
      expect(razorpay.answer(second.subscriptionId).status).toBe("active");
      expect(razorpay.called("create")).toHaveLength(2);
    });

    it("does not end a subscription whose failed payment went through after all", async () => {
      const id = await subscribed("creator");
      clock = new Date("2027-01-01T10:05:00Z");
      razorpay.endCycle(id, "failed");
      await deliver("subscription.pending", id);
      later(1);
      // Razorpay's own retry worked, and its webhook is late.
      razorpay.set(id, { status: "active", paid: 2, paidEnds: [new Date("2027-01-01T10:00:00Z"), new Date("2027-02-01T10:00:00Z")] });
      await expect(startOver("growth", "MONTHLY")).rejects.toMatchObject({ code: "view_outdated" });
      expect(razorpay.called("cancel")).toHaveLength(0);
      expect(razorpay.called("create")).toHaveLength(1);
      await expect(service().getBillingView(workspaceId, "OWNER")).resolves.toMatchObject({ subscription: { status: "ACTIVE", paidThroughAt: "2027-02-01T10:00:00.000Z" } });
    });

    it("ends nothing when Razorpay cannot be asked first, and sells the plan at once when there is nothing left to end", async () => {
      const id = await subscribed("creator");
      clock = new Date("2027-01-01T10:05:00Z");
      razorpay.endCycle(id, "failed");
      await deliver("subscription.pending", id);
      razorpay.failNext("fetch", "unavailable");
      await expect(startOver("growth", "MONTHLY")).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(razorpay.called("cancel")).toHaveLength(0);
      razorpay.set(id, { status: "cancelled" });
      await expect(startOver("growth", "MONTHLY")).resolves.toMatchObject({ status: "ready" });
      expect(razorpay.called("cancel")).toHaveLength(0);
    });
  });

  describe("the regular check", () => {
    it("finds a renewal whose webhook was lost, and leaves everything else alone", async () => {
      const id = await subscribed();
      later(5);
      await expect(reconcile()).resolves.toMatchObject({ checked: 0 });
      clock = new Date("2027-01-02T10:05:00Z");
      razorpay.endCycle(id);
      await expect(reconcile()).resolves.toMatchObject({ checked: 1, changed: 1 });
      expect(await row()).toMatchObject({ paidThroughAt: new Date("2027-02-01T10:00:00Z") });
      await expect(reconcile()).resolves.toMatchObject({ checked: 0 });
    });

    it("asks once about every older checkout, in case a payment for it was never reported", async () => {
      const paid = await checkout("growth");
      razorpay.pay(paid);
      later(20);
      await expect(reconcile()).resolves.toMatchObject({ checked: 1, changed: 1, problems: 0 });
      expect(await plan()).toBe("plan_growth");

      workspaceId = `workspace_${randomUUID()}`;
      await prisma.workspace.create({ data: { id: workspaceId, name: "Test", slug: workspaceId, entitlement: { create: { planId: "plan_free" } } } });
      await checkout("creator");
      later(20);
      await expect(reconcile()).resolves.toMatchObject({ checked: 1, changed: 0 });
      later(20);
      await expect(reconcile()).resolves.toMatchObject({ checked: 0 });
    });

    it("learns the paid date of a subscription from before it was kept, from the invoices if need be", async () => {
      const id = await subscribed();
      clock = new Date("2027-01-01T10:05:00Z");
      razorpay.endCycle(id, "failed");
      // As the earlier version stored it: the unpaid cycle's end, and no paid date.
      await prisma.billingSubscription.update({ where: { workspaceId }, data: { status: "PENDING", paidThroughAt: null, currentPeriodEnd: new Date("2027-02-01T10:00:00Z"), lastProviderEventAt: clock } });
      later(0.1);
      await reconcile();
      expect(razorpay.called("invoices")).toHaveLength(1);
      expect(await row()).toMatchObject({ status: "PENDING", paidThroughAt: new Date("2027-01-01T10:00:00Z") });
    });

    it("does not pass a repeated answer for a change", async () => {
      const id = await subscribed();
      clock = new Date("2027-01-01T10:05:00Z");
      razorpay.endCycle(id, "failed");
      await reconcile(true);
      const { updatedAt } = (await row())!;
      later(1);
      await reconcile();
      expect(await row()).toMatchObject({ status: "PENDING", updatedAt, lastCheckedAt: clock });
      razorpay.set(id, { status: "halted" });
      later(1);
      await reconcile();
      expect(await row()).toMatchObject({ status: "HALTED", lastCheckedAt: clock });
      expect((await row())!.updatedAt.getTime()).toBeGreaterThan(updatedAt.getTime());
    });

    it("stops when Razorpay cannot be reached", async () => {
      await subscribed();
      razorpay.failNext("fetch", "unavailable");
      await expect(reconcile(true)).resolves.toMatchObject({ checked: 1, unavailable: true });
    });

    it("counts every answer as asked, and an outage not", async () => {
      const id = await subscribed();
      clock = new Date("2027-01-02T10:05:00Z");
      razorpay.failNext("fetch", "unavailable");
      await expect(reconcile()).resolves.toMatchObject({ checked: 1, unavailable: true });
      expect(await row()).toMatchObject({ lastCheckedAt: null });

      razorpay.failNext("fetch", "refused");
      await expect(reconcile()).resolves.toMatchObject({ checked: 1, problems: 0, unavailable: false });
      expect(await row()).toMatchObject({ status: "ACTIVE", providerStatus: "active", lastCheckedAt: clock });
      await expect(reconcile()).resolves.toMatchObject({ checked: 0 });

      // A status Linkar has never heard of.
      razorpay.set(id, { status: "resting" });
      later(0.1);
      await expect(reconcile()).resolves.toMatchObject({ checked: 1 });
      await expect(reconcile()).resolves.toMatchObject({ checked: 0 });
      expect(await plan()).toBe("plan_creator");
    });

    describe("a subscription Razorpay does not know", () => {
      /** The server's keys are for another Razorpay account, or for test mode. Returns what puts them right. */
      function wrongKeys(id: string) {
        const subscription = razorpay.subscriptions.get(id)!;
        razorpay.subscriptions.delete(id);
        return () => { razorpay.subscriptions.set(id, subscription); };
      }

      it("is marked once, keeps its plan and is asked about once a day, so the others get their turn", async () => {
        const id = await subscribed("growth");
        // Never asked about, and no paid date, as from before that was kept.
        await prisma.billingSubscription.update({ where: { workspaceId }, data: { paidThroughAt: null } });
        const { updatedAt } = (await row())!;
        const rightKeys = wrongKeys(id);
        await expect(reconcile()).resolves.toEqual({ checked: 1, changed: 0, problems: 1, unavailable: false });
        expect(await row()).toMatchObject({ status: "ACTIVE", providerStatus: "not_found", lastCheckedAt: clock, updatedAt });
        await expect(reconcile()).resolves.toMatchObject({ checked: 0 });
        // Also after the paid period, when a known one is asked about every hour.
        later(40);
        await expect(reconcile()).resolves.toMatchObject({ checked: 1, problems: 1 });
        later(0.9);
        await expect(reconcile()).resolves.toMatchObject({ checked: 0 });
        await sweep();
        expect(await plan()).toBe("plan_growth");

        rightKeys();
        later(0.2);
        await expect(reconcile()).resolves.toMatchObject({ checked: 1, changed: 1, problems: 0 });
        expect(await row()).toMatchObject({ status: "ACTIVE", providerStatus: "active", paidThroughAt: new Date("2027-01-01T10:00:00Z") });
      });

      it("is over when the customer cancels it, and the owner hears if it is charged after all", async () => {
        const id = await subscribed("creator");
        const rightKeys = wrongKeys(id);
        later(3);
        await expect(service().cancelRenewal(workspaceId)).resolves.toEqual({ status: "ended" });
        expect(await row()).toMatchObject({ status: "CANCELLED", unconfirmedAction: null, paidThroughAt: new Date("2027-01-01T10:00:00Z") });
        expect(await plan()).toBe("plan_creator");
        await expect(reconcile()).resolves.toMatchObject({ checked: 0 });

        rightKeys();
        clock = new Date("2027-01-01T10:05:00Z");
        razorpay.endCycle(id);
        await deliver("subscription.charged", id, { captured: true });
        expect(await lastEvent()).toMatchObject({ failureCode: "charged_after_cancel" });
        await reconcile();
        expect(razorpay.subscriptions.get(id)).toMatchObject({ cancelAtEnd: true });
      });

      it("is over at the next check when it was set to end anyway", async () => {
        const id = await subscribed("creator");
        await service().cancelRenewal(workspaceId);
        wrongKeys(id);
        clock = new Date("2027-01-02T10:05:00Z");
        await reconcile();
        expect(await row()).toMatchObject({ status: "CANCELLED", cancelAtPeriodEnd: true });
        expect(await plan()).toBe("plan_free");
        later(30);
        await expect(reconcile()).resolves.toMatchObject({ checked: 0 });
      });

      it("keeps watching a payment it has proof of, so nobody pays twice", async () => {
        const id = await checkout("growth");
        await reportPayment(id);
        const rightKeys = wrongKeys(id);
        later(0.01);
        await expect(reconcile()).resolves.toEqual({ checked: 1, changed: 0, problems: 1, unavailable: false });
        await expect(service().getBillingView(workspaceId, "OWNER")).resolves.toMatchObject({ paymentProcessing: true });
        await expect(service().createCheckout(workspaceId, "growth", "MONTHLY")).rejects.toMatchObject({ code: "payment_processing" });
        // Every few minutes on the first day, then every hour.
        later(0.005);
        await expect(reconcile()).resolves.toMatchObject({ checked: 1 });
        later(1);
        await expect(reconcile()).resolves.toMatchObject({ checked: 1, problems: 1 });
        later(0.005);
        await expect(reconcile()).resolves.toMatchObject({ checked: 0 });

        rightKeys();
        razorpay.pay(id, "emandate");
        later(0.05);
        await expect(reconcile()).resolves.toMatchObject({ checked: 1, changed: 1, problems: 0 });
        expect(await plan()).toBe("plan_growth");
      });

      it("does not take back the alarm about a second subscription that was paid", async () => {
        await subscribed("creator");
        const { id } = await razorpay.createSubscription({ planId: "plan_gm", totalCount: 120, workspaceId, attemptId: "attempt_old" });
        await prisma.billingCheckoutAttempt.create({ data: { id: `checkout_${randomUUID()}`, workspaceId, planId: "plan_growth", interval: "MONTHLY", state: "READY", providerSubscriptionId: id, expiresAt: clock, createdAt: clock } });
        razorpay.pay(id);
        await deliver("subscription.charged", id);
        wrongKeys(id);
        later(0.3);
        await expect(reconcile()).resolves.toMatchObject({ checked: 1, problems: 1 });
        const alarm = () => prisma.billingCheckoutAttempt.findUnique({ where: { providerSubscriptionId: id } });
        expect(await alarm()).toMatchObject({ failureCode: "paid_second_subscription", settledAt: null });
        later(7);
        await reconcile();
        expect(await alarm()).toMatchObject({ settledAt: clock });
      });

      it("closes a checkout that can still be paid at Razorpay, not only in its own books", async () => {
        const id = await checkout("creator");
        const rightKeys = wrongKeys(id);
        later(0.01);
        await expect(reconcile()).resolves.toMatchObject({ checked: 1, problems: 0 });
        // The worker's keys were wrong, not those of the server that sells.
        rightKeys();
        await checkout("growth");
        expect(razorpay.answer(id).status).toBe("cancelled");
      });

      it("lets the customer buy again a week after a payment that never turned up", async () => {
        const id = await checkout();
        await reportPayment(id);
        wrongKeys(id);
        later(7.1);
        await expect(reconcile()).resolves.toMatchObject({ checked: 1, problems: 0 });
        await expect(service().getBillingView(workspaceId, "OWNER")).resolves.toMatchObject({ paymentProcessing: false });
        await expect(checkout("growth")).resolves.toEqual(expect.any(String));
      });

      it("does not keep the customer from starting over", async () => {
        wrongKeys(await subscribed("creator"));
        await expect(startOver("growth", "MONTHLY")).resolves.toMatchObject({ status: "ready" });
        expect(await row()).toMatchObject({ status: "CANCELLED" });
      });
    });

    it("asks Razorpay at most every few seconds while a page waits", async () => {
      await subscribed();
      await service().refreshBilling(workspaceId, "OWNER");
      await service().refreshBilling(workspaceId, "OWNER");
      expect(razorpay.called("fetch")).toHaveLength(1);
      later(10 / 86_400);
      await service().refreshBilling(workspaceId, "OWNER");
      expect(razorpay.called("fetch")).toHaveLength(2);
    });
  });

  describe("the regular sweep", () => {
    const store = (data: { status: "ACTIVE" | "PENDING" | "HALTED" | "PAUSED" | "CANCELLED" | "COMPLETED" | "EXPIRED"; paidThroughAt: Date | null; currentPeriodEnd?: Date | null }, planId = "plan_growth") =>
      prisma.$transaction([
        prisma.billingSubscription.create({ data: {
          id: `billing_${randomUUID()}`, workspaceId, planId: "plan_growth", interval: "MONTHLY", providerPlanId: "plan_gm",
          providerSubscriptionId: `sub_${randomUUID()}`, providerStatus: data.status.toLowerCase(), ...data,
        } }),
        prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { planId } }),
      ]);

    it.each(["CANCELLED", "PAUSED", "COMPLETED", "EXPIRED"] as const)("moves a %s subscription to Free once its paid period has ended, and only once", async (status) => {
      await store({ status, paidThroughAt: new Date(clock.getTime() - 1_000) });
      const invalidate = vi.fn();
      await expect(sweepLapsedBillingEntitlements({ now: clock, invalidate, workspaceId })).resolves.toEqual({ examined: 1, downgraded: 1, conflicts: 0 });
      expect(await plan()).toBe("plan_free");
      expect(invalidate).toHaveBeenCalledWith(workspaceId);
      expect(await prisma.adminAuditEvent.findMany({ where: { workspaceId } })).toMatchObject([{ action: "billing.subscription.lapse", before: { planId: "plan_growth" }, after: { planId: "plan_free" } }]);
      await expect(sweepLapsedBillingEntitlements({ now: clock, invalidate, workspaceId })).resolves.toEqual({ examined: 0, downgraded: 0, conflicts: 0 });
    });

    it("keeps the plan while the period runs, while it is paid, and through the days to fix a payment", async () => {
      for (const row of [
        { status: "CANCELLED", paidThroughAt: new Date(clock.getTime() + 1_000) },
        { status: "ACTIVE", paidThroughAt: new Date(clock.getTime() - 40 * DAY) },
        { status: "HALTED", paidThroughAt: new Date(clock.getTime() - 4 * DAY) },
        // Stored before the paid date was kept: the period's end still counts.
        { status: "CANCELLED", paidThroughAt: null, currentPeriodEnd: new Date(clock.getTime() + 1_000) },
      ] as const) {
        await prisma.billingSubscription.deleteMany({ where: { workspaceId } });
        await store(row);
        await expect(sweep()).resolves.toMatchObject({ downgraded: 0 });
        expect(await plan()).toBe("plan_growth");
      }
    });

    it("keeps a plan the owner gave by hand, whenever that was", async () => {
      // As the earlier version stored it: the owner's choice in the billed plan's place.
      await store({ status: "CANCELLED", paidThroughAt: new Date(clock.getTime() - 1_000) }, "plan_agency");
      await prisma.adminAuditEvent.create({ data: {
        id: `audit_${randomUUID()}`, requestId: `req_${randomUUID()}`, phase: "SUCCESS", actorUserId: "owner", actorEmail: "owner@example.test", sessionId: "s",
        action: "workspace.entitlement.update", targetType: "workspace", targetId: workspaceId, workspaceId, reason: "favour", before: { planId: "plan_growth" }, after: { plan: { id: "plan_agency" } }, ipHash: "x", userAgent: "x",
      } });
      await sweep();
      expect(await prisma.workspaceEntitlement.findUnique({ where: { workspaceId } })).toMatchObject({ planId: "plan_free", grantPlanId: "plan_agency" });
      expect((await effective()).planKey).toBe("agency");
      await expect(sweep()).resolves.toEqual({ examined: 0, downgraded: 0, conflicts: 0 });
    });

    it("goes on to the next page, and leaves a row that is being written for the next run", async () => {
      await store({ status: "CANCELLED", paidThroughAt: new Date(clock.getTime() - 1_000) });
      const busy = Object.create(prisma, { $transaction: { value: async () => { throw Object.assign(new Error("serialization failure"), { code: "P2034" }); } } });
      await expect(sweepLapsedBillingEntitlements({ client: busy, now: clock, workspaceId, batchSize: 1 })).resolves.toEqual({ examined: 1, downgraded: 0, conflicts: 1 });
      await expect(sweepLapsedBillingEntitlements({ now: clock, workspaceId, batchSize: 1, invalidate: () => undefined })).resolves.toEqual({ examined: 1, downgraded: 1, conflicts: 0 });
    });

    it("applies the limits again when an invite runs out", async () => {
      const codeId = `code_${randomUUID()}`;
      await prisma.premiumInviteCode.create({ data: { id: codeId, codeHash: codeId, label: "Test", planId: "plan_creator", createdByUserId: "owner" } });
      await prisma.premiumInviteRedemption.create({ data: { id: `red_${randomUUID()}`, codeId, workspaceId, planId: "plan_creator", redeemedByUserId: "owner", startsAt: clock, expiresAt: new Date(clock.getTime() + 30 * DAY) } });
      await prisma.automation.createMany({ data: Array.from({ length: 7 }, (_, index) => ({
        id: `${workspaceId}_a${index}`, workspaceId, name: `Automation ${index}`, status: "ACTIVE" as const, provider: "INSTAGRAM" as const, definition: {}, createdAt: new Date(clock.getTime() + index),
      })) });
      later(29);
      await sweep();
      expect(await prisma.automation.count({ where: { workspaceId, status: "ACTIVE" } })).toBe(7);
      later(1.1);
      await sweep();
      expect(await prisma.automation.count({ where: { workspaceId, status: "ACTIVE" } })).toBe(5);
      expect(await prisma.automation.count({ where: { workspaceId, status: "PAUSED", pausedReason: "plan_limit" } })).toBe(2);
      await sweep();
      expect(await prisma.automation.count({ where: { workspaceId, status: "ACTIVE" } })).toBe(5);
    });
  });

  it("shows plain members no payment identifiers and no missing settings", async () => {
    const id = await subscribed();
    const view = await service().getBillingView(workspaceId, "MEMBER");
    expect(view).not.toHaveProperty("billingMissing");
    expect(JSON.stringify(view)).not.toContain(id);
    expect(JSON.stringify(view)).not.toContain("cust_1");
    expect(view.subscription).toMatchObject({ planName: "Creator", pricePaise: 19_900, status: "ACTIVE" });
  });
});
