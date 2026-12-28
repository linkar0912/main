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

  // Of two requests at the same moment, the later one may be saved first.
  it("run one at a time, also when the second one's clock is a moment behind", async () => {
    const workspaceId = await workspace();
    const { startsAt } = await redeem(await codeFor("creator"), workspaceId);
    const behind = createPremiumInviteService(prisma, () => new Date(Date.parse(startsAt) - 1));
    await expect(behind.redeem({ code: await codeFor("creator"), workspaceId, userId: "user_1" })).rejects.toThrow("premium_access_already_active");
  });

  it("are not made with a last day that has already passed", async () => {
    const label = `Test ${randomUUID()}`;
    const create = (expiresAt: Date) => service.create({ label, planKey: "growth", createdByUserId: "owner", expiresAt });
    await expect(create(new Date("2020-01-01"))).rejects.toMatchObject({ status: 422, code: "invite_expiry_past", publicMessage: expect.stringContaining("already passed") });
    expect(await prisma.premiumInviteCode.count({ where: { label } })).toBe(0);
    await expect(create(new Date(Date.now() + 60_000))).resolves.toMatchObject({ label });
  });

  it("can't be revoked once used, and the answer says what ends the access", async () => {
    const workspaceId = await workspace();
    const { id, code } = await service.create({ label: "Test", planKey: "growth", createdByUserId: "owner" });
    await redeem(code, workspaceId);
    await expect(service.revoke(id)).rejects.toMatchObject({ status: 409, code: "invite_code_used", publicMessage: "This code was already used, so revoking it changes nothing. “End access” ends the plan it gave." });
    await prisma.premiumInviteRedemption.update({ where: { codeId: id }, data: { expiresAt: new Date() } });
    await expect(service.revoke(id)).rejects.toMatchObject({ status: 409, code: "invite_code_used", publicMessage: "This code was already used, and the plan it gave has ended." });
    expect(await prisma.premiumInviteCode.findUniqueOrThrow({ where: { id } })).toMatchObject({ revokedAt: null });
    await expect(service.revoke("invite_missing")).rejects.toMatchObject({ status: 404, code: "invite_code_not_found" });
  });

  it("are either used or revoked, also when both are asked for at the same moment", async () => {
    const codes = await Promise.all(Array.from({ length: 6 }, () => service.create({ label: "Test", planKey: "creator", createdByUserId: "owner" })));
    const workspaces = await Promise.all(codes.map(() => workspace()));
    await Promise.allSettled(codes.flatMap(({ id, code }, index) => [redeem(code, workspaces[index]), service.revoke(id)]));
    const rows = await prisma.premiumInviteCode.findMany({ where: { id: { in: codes.map(({ id }) => id) } }, include: { redemption: true } });
    for (const row of rows) expect(Boolean(row.revokedAt)).toBe(!row.redemption);
  });

  it("stay on the list while they work or give access, however many are newer", async () => {
    const day = 86_400_000;
    const old = async (data: { expiresAt?: Date; revokedAt?: Date }, accessEnds?: Date) => {
      const id = `invite_${randomUUID()}`;
      await prisma.premiumInviteCode.create({ data: { id, codeHash: id, label: "Old", planId: "plan_growth", createdByUserId: "owner", createdAt: new Date("2020-01-01"), ...data } });
      if (accessEnds) await prisma.premiumInviteRedemption.create({ data: { id, codeId: id, workspaceId: await workspace(), redeemedByUserId: "user_1", planId: "plan_growth", startsAt: new Date("2020-01-01"), expiresAt: accessEnds } });
      return id;
    };
    const [soon, past] = [new Date(Date.now() + day), new Date(Date.now() - day)];
    const wanted = [await old({}), await old({ expiresAt: soon }), await old({}, soon), await old({ expiresAt: past }, soon)];
    const finished = [await old({ expiresAt: past }), await old({ revokedAt: past }), await old({}, past)];
    const newer = Array.from({ length: 100 }, () => `invite_${randomUUID()}`);
    await prisma.premiumInviteCode.createMany({ data: newer.map((id) => ({ id, codeHash: id, label: "Newer", planId: "plan_growth", createdByUserId: "owner", revokedAt: past })) });
    try {
      const listed = (await service.list()).map((item) => item.id);
      expect(new Set(listed).size).toBe(listed.length);
      expect(listed).toEqual(expect.arrayContaining(wanted));
      expect(listed.filter((id) => finished.includes(id))).toEqual([]);
    } finally {
      const ours = { in: [...wanted, ...finished, ...newer] };
      await prisma.premiumInviteRedemption.deleteMany({ where: { codeId: ours } });
      await prisma.premiumInviteCode.deleteMany({ where: { id: ours } });
    }
  });
});
