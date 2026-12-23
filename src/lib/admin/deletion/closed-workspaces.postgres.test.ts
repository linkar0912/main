import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";

const mocks = vi.hoisted(() => ({
  enqueue: vi.fn(async (_id: string) => true),
  disconnectAtMeta: vi.fn(async (_ids: readonly string[]) => undefined),
  platformOwners: [] as string[],
}));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/queue", () => ({ enqueueAdminDeletion: mocks.enqueue, deleteQueuedWorkspaceEventsBatch: vi.fn(async () => undefined) }));
vi.mock("@/src/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./disconnect-providers", () => ({ disconnectProvidersAtMeta: mocks.disconnectAtMeta }));
vi.mock("@/src/lib/supabase/admin", () => ({ createSupabaseAdminClient: () => { throw new Error("nobody's sign-in is touched"); } }));
vi.mock("@/src/lib/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/src/lib/env")>();
  return { ...original, getServerEnv: () => ({ ...original.getServerEnv(), platformOwnerUserIds: mocks.platformOwners }) };
});

const url = testDatabaseUrl();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe.skipIf(!url)("a workspace its owner closed, on Postgres", async () => {
  if (!url) return;
  const { prisma, createPrismaRepository } = await import("@/src/lib/prisma");
  const { sweepClosedWorkspaces } = await import("./closed-workspaces");
  const { processAdminDeletion } = await import("./processor");
  const { requestDeletionCancellation } = await import("./repository");
  const store = createPrismaRepository(prisma);

  let ws: string;
  let owner: string;
  const jobs = () => prisma.adminDeletionJob.findMany({ where: { targetId: ws }, orderBy: { createdAt: "asc" } });
  const workspace = () => prisma.workspace.findUnique({ where: { id: ws } });
  const close = (daysAgo = 0) => {
    const at = Date.now() - daysAgo * DAY;
    return store.closeWorkspace({ workspaceId: ws, ownerUserId: owner, at: new Date(at).toISOString(), deleteAt: new Date(at + 7 * DAY).toISOString() });
  };
  const reopen = () => store.reopenWorkspace({ workspaceId: ws, ownerUserId: owner, at: new Date().toISOString() });

  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.enqueue.mockResolvedValue(true);
    mocks.platformOwners = [];
    // A run only finds its own.
    await prisma.workspace.deleteMany({ where: { status: "DELETION_PENDING" } });
    ws = `workspace_${randomUUID()}`;
    owner = randomUUID();
    await store.ensureWorkspace(ws, `${owner}@example.com`, owner);
  });

  it("is deleted when the week is over and not before, and its owner can start again", async () => {
    await close(6);
    await sweepClosedWorkspaces();
    expect(await jobs()).toEqual([]);

    await prisma.workspace.update({ where: { id: ws }, data: { deletionScheduledAt: new Date(Date.now() - HOUR) } });
    expect(await sweepClosedWorkspaces()).toMatchObject({ deletions: 1, failed: 0 });
    // Found again while the job is at work, it is not started twice.
    await sweepClosedWorkspaces();
    const [job, ...others] = await jobs();
    expect(others).toEqual([]);
    expect(job).toMatchObject({ requestedByUserId: owner, includeAuthUsers: false, reason: "Closed by its owner" });
    // The record of the deletion outlives the data, so it holds no address.
    expect(JSON.stringify(job)).not.toContain("@example.com");
    expect(mocks.enqueue).toHaveBeenCalledWith(job.id);

    await expect(processAdminDeletion(job.id)).resolves.toEqual({ state: "COMPLETED" });
    expect(await workspace()).toBeNull();
    expect(await prisma.workspaceMember.count({ where: { userId: owner } })).toBe(0);
    expect(await store.startWorkspace({ workspaceId: `workspace_${randomUUID()}`, email: `${owner}@example.com`, userId: owner, unless: "member" })).toMatchObject({ created: true });
  });

  it("is deleted too when someone of Linkar's own team is in it", async () => {
    const colleague = randomUUID();
    mocks.platformOwners = [colleague];
    await store.addMember(ws, `${colleague}@example.com`, "MEMBER", colleague);
    await close(8);
    await sweepClosedWorkspaces();
    await expect(processAdminDeletion((await jobs())[0].id)).resolves.toEqual({ state: "COMPLETED" });
    expect(await workspace()).toBeNull();
  });

  it("still protects a workspace of Linkar's own team that nobody closed", async () => {
    mocks.platformOwners = [owner];
    const { previewDeletion } = await import("./impact");
    await expect(previewDeletion({ kind: "WORKSPACE", id: ws })).rejects.toMatchObject({ code: "protected_target" });
  });

  it("stays when its owner undoes it in time, and cannot be undone once the deletion has begun", async () => {
    await close(6);
    expect(await reopen()).toBe("reopened");
    await sweepClosedWorkspaces(new Date(Date.now() + 30 * DAY));
    expect(await jobs()).toEqual([]);
    expect(await workspace()).toMatchObject({ status: "ACTIVE", closedAt: null });

    // Linkar's owner deletes it at the customer's wish, before the week is over.
    await close(0);
    const { previewDeletion } = await import("./impact");
    const { createDeletionJob } = await import("./repository");
    const target = { kind: "WORKSPACE" as const, id: ws };
    const early = await createDeletionJob({ target, preview: await previewDeletion(target), includeAuthUsers: false, context: { owner: { userId: "admin", email: "admin@example.com" }, reason: "The customer asked", idempotencyKey: randomUUID() } });
    expect(await reopen()).toBe("refused");
    await expect(processAdminDeletion(early.id)).resolves.toEqual({ state: "COMPLETED" });
    expect(await workspace()).toBeNull();
  });

  it("tries again some hours after a failure, with the same job", async () => {
    mocks.enqueue.mockResolvedValue(false);
    await close(8);
    expect(await sweepClosedWorkspaces()).toMatchObject({ deletions: 0, failed: 1 });
    expect(await jobs()).toEqual([expect.objectContaining({ state: "FAILED", terminalErrorCode: "DELETION_QUEUE_UNAVAILABLE" })]);
    mocks.enqueue.mockResolvedValue(true);
    expect(await sweepClosedWorkspaces()).toMatchObject({ deletions: 0, failed: 0 });
    expect(await sweepClosedWorkspaces(new Date(Date.now() + 7 * HOUR))).toMatchObject({ deletions: 1, failed: 0 });
    const [job, ...others] = await jobs();
    expect(others).toEqual([]);
    await expect(processAdminDeletion(job.id)).resolves.toEqual({ state: "COMPLETED" });
  });

  it("starts a new job when the workspace is no longer what the failed one was made for", async () => {
    await store.addMember(ws, "sam@example.com", "MEMBER", randomUUID());
    await close(8);
    await sweepClosedWorkspaces();
    await prisma.workspaceMember.deleteMany({ where: { workspaceId: ws, role: "MEMBER" } });
    await expect(processAdminDeletion((await jobs())[0].id)).rejects.toThrow("impact_changed");
    await sweepClosedWorkspaces(new Date(Date.now() + 7 * HOUR));
    const [, second] = await jobs();
    await expect(processAdminDeletion(second.id)).resolves.toEqual({ state: "COMPLETED" });
    expect(await workspace()).toBeNull();
  });

  it("opens again when Linkar's owner cancels the deletion", async () => {
    await close(8);
    await sweepClosedWorkspaces();
    const [job] = await jobs();
    await requestDeletionCancellation(job.id, "admin");
    await expect(processAdminDeletion(job.id)).resolves.toEqual({ state: "CANCELLED" });
    expect(await workspace()).toMatchObject({ status: "ACTIVE", closedAt: null, closedByUserId: null, deletionScheduledAt: null });
    await sweepClosedWorkspaces(new Date(Date.now() + 30 * DAY));
    expect(await jobs()).toHaveLength(1);
  });

  it("has its accounts disconnected by the worker when the closing itself did not get to it", async () => {
    await store.upsertConnection({ workspaceId: ws, igUserId: `ig_${ws}`, username: "shop", accessTokenEncrypted: "x", status: "CONNECTED" });
    await store.upsertFacebookPage({ workspaceId: ws, pageId: `page_${ws}`, pageName: "Shop", accessTokenEncrypted: "x", status: "CONNECTED" } as never);
    await close(0);
    expect(await sweepClosedWorkspaces()).toMatchObject({ disconnected: 0 });
    expect(await sweepClosedWorkspaces(new Date(Date.now() + HOUR))).toMatchObject({ disconnected: 1, deletions: 0 });
    expect(mocks.disconnectAtMeta).toHaveBeenCalledExactlyOnceWith([ws]);
    expect([await store.listConnections(ws), await store.listFacebookPages(ws)]).toEqual([[], []]);
    expect(await sweepClosedWorkspaces(new Date(Date.now() + HOUR))).toMatchObject({ disconnected: 0 });
  });
});
