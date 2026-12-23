import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestAutomation, createTestInstagramAccount, createTestWorkspace } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";

const meta = vi.hoisted(() => ({ unsubscribe: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/meta/client", () => ({ MetaClient: class { unsubscribeFromWebhooks = meta.unsubscribe; } }));
vi.mock("@/src/lib/facebook/oauth", () => ({ readFacebookPageWebhookSubscription: vi.fn(), subscribeFacebookPageToWebhooks: vi.fn(), unsubscribeFacebookPageFromWebhooks: meta.unsubscribe }));

const url = testDatabaseUrl();
const KEY = "ab".repeat(32);

describe.skipIf(!url)("disconnecting from the console on Postgres", async () => {
  if (!url) return;
  vi.stubEnv("META_TOKEN_ENCRYPTION_KEY", KEY);
  const { createPrismaRepository, prisma } = await import("@/src/lib/prisma");
  const { restoreChannelAutomations } = await import("@/src/lib/automation/channel-return");
  const { sealSecret } = await import("@/src/lib/security/secrets");
  const { executeAdminIntegration } = await import("./service");
  const repository = createPrismaRepository(prisma);
  const workspaceIds: string[] = [];
  let workspaceId = "";

  beforeEach(async () => {
    meta.unsubscribe.mockReset().mockResolvedValue(true);
    workspaceId = await createTestWorkspace(prisma);
    workspaceIds.push(workspaceId);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    await prisma.$disconnect();
  });
  const states = async () => Object.fromEntries((await prisma.automation.findMany({ where: { workspaceId } })).map((row) => [row.name, [row.status, row.pausedReason, row.instagramAccountId ?? row.facebookPageId]]));

  it("keeps each automation's account, and brings back what was live when the account returns", async () => {
    const account = await createTestInstagramAccount(prisma, workspaceId, { accessTokenEncrypted: sealSecret("token", KEY) });
    const ig = account.igUserId;
    await createTestAutomation(prisma, workspaceId, { name: "live", instagramAccountId: ig });
    await createTestAutomation(prisma, workspaceId, { name: "off", instagramAccountId: ig, status: "PAUSED", pausedReason: "customer" });
    await createTestAutomation(prisma, workspaceId, { name: "draft", instagramAccountId: ig, status: "DRAFT" });
    await createTestAutomation(prisma, workspaceId, { name: "other", instagramAccountId: "ig_other" });

    await expect(executeAdminIntegration("instagram", account.id, "disconnect", 1)).resolves.toMatchObject({ disconnected: true, metaConfirmed: true, pausedAutomations: 1 });
    expect(await states()).toEqual({ live: ["PAUSED", "channel_disconnected", ig], off: ["PAUSED", "customer", ig], draft: ["DRAFT", null, ig], other: ["ACTIVE", null, "ig_other"] });
    expect(await repository.findWorkspaceByInstagramAccount(ig)).toBeNull();

    await repository.upsertConnection({ workspaceId, igUserId: ig, username: "acme", accessTokenEncrypted: "new", status: "CONNECTED" });
    await expect(restoreChannelAutomations(workspaceId, { provider: "INSTAGRAM", instagramAccountId: ig }, repository)).resolves.toEqual({ restored: 1, overLimit: 0 });
    expect(await states()).toEqual({ live: ["ACTIVE", null, ig], off: ["PAUSED", "customer", ig], draft: ["DRAFT", null, ig], other: ["ACTIVE", null, "ig_other"] });
  });

  it("does the same for a Facebook Page, which used to lose its automations", async () => {
    const pageId = `page_${randomUUID()}`;
    const page = await prisma.facebookPageConnection.create({ data: { id: `fb_${randomUUID()}`, workspaceId, pageId, pageName: "Acme", facebookUserId: "fbuser", accessTokenEncrypted: sealSecret("token", KEY), status: "CONNECTED" } });
    await createTestAutomation(prisma, workspaceId, { name: "live", provider: "FACEBOOK", facebookPageId: pageId });
    await expect(executeAdminIntegration("facebook", page.id, "disconnect", 1)).resolves.toMatchObject({ disconnected: true, metaConfirmed: true, pausedAutomations: 1 });
    expect(await states()).toEqual({ live: ["PAUSED", "channel_disconnected", pageId] });
    await restoreChannelAutomations(workspaceId, { provider: "FACEBOOK", facebookPageId: pageId }, repository);
    expect(await states()).toEqual({ live: ["ACTIVE", null, pageId] });
  });

  it("goes through when the access saved for the account can't be read", async () => {
    const account = await createTestInstagramAccount(prisma, workspaceId, { accessTokenEncrypted: sealSecret("token", "cd".repeat(32)) });
    await expect(executeAdminIntegration("instagram", account.id, "disconnect", 1)).resolves.toMatchObject({ disconnected: true, metaConfirmed: false });
    expect(meta.unsubscribe).not.toHaveBeenCalled();
    expect(await prisma.instagramConnection.count({ where: { id: account.id } })).toBe(0);
  });

  it("lets the next account answer that waited for room on the plan", async () => {
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { instagramConnectionLimit: 1 } } });
    const first = await createTestInstagramAccount(prisma, workspaceId, { accessTokenEncrypted: sealSecret("token", KEY), connectedAt: new Date("2026-12-01T00:00:00Z") });
    const waiting = await createTestInstagramAccount(prisma, workspaceId, { planLimitedAt: new Date() });
    await createTestAutomation(prisma, workspaceId, { name: "waited", instagramAccountId: waiting.igUserId, status: "PAUSED", pausedReason: "plan_limit" });
    await executeAdminIntegration("instagram", first.id, "disconnect", 1);
    expect(await prisma.instagramConnection.findMany({ where: { workspaceId }, select: { id: true, planLimitedAt: true } })).toEqual([{ id: waiting.id, planLimitedAt: null }]);
    expect(await states()).toEqual({ waited: ["ACTIVE", null, waiting.igUserId] });
  });

  it("respects the plan's limit when an account returns", async () => {
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { overrides: { automationLimit: 1 } } });
    const ig = `ig_${randomUUID()}`;
    for (const [name, minutesAgo] of [["newer", 1], ["older", 5]] as const) {
      await createTestAutomation(prisma, workspaceId, { name, instagramAccountId: ig, status: "PAUSED", pausedReason: "channel_disconnected", createdAt: new Date(Date.now() - minutesAgo * 60_000) });
    }
    await expect(restoreChannelAutomations(workspaceId, { provider: "INSTAGRAM", instagramAccountId: ig }, repository)).resolves.toEqual({ restored: 1, overLimit: 1 });
    expect(await states()).toEqual({ older: ["ACTIVE", null, ig], newer: ["PAUSED", "plan_limit", ig] });
  });
});
