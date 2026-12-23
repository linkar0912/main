import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FakeRazorpay, razorpayTestEnv } from "@/src/test/fake-razorpay";
import { testDatabaseUrl } from "@/src/test/postgres";

const razorpay = vi.hoisted(() => ({ current: null as unknown, configured: true }));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/src/lib/env")>();
  return {
    ...original,
    getServerEnv: () => ({ ...original.getServerEnv(), platformOwnerUserIds: ["platform-owner"], razorpay: razorpay.configured ? razorpayTestEnv.razorpay : { ...razorpayTestEnv.razorpay, keySecret: undefined } }),
  };
});
// The real client with the stand-in's answers.
vi.mock("@/src/lib/billing/razorpay-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/src/lib/billing/razorpay-client")>();
  return { ...original, RazorpayClient: class { constructor() { return razorpay.current as never; } } };
});

const url = testDatabaseUrl();

describe.skipIf(!url)("a workspace's payments in the owner console, on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { createPrismaBillingRepository } = await import("@/src/lib/billing/repository");
  const { createBillingService } = await import("@/src/lib/billing/service");
  const { createBillingSync } = await import("@/src/lib/billing/sync");
  const { checkWorkspaceBilling, loadWorkspaceBilling, settleRenewalBeforeSuspending, stopWorkspaceRenewal } = await import("./workspace-billing");
  const { setAdminWorkspaceLifecycle } = await import("./workspace-service");
  const { loadAdminWorkspaceEntitlement, updateAdminWorkspaceEntitlement } = await import("./plan-service");
  const { getEntitlementService } = await import("@/src/lib/entitlements/service");
  const { createPrismaAdminAccountsRepository } = await import("./prisma-accounts-repository");

  const provider = new FakeRazorpay(() => new Date());
  razorpay.current = provider;
  let workspaceId: string;
  const service = () => createBillingService({
    repository: createPrismaBillingRepository(), provider, env: razorpayTestEnv, getEntitlements: async () => { throw new Error("not needed"); },
    sync: createBillingSync({ client: prisma, provider, env: razorpayTestEnv, invalidate: () => undefined }),
  });
  async function workspace(planId = "plan_free") {
    workspaceId = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id: workspaceId, name: "Shop", slug: workspaceId, entitlement: { create: { planId } } } });
  }
  async function paying(plan: "creator" | "growth" | "agency" = "growth") {
    const result = await service().createCheckout(workspaceId, plan, "MONTHLY");
    if (result.status !== "ready") throw new Error(result.status);
    const id = result.subscriptionId;
    provider.pay(id);
    await service().verifyCheckout(workspaceId, { paymentId: `pay_${id}`, subscriptionId: id, signature: provider.checkoutSignature(`pay_${id}`, id) });
    return id;
  }
  /** Cancelled, and the time that was paid for has passed. */
  const isOver = async (id: string) => {
    const [start, end] = [new Date(Date.now() - 60_000), new Date(Date.now() - 1_000)];
    provider.set(id, { status: "cancelled", start, end });
    await prisma.billingSubscription.update({ where: { workspaceId }, data: { currentPeriodStart: start, currentPeriodEnd: end, paidThroughAt: end } });
  };
  const suspend = (stopRenewal?: boolean, version = 1) => setAdminWorkspaceLifecycle(workspaceId, {
    action: "SUSPEND", version, reason: "Spam", actorUserId: "admin", beforeSuspending: async () => { await settleRenewalBeforeSuspending(workspaceId, stopRenewal); },
  });
  const statusOf = async () => (await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId } })).status;
  const entitlement = () => loadAdminWorkspaceEntitlement(workspaceId);
  const save = async (planId: string, overrides: object = {}) => updateAdminWorkspaceEntitlement(workspaceId, { planId, overrides, version: (await entitlement()).version });
  const enforced = () => { getEntitlementService().invalidateWorkspace(workspaceId); return getEntitlementService().getEffectiveEntitlements(workspaceId); };

  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(async () => { razorpay.configured = true; await workspace(); });

  describe("suspending", () => {
    it("asks what happens to a plan that renews", async () => {
      const id = await paying();
      await expect(suspend()).rejects.toMatchObject({ status: 409, code: "billing_choice_required" });
      expect(await statusOf()).toBe("ACTIVE");
      expect((await loadWorkspaceBilling(workspaceId)).subscription).toMatchObject({ subscriptionId: id, planName: "Growth", pricePaise: 49_900, nextPaymentAt: expect.any(String) });
    });

    it("stops the renewal first, then suspends", async () => {
      const id = await paying();
      await suspend(true);
      expect(await statusOf()).toBe("SUSPENDED");
      expect(provider.called("cancel").at(-1)?.input).toEqual({ id, atCycleEnd: true });
      expect((await loadWorkspaceBilling(workspaceId)).subscription).toMatchObject({ cancelAtPeriodEnd: true, nextPaymentAt: null });
    });

    it("suspends nothing when Razorpay can't be reached or refuses, and says so", async () => {
      await paying();
      provider.failNext("cancel", "unavailable");
      await expect(suspend(true)).rejects.toMatchObject({ status: 502, code: "provider_unavailable", publicMessage: expect.stringContaining("nothing was changed") });
      provider.failNext("cancel", "refused");
      await expect(suspend(true)).rejects.toMatchObject({ status: 409, code: "provider_refused" });
      expect(await statusOf()).toBe("ACTIVE");
      expect((await loadWorkspaceBilling(workspaceId)).subscription).toMatchObject({ cancelAtPeriodEnd: false });
      // The operator can still go ahead at once, and stop the payments later.
      await suspend(false);
      expect(await statusOf()).toBe("SUSPENDED");
      await expect(stopWorkspaceRenewal(workspaceId)).resolves.toBe("scheduled");
      expect((await loadWorkspaceBilling(workspaceId)).subscription).toMatchObject({ cancelAtPeriodEnd: true });
    });

    it("stops nothing for a workspace that may not be suspended or has changed since", async () => {
      await paying();
      const before = provider.called("cancel").length;
      await expect(suspend(true, 7)).rejects.toMatchObject({ code: "stale_version" });
      await prisma.workspaceMember.create({ data: { id: `member_${randomUUID()}`, workspaceId, userId: "platform-owner", email: "o@example.test", role: "OWNER" } });
      await expect(suspend(true)).rejects.toMatchObject({ code: "platform_owner_protected" });
      expect(provider.called("cancel")).toHaveLength(before);
    });

    it("needs no answer when nothing will be charged", async () => {
      await suspend();
      expect(await statusOf()).toBe("SUSPENDED");
      await workspace();
      await paying();
      await service().cancelRenewal(workspaceId);
      await suspend();
      expect(await statusOf()).toBe("SUSPENDED");
    });
  });

  describe("checking", () => {
    it("finds a payment whose notice never came", async () => {
      const result = await service().createCheckout(workspaceId, "creator", "MONTHLY");
      if (result.status !== "ready") throw new Error(result.status);
      provider.pay(result.subscriptionId);
      expect((await loadWorkspaceBilling(workspaceId)).subscription).toBeNull();
      await expect(checkWorkspaceBilling(workspaceId)).resolves.toMatchObject({ changed: 1, subscription: { planName: "Creator", status: "ACTIVE" } });
      await expect(checkWorkspaceBilling(workspaceId)).resolves.toMatchObject({ changed: 0 });
      expect(await enforced()).toMatchObject({ planKey: "creator" });
    });

    it("marks a subscription Razorpay does not know, and stopping it settles that", async () => {
      const id = await paying();
      provider.subscriptions.delete(id);
      await expect(checkWorkspaceBilling(workspaceId)).resolves.toMatchObject({ subscription: { subscriptionId: id, status: "ACTIVE", live: true, unknown: true, nextPaymentAt: null } });
      expect(await enforced()).toMatchObject({ planKey: "growth" });
      await expect(stopWorkspaceRenewal(workspaceId)).resolves.toBe("ended");
      const { subscription } = await loadWorkspaceBilling(workspaceId);
      expect(subscription).toMatchObject({ status: "CANCELLED", live: false });
      expect(subscription).not.toHaveProperty("unknown");
      // What was paid for stays.
      expect(await enforced()).toMatchObject({ planKey: "growth" });
    });

    it("says when Razorpay can't be reached or the keys are missing", async () => {
      await paying();
      provider.failNext("fetch", "unavailable");
      await expect(checkWorkspaceBilling(workspaceId)).rejects.toMatchObject({ code: "provider_unavailable" });
      razorpay.configured = false;
      await expect(checkWorkspaceBilling(workspaceId)).rejects.toMatchObject({ code: "billing_not_configured" });
    });

    it("lists a second subscription that was charged until it is over", async () => {
      const first = await service().createCheckout(workspaceId, "creator", "MONTHLY");
      if (first.status !== "ready") throw new Error(first.status);
      // The first checkout is still open in another tab when a second one is paid.
      await prisma.billingCheckoutAttempt.updateMany({ where: { providerSubscriptionId: first.subscriptionId }, data: { settledAt: new Date() } });
      await paying("growth");
      await prisma.billingCheckoutAttempt.updateMany({ where: { providerSubscriptionId: first.subscriptionId }, data: { settledAt: null } });
      provider.set(first.subscriptionId, { status: "created" });
      provider.pay(first.subscriptionId);
      await expect(checkWorkspaceBilling(workspaceId)).resolves.toMatchObject({
        subscription: { planName: "Growth" }, problems: [{ code: "paid_second_subscription", subscriptionId: first.subscriptionId }],
      });
      provider.set(first.subscriptionId, { status: "cancelled" });
      await expect(checkWorkspaceBilling(workspaceId)).resolves.toMatchObject({ problems: [] });
    });
  });

  describe("the owner's own plan and limits", () => {
    it("keeps a bigger plan beside the paid one, through renewals and after the subscription", async () => {
      const id = await paying("creator");
      await save("plan_growth");
      expect(await prisma.workspaceEntitlement.findUnique({ where: { workspaceId } })).toMatchObject({ planId: "plan_creator", grantPlanId: "plan_growth" });
      expect(await entitlement()).toMatchObject({ plan: { key: "creator" }, paidPlan: { key: "creator" }, grantPlan: { key: "growth" }, effectivePlan: { key: "growth" } });
      provider.endCycle(id);
      await checkWorkspaceBilling(workspaceId);
      expect(await enforced()).toMatchObject({ planKey: "growth", monthlyDeliveryLimit: 25_000 });

      await isOver(id);
      await checkWorkspaceBilling(workspaceId);
      expect(await prisma.workspaceEntitlement.findUnique({ where: { workspaceId } })).toMatchObject({ planId: "plan_free", grantPlanId: "plan_growth" });
      expect(await enforced()).toMatchObject({ planKey: "growth" });
      // Taking the gift back is a choice too.
      await save("plan_free");
      expect(await enforced()).toMatchObject({ planKey: "free" });
    });

    it("never takes away what a customer pays for", async () => {
      await paying("growth");
      await save("plan_creator");
      expect(await enforced()).toMatchObject({ planKey: "growth", automationLimit: 50 });
      await save("plan_growth");
      expect(await prisma.workspaceEntitlement.findUnique({ where: { workspaceId } })).toMatchObject({ planId: "plan_growth", grantPlanId: null });
    });

    it("sets a plan put in the paid one's place by hand apart again", async () => {
      await paying("creator");
      // How it was stored before gifts were kept apart.
      await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { planId: "plan_growth" } });
      expect(await entitlement()).toMatchObject({ plan: { key: "growth" }, paidPlan: { key: "creator" }, grantPlan: null });
      await save("plan_growth");
      expect(await prisma.workspaceEntitlement.findUnique({ where: { workspaceId } })).toMatchObject({ planId: "plan_creator", grantPlanId: "plan_growth" });
    });

    it("keeps a gift when the customer buys the same plan after an earlier subscription", async () => {
      const id = await paying("creator");
      await isOver(id);
      await checkWorkspaceBilling(workspaceId);
      await save("plan_growth");
      await prisma.adminAuditEvent.create({ data: {
        id: `audit_${randomUUID()}`, requestId: randomUUID(), phase: "SUCCESS", actorUserId: "u", actorEmail: "e", sessionId: "s", action: "workspace.entitlement.update",
        targetType: "workspace", targetId: workspaceId, workspaceId, reason: "Gift", before: { planId: "plan_free" }, after: { plan: { id: "plan_growth" } }, ipHash: "x", userAgent: "x",
      } });
      await paying("growth");
      expect(await prisma.workspaceEntitlement.findUnique({ where: { workspaceId } })).toMatchObject({ planId: "plan_growth", grantPlanId: "plan_growth" });
    });

    it("takes a higher number as an extra and a lower one as a restriction", async () => {
      await paying("growth");
      await save("plan_growth", { automationLimit: 60, monthlyDeliveryLimit: 10_000 });
      expect(await entitlement()).toMatchObject({ restrictions: ["monthlyDeliveryLimit"], effective: { automationLimit: 60, monthlyDeliveryLimit: 10_000 } });
      await prisma.$transaction((transaction) => import("@/src/lib/billing/billed-plan").then(({ setBilledPlan }) => setBilledPlan(transaction, { workspaceId, planId: "plan_agency", hadSubscription: true, now: new Date() })));
      expect(await enforced()).toMatchObject({ automationLimit: 100, monthlyDeliveryLimit: 10_000 });
    });

    it("pauses what no longer fits when the owner chooses a smaller plan, and brings it back", async () => {
      await save("plan_growth");
      await prisma.automation.createMany({ data: Array.from({ length: 7 }, (_, index) => ({ id: `automation_${randomUUID()}`, workspaceId, provider: "INSTAGRAM" as const, name: `Flow ${index}`, status: "ACTIVE" as const, definition: {}, createdAt: new Date(Date.UTC(2026, 10, 1, 0, index)) })) });
      await save("plan_free");
      expect(await prisma.automation.count({ where: { workspaceId, status: "PAUSED", pausedReason: "plan_limit" } })).toBe(2);
      await save("plan_growth");
      expect(await prisma.automation.count({ where: { workspaceId, status: "ACTIVE" } })).toBe(7);
    });

    it("shows exactly what is enforced while an invite code is active", async () => {
      const invite = async (planId: string) => {
        const codeId = `invite_${randomUUID()}`;
        await prisma.premiumInviteCode.create({ data: { id: codeId, codeHash: codeId, label: "Gift", planId, durationDays: 30, createdByUserId: "u" } as never });
        await prisma.premiumInviteRedemption.create({ data: { id: `redemption_${randomUUID()}`, codeId, workspaceId, planId, redeemedByUserId: "u", startsAt: new Date(Date.now() - 1_000), expiresAt: new Date(Date.now() + 86_400_000) } as never });
      };
      await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { automationLimit: 60, broadcastsEnabled: true } } });
      await invite("plan_creator");
      const same = async () => {
        const shown = await entitlement();
        const { planKey, planName, ...limits } = await enforced();
        expect(shown.effective).toEqual(limits);
        expect(shown.effectivePlan).toMatchObject({ key: planKey, name: planName });
        return shown;
      };
      expect((await same()).effective).toMatchObject({ automationLimit: 60, broadcastsEnabled: true });

      await workspace("plan_agency");
      await invite("plan_creator");
      expect(await same()).toMatchObject({ effective: { monthlyDeliveryLimit: 50_000 }, effectivePlan: { key: "agency" }, premiumPlan: { key: "creator" } });
    });

    it("refuses a plan somebody else changed meanwhile, and one that is retired", async () => {
      await expect(updateAdminWorkspaceEntitlement(workspaceId, { planId: "plan_growth", overrides: {}, version: 9 })).rejects.toMatchObject({ status: 409, code: "stale_version" });
      await expect(updateAdminWorkspaceEntitlement("workspace_missing", { planId: "plan_growth", overrides: {}, version: 1 })).rejects.toMatchObject({ status: 404, code: "workspace_entitlement_missing" });
      await expect(updateAdminWorkspaceEntitlement(workspaceId, { planId: "plan_missing", overrides: {}, version: 1 })).rejects.toMatchObject({ status: 404, code: "plan_not_found" });
    });
  });

  it("shows failed payments, gifts and limits that hold a customer back in the workspace list, and finds one by subscription", async () => {
    const accounts = createPrismaAdminAccountsRepository(prisma, {} as never, "secret");
    const listed = async (search: string) => (await accounts.listAdminWorkspaces({ search })).items;
    const id = await paying("creator");
    expect(await listed(id)).toMatchObject([{ id: workspaceId, planName: "Creator" }]);
    expect((await listed(id))[0]).not.toHaveProperty("paymentFailed");
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { automationLimit: 8 } } });
    expect(await listed(id)).toMatchObject([{ heldBack: true }]);
    // The same number, given while the customer was on Free, takes nothing away.
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrideFloors: ["automationLimit"] } });
    expect((await listed(id))[0]).not.toHaveProperty("heldBack");
    expect(await entitlement()).toMatchObject({ restrictions: [], effective: { automationLimit: 20 } });
    await save("plan_growth");
    await prisma.billingSubscription.update({ where: { workspaceId }, data: { status: "HALTED" } });
    expect(await listed(workspaceId)).toMatchObject([{ planName: "Growth", paymentFailed: true }]);
  });
});
