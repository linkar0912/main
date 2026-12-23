import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auditRows, callAsOwner, createTestAutomation, createTestInstagramAccount, createTestWorkspace } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

describe.skipIf(!url)("pausing a whole workspace and bringing it back, on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { getRepository } = await import("@/src/lib/repository-provider");
  const { restoreChannelAutomations } = await import("@/src/lib/automation/channel-return");
  const { POST: pauseRoute } = await import("@/app/api/admin/workspaces/[workspaceId]/automations/pause/route");
  const { POST: resumeRoute } = await import("@/app/api/admin/workspaces/[workspaceId]/automations/resume/route");
  const { appendAdminAuditEvent } = await import("./audit");
  const repository = getRepository();
  const workspaceIds: string[] = [];
  let workspaceId = "";
  let clock = Date.parse("2026-11-01T00:00:00Z");

  /** Older automations come first when the plan has room for only some. */
  const automation = async (name: string, input: Parameters<typeof createTestAutomation>[2] = {}) =>
    (await createTestAutomation(prisma, workspaceId, { name, createdAt: new Date(clock += 60_000), ...input })).id;
  const press = async (route: Parameters<typeof callAsOwner>[0], target = workspaceId, version?: number) => {
    const current = await prisma.workspace.findUnique({ where: { id: target }, select: { version: true } });
    return callAsOwner(route, { method: "POST", params: { workspaceId: target }, body: { version: version ?? current?.version ?? 1 } });
  };
  const live = async () => (await prisma.automation.findMany({ where: { workspaceId, status: "ACTIVE" }, orderBy: { createdAt: "asc" }, select: { name: true } })).map((row) => row.name);
  const row = (id: string) => prisma.automation.findUniqueOrThrow({ where: { id }, select: { status: true, pausedReason: true, pausedAt: true, version: true } });
  /** What the previous release left behind: a pause without a reason, and its line in the audit log. */
  const pausedBefore = async (ids: string[]) => {
    await prisma.automation.updateMany({ where: { id: { in: ids } }, data: { status: "PAUSED", version: { increment: 1 } } });
    const rows = await prisma.automation.findMany({ where: { id: { in: ids } }, select: { id: true, version: true } });
    await audit("workspace.automations.pause_all", { paused: ids.length, automationIds: ids.length ? [rows.map((item) => `${item.id}@${item.version}`)] : [] });
  };
  const audit = (action: string, after: object) => appendAdminAuditEvent({
    requestId: randomUUID(), phase: "SUCCESS", actorUserId: "owner", actorEmail: "owner@example.test", sessionId: "s", action, targetType: "workspace", targetId: workspaceId, workspaceId,
    reason: "Test run", after, ipHash: "h", userAgent: "test", origin: "test",
  } as never);

  beforeEach(async () => { workspaceId = await createTestWorkspace(prisma); workspaceIds.push(workspaceId); });
  afterAll(async () => { await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } }); await prisma.$disconnect(); });

  it("brings everything back after Pause was pressed twice, and nothing the customer switched off", async () => {
    const guide = await automation("Guide");
    const price = await automation("Price");
    await automation("Off by the customer", { status: "PAUSED", pausedReason: "customer", pausedAt: new Date() });
    await automation("Off since before reasons were kept", { status: "PAUSED" });
    await automation("Draft", { status: "DRAFT" });

    expect((await press(pauseRoute)).body.data).toMatchObject({ paused: 2 });
    expect(await row(guide)).toMatchObject({ status: "PAUSED", pausedReason: "workspace_paused", pausedAt: expect.any(Date), version: 2 });
    expect(Math.abs((await row(guide)).pausedAt!.getTime() - Date.now())).toBeLessThan(60_000);
    // One the customer made in the meantime, so the second press has something to do as well.
    await automation("New");
    expect((await press(pauseRoute)).body.data).toMatchObject({ paused: 1 });
    expect((await press(pauseRoute)).body.data).toMatchObject({ paused: 0 });
    await repository.updateAutomation(workspaceId, price, { name: "Price list" });

    expect((await press(resumeRoute)).body.data).toMatchObject({ resumed: 3, overPlanLimit: 0, accountDisconnected: 0 });
    expect(await live()).toEqual(["Guide", "Price list", "New"]);
    expect(await row(guide)).toMatchObject({ pausedReason: null, pausedAt: null, version: 3 });

    const again = await press(resumeRoute);
    expect(again).toMatchObject({ status: 409, body: { error: "nothing_to_resume", message: "Nothing here is paused from the console. What the customer switched off themselves stays off." } });
    expect((await auditRows(prisma, workspaceId)).at(-1)).toMatchObject({ phase: "FAILURE", errorCode: "nothing_to_resume" });
  });

  it("leaves off what the customer switched on and off again, or archived, during the pause", async () => {
    const guide = await automation("Guide");
    const price = await automation("Price");
    await automation("Third");
    await press(pauseRoute);
    await repository.updateAutomation(workspaceId, guide, { status: "ACTIVE" });
    await repository.updateAutomation(workspaceId, guide, { status: "PAUSED" });
    await prisma.automation.update({ where: { id: price }, data: { archivedAt: new Date() } });
    expect((await press(resumeRoute)).body.data).toMatchObject({ resumed: 1 });
    expect(await live()).toEqual(["Third"]);
  });

  it("brings back what was paused before the reason was stored, from every pause since the last resume", async () => {
    const [longAgo, first, second, edited, bySomeone] = [await automation("Long ago"), await automation("First"), await automation("Second"), await automation("Edited"), await automation("By the customer")];
    await pausedBefore([longAgo]);
    await audit("workspace.automations.resume_paused", { resumed: 0 });
    await pausedBefore([first, edited]);
    await pausedBefore([second]);
    await pausedBefore([]);
    await prisma.automation.update({ where: { id: bySomeone }, data: { status: "PAUSED" } });
    await prisma.automation.update({ where: { id: edited }, data: { name: "Edited since", version: { increment: 1 } } });

    expect((await press(resumeRoute)).body.data).toMatchObject({ resumed: 2 });
    expect(await live()).toEqual(["First", "Second"]);
  });

  it("switches on only what the plan has room for, the oldest first; the rest waits for the plan", async () => {
    const ids = [await automation("One"), await automation("Two"), await automation("Three")];
    await press(pauseRoute);
    await automation("Switched on during the pause");
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { automationLimit: 3 } } });
    expect((await press(resumeRoute)).body.data).toMatchObject({ resumed: 2, overPlanLimit: 1 });
    expect(await live()).toEqual(["One", "Two", "Switched on during the pause"]);
    expect(await row(ids[2])).toMatchObject({ status: "PAUSED", pausedReason: "plan_limit", pausedAt: expect.any(Date) });
  });

  it("lets an automation wait for the plan where its account does, and gives its place to the next", async () => {
    const waits = await createTestInstagramAccount(prisma, workspaceId, { planLimitedAt: new Date() });
    const pageId = `page_${randomUUID()}`;
    await prisma.facebookPageConnection.create({ data: { id: `fb_${randomUUID()}`, workspaceId, pageId, pageName: "Acme", accessTokenEncrypted: "sealed", status: "CONNECTED", planLimitedAt: new Date() } });
    const onAccount = await automation("Account waits", { instagramAccountId: waits.igUserId });
    const onPage = await automation("Page waits", { provider: "FACEBOOK", facebookPageId: pageId });
    await automation("Answers");
    await press(pauseRoute);
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { automationLimit: 1 } } });
    expect((await press(resumeRoute)).body.data).toMatchObject({ resumed: 1, overPlanLimit: 2, accountDisconnected: 0 });
    expect(await live()).toEqual(["Answers"]);
    for (const id of [onAccount, onPage]) expect(await row(id)).toMatchObject({ status: "PAUSED", pausedReason: "plan_limit" });
  });

  it("lets an automation wait for its account when that was disconnected during the pause", async () => {
    const kept = await createTestInstagramAccount(prisma, workspaceId, { status: "EXPIRED" });
    const gone = await createTestInstagramAccount(prisma, workspaceId);
    const pageId = `page_${randomUUID()}`;
    await automation("Kept", { instagramAccountId: kept.igUserId });
    const waiting = await automation("Gone", { instagramAccountId: gone.igUserId });
    const onPage = await automation("Page gone", { provider: "FACEBOOK", facebookPageId: pageId });
    await press(pauseRoute);
    await prisma.instagramConnection.delete({ where: { id: gone.id } });

    expect((await press(resumeRoute)).body.data).toMatchObject({ resumed: 1, accountDisconnected: 2 });
    expect(await live()).toEqual(["Kept"]);
    expect(await row(onPage)).toMatchObject({ status: "PAUSED", pausedReason: "channel_disconnected" });
    await restoreChannelAutomations(workspaceId, { provider: "INSTAGRAM", instagramAccountId: gone.igUserId }, repository);
    expect(await row(waiting)).toMatchObject({ status: "ACTIVE", pausedReason: null });
  });

  it("pauses hundreds at once and keeps their ids in the audit log", async () => {
    await prisma.automation.createMany({ data: Array.from({ length: 250 }, (_, index) => ({ id: `automation_${randomUUID()}`, workspaceId, name: `A${index}`, provider: "INSTAGRAM" as const, status: "ACTIVE" as const, definition: {} })) });
    expect((await press(pauseRoute)).body.data).toMatchObject({ paused: 250 });
    const { after } = (await auditRows(prisma, workspaceId)).at(-1)!;
    expect((after as { automationIds: string[][] }).automationIds.map((chunk) => chunk.length)).toEqual([100, 100, 50]);
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { automationLimit: null } } });
    expect((await press(resumeRoute)).body.data).toMatchObject({ resumed: 250 });
  });

  it("says why a command is refused", async () => {
    const missing = `workspace_${randomUUID()}`;
    for (const route of [pauseRoute, resumeRoute]) {
      expect(await press(route, missing)).toMatchObject({ status: 404, body: { error: "workspace_not_found" } });
      expect(await press(route, workspaceId, 99)).toMatchObject({ status: 409, body: { error: "stale_version" } });
    }
    await prisma.workspace.update({ where: { id: workspaceId }, data: { status: "SUSPENDED" } });
    expect(await press(resumeRoute)).toMatchObject({ status: 409, body: { error: "workspace_inactive" } });
  });
});
