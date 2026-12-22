import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();

describe.skipIf(!url)("what keeps running after a plan change", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { setBilledPlan } = await import("./billed-plan");
  const { answerFromFreedRoom } = await import("./freed-accounts");
  const { readWorkspaceEntitlement } = await import("@/src/lib/entitlements/repository");
  const { effectiveEntitlements } = await import("@/src/lib/entitlements/service");
  const NOW = new Date("2026-12-23T10:00:00Z");
  let workspaceId = "";

  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(async () => {
    workspaceId = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id: workspaceId, name: "Test", slug: workspaceId, entitlement: { create: { planId: "plan_growth" } } } });
  });

  const minute = (index: number) => new Date(Date.UTC(2026, 10, 1, 0, index));
  async function accounts(count: number) {
    const ids = Array.from({ length: count }, (_, index) => `ig_${workspaceId.slice(-12)}_${index}`);
    await prisma.instagramConnection.createMany({
      data: ids.map((igUserId, index) => ({ id: `connection_${randomUUID()}`, workspaceId, igUserId, username: `shop${index}`, accessTokenEncrypted: "x", connectedAt: minute(index) })),
    });
    return ids;
  }
  async function automations(count: number, igUserId?: (index: number) => string, data: Record<string, unknown> = {}) {
    await prisma.automation.createMany({
      data: Array.from({ length: count }, (_, index) => ({
        id: `automation_${randomUUID()}`, workspaceId, provider: "INSTAGRAM" as const, name: `Flow ${String(index).padStart(2, "0")}`, status: "ACTIVE" as const,
        definition: {}, instagramAccountId: igUserId?.(index) ?? null, createdAt: minute(index), ...data,
      })),
    });
  }
  async function sequences(count: number) {
    await prisma.automationSequence.createMany({
      data: Array.from({ length: count }, (_, index) => ({ id: `sequence_${randomUUID()}`, workspaceId, name: `Sequence ${String(index).padStart(2, "0")}`, status: "ACTIVE", steps: [], createdAt: minute(index) })),
    });
  }
  const billed = (planId: string, hadSubscription = true) => prisma.$transaction((transaction) => setBilledPlan(transaction, { workspaceId, planId, hadSubscription, now: NOW }));
  const running = async () => (await prisma.automation.findMany({ where: { workspaceId, status: "ACTIVE" }, orderBy: { createdAt: "asc" }, select: { name: true } })).map((row) => row.name);
  const answering = async () => (await prisma.instagramConnection.findMany({ where: { workspaceId, planLimitedAt: null }, orderBy: { connectedAt: "asc" }, select: { username: true } })).map((row) => row.username);
  const effective = async () => effectiveEntitlements((await readWorkspaceEntitlement(prisma, workspaceId, NOW))!);

  it("keeps the oldest up to the new limit and pauses the rest, without deleting anything", async () => {
    const ids = await accounts(5);
    await automations(12, (index) => ids[index % 5]!);
    await sequences(3);

    await billed("plan_free");

    // Free answers on one account: the automations of the other four wait with them.
    expect(await answering()).toEqual(["shop0"]);
    expect(await running()).toEqual(["Flow 00", "Flow 05", "Flow 10"]);
    expect(await prisma.automation.count({ where: { workspaceId, status: "PAUSED", pausedReason: "plan_limit", pausedAt: NOW } })).toBe(9);
    expect(await prisma.automationSequence.count({ where: { workspaceId, status: "PAUSED", pausedReason: "plan_limit" } })).toBe(3);
    expect(await prisma.instagramConnection.count({ where: { workspaceId, status: "CONNECTED" } })).toBe(5);
  });

  it("applies the number of automations too, oldest first", async () => {
    await automations(8);
    await billed("plan_free");
    expect(await running()).toEqual(["Flow 00", "Flow 01", "Flow 02", "Flow 03", "Flow 04"]);
  });

  it("brings back exactly what the plan had paused after an upgrade", async () => {
    const ids = await accounts(3);
    await automations(30, (index) => ids[index % 3]!);
    await automations(1, undefined, { name: "Switched off by hand", status: "PAUSED", pausedReason: "customer" });
    await sequences(2);
    await billed("plan_free");
    await billed("plan_creator");

    // Creator: two accounts and 20 automations.
    expect(await answering()).toEqual(["shop0", "shop1"]);
    expect(await running()).toHaveLength(20);
    expect(await prisma.automation.count({ where: { workspaceId, status: "ACTIVE", instagramAccountId: ids[2] } })).toBe(0);
    expect(await prisma.automationSequence.count({ where: { workspaceId, status: "ACTIVE" } })).toBe(2);

    await billed("plan_growth");
    expect(await answering()).toHaveLength(3);
    expect(await running()).toHaveLength(30);
    expect(await prisma.automation.findFirst({ where: { workspaceId, name: "Switched off by hand" } })).toMatchObject({ status: "PAUSED", pausedReason: "customer" });
    expect(await prisma.automation.count({ where: { workspaceId, status: "ACTIVE", pausedReason: { not: null } } })).toBe(0);
  });

  it("touches nothing when the plan stays the same or only grows", async () => {
    // Set up before limits were applied: more than the plan allows.
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { planId: "plan_free" } });
    await automations(30);
    await billed("plan_free");
    expect(await running()).toHaveLength(30);
    await billed("plan_creator");
    expect(await running()).toHaveLength(30);
    const { version } = await prisma.workspaceEntitlement.findUniqueOrThrow({ where: { workspaceId } });
    await billed("plan_creator");
    expect((await prisma.workspaceEntitlement.findUniqueOrThrow({ where: { workspaceId } })).version).toBe(version);
  });

  it("lets the next account answer when one is disconnected, with its own automations only", async () => {
    const ids = await accounts(3);
    await automations(3, (index) => ids[index]!);
    await automations(6);
    await billed("plan_free");
    expect(await answering()).toEqual(["shop0"]);

    await prisma.automation.updateMany({ where: { workspaceId, status: "ACTIVE" }, data: { status: "PAUSED", pausedReason: "customer" } });
    await prisma.instagramConnection.deleteMany({ where: { workspaceId, username: "shop0" } });
    const invalidate = vi.fn();
    await expect(answerFromFreedRoom({ now: NOW, invalidate, workspaceId })).resolves.toEqual({ accounts: 1, automations: 1 });
    // The regular check finds nothing more to do: the third still waits.
    await expect(answerFromFreedRoom({ now: NOW, invalidate, workspaceId })).resolves.toEqual({ accounts: 0, automations: 0 });

    expect(invalidate.mock.calls).toEqual([[workspaceId]]);
    expect(await answering()).toEqual(["shop1"]);
    expect(await prisma.automation.findMany({ where: { workspaceId, status: "ACTIVE" }, select: { instagramAccountId: true } })).toEqual([{ instagramAccountId: ids[1] }]);
  });

  it("keeps a plan the owner gave beside the paid one, and after it", async () => {
    // Given by hand before the customer ever paid.
    await billed("plan_creator", false);
    expect(await prisma.workspaceEntitlement.findUnique({ where: { workspaceId } })).toMatchObject({ planId: "plan_creator", grantPlanId: "plan_growth" });
    expect(await effective()).toMatchObject({ planKey: "growth", monthlyDeliveryLimit: 25_000 });
    await billed("plan_agency");
    expect(await effective()).toMatchObject({ planKey: "agency" });
    await billed("plan_free");
    expect(await effective()).toMatchObject({ planKey: "growth" });
  });

  it("recognises a plan the owner switched a paying customer to, from the audit trail", async () => {
    const audit = (action: string, before: object, after: object, minutes: number) => prisma.adminAuditEvent.create({ data: {
      id: `audit_${randomUUID()}`, requestId: randomUUID(), phase: "SUCCESS", actorUserId: "u", actorEmail: "e", sessionId: "s", action,
      targetType: "workspace", targetId: workspaceId, workspaceId, reason: "test", before, after, ipHash: "x", userAgent: "x", createdAt: minute(minutes),
    } });
    await audit("billing.webhook.apply", { planId: "plan_free" }, { planId: "plan_creator" }, 1);
    await audit("workspace.entitlement.update", { planId: "plan_creator" }, { plan: { id: "plan_growth" } }, 2);
    // A later change of the custom limits alone says nothing about the plan.
    await audit("workspace.entitlement.update", { planId: "plan_growth" }, { plan: { id: "plan_growth" } }, 3);
    await billed("plan_creator");
    expect(await prisma.workspaceEntitlement.findUnique({ where: { workspaceId } })).toMatchObject({ planId: "plan_creator", grantPlanId: "plan_growth" });
  });

  it("does not take a paid plan for a gift", async () => {
    await prisma.adminAuditEvent.create({ data: {
      id: `audit_${randomUUID()}`, requestId: randomUUID(), phase: "SUCCESS", actorUserId: "razorpay", actorEmail: "e", sessionId: "s", action: "billing.webhook.apply",
      targetType: "billing_subscription", targetId: "sub", workspaceId, reason: "test", before: { planId: "plan_free" }, after: { planId: "plan_growth" }, ipHash: "x", userAgent: "x",
    } });
    await billed("plan_free");
    expect(await prisma.workspaceEntitlement.findUnique({ where: { workspaceId } })).toMatchObject({ planId: "plan_free", grantPlanId: null });
  });

  it("treats limits given on a smaller plan as a minimum once the customer pays for more", async () => {
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { planId: "plan_free", overrides: { monthlyDeliveryLimit: 2_000, automationLimit: 8 } } });
    await billed("plan_growth", false);
    expect(await effective()).toMatchObject({ monthlyDeliveryLimit: 25_000, automationLimit: 50 });
    await billed("plan_free");
    expect(await effective()).toMatchObject({ monthlyDeliveryLimit: 2_000, automationLimit: 8 });
  });
});
