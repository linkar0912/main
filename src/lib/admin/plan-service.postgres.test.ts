import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();

describe.skipIf(!url)("plans, on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { createPrismaBillingRepository } = await import("@/src/lib/billing/repository");
  const { getEntitlementService } = await import("@/src/lib/entitlements/service");
  const { planAuditSnapshot } = await import("./audit-snapshots");
  const { bringBackAdminPlan, createAdminPlan, listAdminPlans, retireAdminPlan, updateAdminPlan, updateAdminWorkspaceEntitlement } = await import("./plan-service");

  const values = {
    name: "Scale", memberLimit: 5, automationLimit: 50, instagramConnectionLimit: 5, facebookConnectionLimit: 5, sequenceLimit: 25, monthlyBroadcastLimit: 10,
    monthlyDeliveryLimit: 25_000, sequencesEnabled: true, broadcastsEnabled: true, trackedLinksEnabled: true, teamEnabled: true, facebookEnabled: true, exportsEnabled: true,
  };
  let plan: Awaited<ReturnType<typeof createAdminPlan>>;
  async function workspace() {
    const id = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id, name: "Shop", slug: id, entitlement: { create: { planId: "plan_free" } } } });
    return id;
  }

  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(async () => { plan = await createAdminPlan({ ...values, key: `scale-${randomUUID().slice(0, 8)}` }); });

  it("is not sold or given out while retired, and can be brought back", async () => {
    const repository = createPrismaBillingRepository();
    expect(await repository.getOfferedPlanIds()).toContain(plan.id);
    const retired = await retireAdminPlan(plan.id, plan.version);
    expect(await repository.getOfferedPlanIds()).not.toContain(plan.id);
    const workspaceId = await workspace();
    await expect(updateAdminWorkspaceEntitlement(workspaceId, { planId: plan.id, overrides: {}, version: 1 })).rejects.toMatchObject({ status: 409, code: "plan_retired" });

    await expect(bringBackAdminPlan(plan.id, plan.version)).rejects.toMatchObject({ status: 409, code: "stale_version" });
    await expect(bringBackAdminPlan("plan_missing", 1)).rejects.toMatchObject({ status: 404, code: "plan_not_found" });
    await expect(bringBackAdminPlan(plan.id, retired.version)).resolves.toMatchObject({ isActive: true, version: retired.version + 1 });
    expect(await repository.getOfferedPlanIds()).toContain(plan.id);
    await expect(updateAdminWorkspaceEntitlement(workspaceId, { planId: plan.id, overrides: {}, version: 1 })).resolves.toMatchObject({ plan: { id: plan.id } });
    expect((await listAdminPlans()).find((item) => item.id === plan.id)).toMatchObject({ workspaceCount: 1 });
  });

  it("leaves a workspace that has it on it, also when its limits are changed", async () => {
    const workspaceId = await workspace();
    await updateAdminWorkspaceEntitlement(workspaceId, { planId: plan.id, overrides: {}, version: 1 });
    await retireAdminPlan(plan.id, plan.version);
    await expect(updateAdminWorkspaceEntitlement(workspaceId, { planId: plan.id, overrides: { automationLimit: 60 }, version: 2 }))
      .resolves.toMatchObject({ plan: { id: plan.id }, effective: { automationLimit: 60 } });
  });

  it("keeps Linkar's line on for a new plan, and as it is when a plan is saved without a word about it", async () => {
    expect(plan.linkarLineEnabled).toBe(true);
    const off = await updateAdminPlan(plan.id, { ...values, linkarLineEnabled: false, version: plan.version });
    expect(off.linkarLineEnabled).toBe(false);
    // What a console page opened before the release sends.
    const renamed = await updateAdminPlan(plan.id, { ...values, name: "Scale up", version: off.version });
    expect(renamed).toMatchObject({ name: "Scale up", linkarLineEnabled: false });
    expect(await planAuditSnapshot(plan.id)).toMatchObject({ name: "Scale up", linkarLineEnabled: false });
    expect((await listAdminPlans()).find((item) => item.id === plan.id)).toMatchObject({ linkarLineEnabled: false });
    expect(await updateAdminPlan(plan.id, { ...values, linkarLineEnabled: true, version: renamed.version })).toMatchObject({ linkarLineEnabled: true });
    expect(await createAdminPlan({ ...values, linkarLineEnabled: false, key: `quiet-${randomUUID().slice(0, 8)}` })).toMatchObject({ linkarLineEnabled: false });
  });

  it("has the line on for the plans that were there before, and for one the previous release creates", async () => {
    expect(await prisma.planDefinition.findMany({ where: { id: { in: ["plan_free", "plan_creator", "plan_growth", "plan_agency"] } }, select: { linkarLineEnabled: true } }))
      .toEqual(Array.from({ length: 4 }, () => ({ linkarLineEnabled: true })));
    // The previous release does not know the column, so it does not name it.
    const id = `plan_${randomUUID()}`;
    await prisma.$executeRaw`INSERT INTO "PlanDefinition" ("id", "key", "name", "updatedAt") VALUES (${id}, ${id}, 'Old', now())`;
    expect(await prisma.planDefinition.findUniqueOrThrow({ where: { id } })).toMatchObject({ linkarLineEnabled: true });
  });

  it("takes the line off for a workspace as soon as one of its plans is without it", async () => {
    const workspaceId = await workspace();
    const line = async () => {
      getEntitlementService().invalidateWorkspace(workspaceId);
      return getEntitlementService().getLinkarLineEnabled(workspaceId);
    };
    expect(await line()).toBe(true);
    const off = await updateAdminPlan(plan.id, { ...values, linkarLineEnabled: false, version: plan.version });
    // Beside the free plan it is on, as a gift; then as its only plan.
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { grantPlanId: plan.id } });
    expect(await line()).toBe(false);
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { planId: plan.id, grantPlanId: null, overrides: { automationLimit: 60 }, overrideFloors: ["automationLimit"] } });
    expect(await line()).toBe(false);
    await updateAdminPlan(plan.id, { ...values, linkarLineEnabled: true, version: off.version });
    expect(await line()).toBe(true);
  });

  it("still enforces a custom limit saved before there was a largest one", async () => {
    const workspaceId = await workspace();
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { monthlyDeliveryLimit: 5_000_000_000 } } });
    await expect(getEntitlementService().getEffectiveEntitlements(workspaceId)).resolves.toMatchObject({ monthlyDeliveryLimit: 2_147_483_647 });
  });
});
