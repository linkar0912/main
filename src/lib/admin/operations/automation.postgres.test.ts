import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestAutomation, createTestInstagramAccount, createTestWorkspace, TEST_DEFINITION } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

describe.skipIf(!url)("turning on and restoring a customer's automation, on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { executeAdminOperation } = await import("./service");
  const { createAdminOperationsRepository } = await import("./repository");
  const workspaceIds: string[] = [];
  let workspaceId = "";
  let account = "";

  beforeEach(async () => {
    workspaceId = await createTestWorkspace(prisma);
    workspaceIds.push(workspaceId);
    account = (await createTestInstagramAccount(prisma, workspaceId)).igUserId;
  });
  afterAll(async () => { await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } }); await prisma.$disconnect(); });

  const run = (row: { id: string; version: number }, action: string, input: Record<string, unknown> = {}) => executeAdminOperation("automation", row.id, { action, version: row.version, input }, "owner");
  const state = (id: string) => prisma.automation.findUniqueOrThrow({ where: { id }, select: { status: true, pausedReason: true, instagramAccountId: true, boundMediaId: true, version: true } });

  it("refuses to turn on one that has no connected account, with the reason the customer would get", async () => {
    const off = { status: "PAUSED" as const };
    const none = await createTestAutomation(prisma, workspaceId, off);
    const gone = await createTestAutomation(prisma, workspaceId, { ...off, instagramAccountId: "ig_GONE" });
    const page = await createTestAutomation(prisma, workspaceId, { ...off, provider: "FACEBOOK" });
    await expect(run(none, "activate")).rejects.toMatchObject({ status: 409, code: "activation_blocked", publicMessage: "Choose a connected Instagram account before switching this automation on." });
    await expect(run(gone, "activate")).rejects.toMatchObject({ status: 409, code: "activation_blocked", publicMessage: expect.stringContaining("is no longer connected") });
    await expect(run(page, "activate")).rejects.toMatchObject({ status: 409, code: "activation_blocked", publicMessage: "Choose a connected Facebook Page before switching this automation on." });
    for (const row of [none, gone, page]) expect(await state(row.id)).toMatchObject({ status: "PAUSED", version: 1 });
  });

  it("turns on one that is ready, and leaves a campaign on the post it is running on", async () => {
    const row = await createTestAutomation(prisma, workspaceId, { status: "PAUSED", pausedReason: "plan_limit", instagramAccountId: account, boundMediaId: "post_1" });
    await run(row, "activate");
    expect(await state(row.id)).toEqual({ status: "ACTIVE", pausedReason: null, instagramAccountId: account, boundMediaId: "post_1", version: 2 });
    await run({ id: row.id, version: 2 }, "pause");
    // Whoever paused it here, a person has to switch it on again.
    expect(await state(row.id)).toMatchObject({ status: "PAUSED", pausedReason: "customer" });
  });

  it("respects the plan's limit on live automations", async () => {
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { automationLimit: 1 } } });
    await createTestAutomation(prisma, workspaceId, { instagramAccountId: account });
    const second = await createTestAutomation(prisma, workspaceId, { instagramAccountId: account, status: "PAUSED" });
    await expect(run(second, "activate")).rejects.toMatchObject({ status: 409, code: "limit_reached", publicMessage: "This workspace's plan allows 1 live automation, and 1 is on already. Pause another one first, or raise the workspace's limit." });
    expect(await state(second.id)).toMatchObject({ status: "PAUSED" });
  });

  it("keeps to the limit when several are turned on at the same moment", async () => {
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { automationLimit: 3 } } });
    const rows = await Promise.all(Array.from({ length: 8 }, () => createTestAutomation(prisma, workspaceId, { instagramAccountId: account, status: "PAUSED" })));
    const results = await Promise.allSettled(rows.map((row) => run(row, "activate")));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
    for (const result of results) if (result.status === "rejected") expect(result.reason).toMatchObject({ status: 409, code: "limit_reached" });
    expect(await prisma.automation.count({ where: { workspaceId, status: "ACTIVE" } })).toBe(3);
  });

  it("refuses an account the plan has no room for, where nothing would be answered", async () => {
    const waiting = (await createTestInstagramAccount(prisma, workspaceId, { planLimitedAt: new Date() })).igUserId;
    const refusal = { status: 409, code: "account_over_limit", publicMessage: "This workspace's plan has no room for this Instagram account, so nothing is answered there. Disconnect another one first, or raise the workspace's limit." };
    const off = await createTestAutomation(prisma, workspaceId, { instagramAccountId: waiting, status: "PAUSED" });
    await expect(run(off, "activate")).rejects.toMatchObject(refusal);
    expect(await state(off.id)).toMatchObject({ status: "PAUSED", version: 1 });
    // A version from before, that would move a live one there.
    const live = await createTestAutomation(prisma, workspaceId, { instagramAccountId: account });
    await prisma.automationVersion.create({ data: { id: randomUUID(), automationId: live.id, workspaceId, version: 1, name: "Old", provider: "INSTAGRAM", definition: TEST_DEFINITION, status: "ACTIVE", priority: 0, instagramAccountId: waiting, snapshotBy: "customer" } });
    await expect(run(live, "restore_version", { versionNumber: 1 })).rejects.toMatchObject(refusal);
    expect(await state(live.id)).toMatchObject({ status: "ACTIVE", instagramAccountId: account, version: 1 });
    expect(await prisma.automationVersion.count({ where: { automationId: live.id } })).toBe(1);
  });

  it("turns a sequence on only where the plan has room for it", async () => {
    const sequence = (status: "ACTIVE" | "PAUSED") => prisma.automationSequence.create({ data: { id: `sequence_${randomUUID()}`, workspaceId, name: "Follow up", status, steps: [] } });
    const turnOn = (row: { id: string; version: number }) => executeAdminOperation("sequence", row.id, { action: "activate", version: row.version, input: {} }, "owner");
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { sequenceLimit: 1 } } });
    const first = await sequence("PAUSED");
    await turnOn(first);
    const second = await sequence("PAUSED");
    await expect(turnOn(second)).rejects.toMatchObject({ status: 409, code: "limit_reached", publicMessage: "This workspace's plan allows 1 live sequence, and 1 is on already. Pause another one first, or raise the workspace's limit." });
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { sequenceLimit: 0 } } });
    await expect(turnOn(second)).rejects.toMatchObject({ status: 409, code: "limit_reached", publicMessage: "This workspace's plan allows no live sequences. Raise the workspace's limit first." });
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { sequencesEnabled: false } } });
    await expect(turnOn(second)).rejects.toMatchObject({ status: 409, code: "entitlement_required", publicMessage: "This workspace's plan does not include sequences. Choose a plan that does, or switch them on for this workspace." });
    expect(await prisma.automationSequence.findMany({ where: { workspaceId, status: "ACTIVE" }, select: { id: true } })).toEqual([{ id: first.id }]);
  });

  it("lists the saved versions with their dates, and restores one", async () => {
    const row = await createTestAutomation(prisma, workspaceId, { name: "New name", instagramAccountId: account });
    const saved = { automationId: row.id, workspaceId, provider: "INSTAGRAM" as const, definition: TEST_DEFINITION, status: "ACTIVE" as const, priority: 0, instagramAccountId: account, snapshotBy: "customer" };
    await prisma.automationVersion.create({ data: { ...saved, id: randomUUID(), version: 1, name: "First name", snapshotAt: new Date("2026-12-01T10:00:00Z") } });
    await prisma.automationVersion.create({ data: { ...saved, id: randomUUID(), version: 2, name: "Second name", status: "PAUSED", snapshotAt: new Date("2026-12-02T10:00:00Z") } });
    const detail = await createAdminOperationsRepository(prisma, "s".repeat(48)).get("automation", row.id);
    expect(detail?.versions).toEqual([
      { number: 2, name: "Second name", status: "PAUSED", savedAt: "2026-12-02T10:00:00.000Z" },
      { number: 1, name: "First name", status: "ACTIVE", savedAt: "2026-12-01T10:00:00.000Z" },
    ]);
    expect(detail?.allowedActions).toContain("restore_version");
    // What was there before is saved as version 3, so the restore can be undone.
    await expect(run(row, "restore_version", { versionNumber: 1 })).resolves.toMatchObject({ savedAsVersion: 3 });
    expect(await prisma.automation.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ name: "First name", status: "ACTIVE" });
  });

  it("does not offer a restore where nothing was saved", async () => {
    const row = await createTestAutomation(prisma, workspaceId, { instagramAccountId: account });
    const detail = await createAdminOperationsRepository(prisma, "s".repeat(48)).get("automation", row.id);
    expect(detail?.versions).toEqual([]);
    expect(detail?.allowedActions).not.toContain("restore_version");
  });

  it("refuses a version whose account is gone, instead of showing it live while it never answers", async () => {
    const row = await createTestAutomation(prisma, workspaceId, { instagramAccountId: account, status: "PAUSED" });
    await prisma.automationVersion.create({ data: { id: randomUUID(), automationId: row.id, workspaceId, version: 1, name: "Old", provider: "INSTAGRAM", definition: TEST_DEFINITION, status: "ACTIVE", priority: 0, instagramAccountId: "ig_GONE", snapshotBy: "customer" } });
    await expect(run(row, "restore_version", { versionNumber: 1 })).rejects.toMatchObject({ status: 409, code: "restore_blocked", publicMessage: expect.stringMatching(/^This version can't be restored yet\. The Instagram account this automation uses is no longer connected/) });
    expect(await state(row.id)).toMatchObject({ status: "PAUSED", instagramAccountId: account, version: 1 });
    expect(await prisma.automationVersion.count({ where: { automationId: row.id } })).toBe(1);
  });
});
