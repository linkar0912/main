import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();

describe.skipIf(!url)("invite codes on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { createPremiumInviteService } = await import("./premium-invite");
  const service = createPremiumInviteService(prisma);

  async function workspace(planId = "plan_free") {
    const id = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id, name: "Test", slug: id, entitlement: { create: { planId } } } });
    return id;
  }
  const codeFor = async (planKey: string) => (await service.create({ label: "Test", planKey, createdByUserId: "owner" })).code;
  const redeem = (code: string, workspaceId: string) => service.redeem({ code, workspaceId, userId: "user_1" });
  const waiting = (workspaceId: string, name: string, createdAt: string) => prisma.automation.create({
    data: {
      id: `automation_${randomUUID()}`, workspaceId, provider: "INSTAGRAM", name, definition: {}, status: "PAUSED", createdAt: new Date(createdAt),
      pausedAt: new Date(), pausedReason: name.startsWith("Plan") ? "plan_limit" : "customer",
    },
  });

  afterAll(async () => { await prisma.$disconnect(); });

  it("bring back what the smaller plan had paused, and only that", async () => {
    const workspaceId = await workspace();
    await waiting(workspaceId, "Plan 1", "2026-01-01");
    await waiting(workspaceId, "Switched off by hand", "2026-01-02");
    await expect(redeem(await codeFor("growth"), workspaceId)).resolves.toMatchObject({ plan: { key: "growth", name: "Growth" } });
    const rows = await prisma.automation.findMany({ where: { workspaceId }, orderBy: { createdAt: "asc" }, select: { status: true, pausedReason: true } });
    expect(rows).toEqual([{ status: "ACTIVE", pausedReason: null }, { status: "PAUSED", pausedReason: "customer" }]);
  });

  it("stay unused when they would add nothing, so their days are not lost", async () => {
    const [customer, other] = [await workspace("plan_agency"), await workspace()];
    const code = await codeFor("growth");
    await expect(redeem(code, customer)).rejects.toThrow("invite_code_not_needed");
    await expect(redeem(code, other)).resolves.toMatchObject({ workspaceId: other });
  });

  it("are named in Billing until the day they end", async () => {
    const { createPrismaBillingRepository } = await import("./repository");
    const workspaceId = await workspace();
    const repository = createPrismaBillingRepository();
    await expect(repository.getInviteAccess(workspaceId, new Date())).resolves.toBeNull();
    const { expiresAt } = await redeem(await codeFor("growth"), workspaceId);
    await expect(repository.getInviteAccess(workspaceId, new Date())).resolves.toEqual({ planName: "Growth", expiresAt: new Date(expiresAt) });
    await expect(repository.getInviteAccess(workspaceId, new Date(expiresAt))).resolves.toBeNull();
  });

  it("work once, also when two workspaces use the same one at the same moment", async () => {
    const workspaces = await Promise.all(Array.from({ length: 6 }, () => workspace()));
    const code = await codeFor("creator");
    const results = await Promise.allSettled(workspaces.map((id) => redeem(code, id)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    for (const result of results) if (result.status === "rejected") expect(String(result.reason)).toContain("invite_code_used");
  });

  it("run one at a time, also when a workspace uses several at the same moment", async () => {
    const workspaceId = await workspace();
    const codes = await Promise.all(Array.from({ length: 5 }, () => codeFor("creator")));
    const results = await Promise.allSettled(codes.map((code) => redeem(code, workspaceId)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    for (const result of results) if (result.status === "rejected") expect(String(result.reason)).toContain("premium_access_already_active");
    expect(await prisma.premiumInviteRedemption.count({ where: { workspaceId } })).toBe(1);
  });
});
