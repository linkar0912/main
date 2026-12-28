import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";
import type { BroadcastSendJob } from "./queue";
import { databaseAdapter } from "./database-adapter";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getValidatedSession: vi.fn(), enqueueBroadcastSends: vi.fn() }));
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
vi.mock("@/src/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./queue")>()),
  enqueueBroadcastSends: mocks.enqueueBroadcastSends,
  isQueueConfigured: () => true,
}));

const url = testDatabaseUrl();
const HOUR = 60 * 60_000;

describe.skipIf(!url)("broadcasts that start later, on Postgres", async () => {
  if (!url) return;
  const { PrismaClient } = await import("@prisma/client");
  const { createPrismaRepository, prisma } = await import("@/src/lib/prisma");
  const { POST } = await import("@/app/api/broadcasts/route");
  const { startDueBroadcasts } = await import("./automation/broadcast-start");
  const { executeAdminOperation } = await import("./admin/operations/service");
  const repository = createPrismaRepository(prisma);
  let workspaceId = "";
  let account = "";
  let queued: BroadcastSendJob[] = [];

  beforeEach(async () => {
    workspaceId = `workspace_${randomUUID()}`;
    queued = [];
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    account = `ig_${randomUUID()}`;
    await repository.upsertConnection({ workspaceId, igUserId: account, username: "shop", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    const plan = await prisma.planDefinition.findUniqueOrThrow({ where: { key: "growth" } });
    await prisma.workspaceEntitlement.upsert({ where: { workspaceId }, create: { workspaceId, planId: plan.id }, update: { planId: plan.id } });
    mocks.getValidatedSession.mockResolvedValue({ userId: "user_1", email: "owner@example.test", workspaceId });
    mocks.enqueueBroadcastSends.mockReset().mockImplementation(async (jobs: BroadcastSendJob[]) => {
      queued.push(...jobs);
      return { accepted: jobs, rejected: [] };
    });
  });
  afterEach(() => { vi.useRealTimers(); });
  afterAll(async () => { await prisma.$disconnect(); });

  const travelTo = (at: Date) => vi.useFakeTimers({ now: at, toFake: ["Date"] });
  const mine = () => queued.filter((job) => job.workspaceId === workspaceId).map((job) => job.igScopedUserId);
  async function wrote(person: string, at: Date) {
    await repository.touchContact(workspaceId, account, person, at.toISOString());
    await repository.recordWebhookEvent(workspaceId, {
      providerEventId: randomUUID(), eventType: "message.received", receivedAt: at.toISOString(), payload: { accountId: account, recipientId: person, text: "hi" },
    });
  }
  const save = (body: Record<string, unknown> = {}) => POST(new Request("http://localhost/api/broadcasts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Diwali offer", text: "20% off", segment: "all_contacts", ...body }),
  }));
  // The database stamps the creation time itself, so months follow the real clock.
  const now = new Date();
  const month = `${now.toISOString().slice(0, 7)}-01`;
  const inHours = (hours: number) => new Date(now.getTime() + hours * HOUR);
  const used = async () => (await repository.getWorkspaceUsage(workspaceId, month)).broadcastsCreated;

  it("messages the people who wrote in the day before the start, once", async () => {
    travelTo(now);
    await wrote("wrote_before_saving", inHours(-1));
    const response = await save({ scheduleStart: inHours(25).toISOString() });
    expect(response.status).toBe(201);
    const { data } = await response.json() as { data: { id: string } };
    await startDueBroadcasts(repository);
    expect(mine()).toEqual([]);

    const start = new Date(inHours(25).getTime() + 10_000);
    travelTo(start);
    await wrote("wrote_an_hour_ago", new Date(start.getTime() - HOUR));
    await wrote("wrote_yesterday", new Date(start.getTime() - 23 * HOUR));
    await wrote("said_stop", new Date(start.getTime() - 2 * HOUR));
    await repository.suppressContact(workspaceId, account, "said_stop", start.toISOString());
    await wrote("with_a_teammate", new Date(start.getTime() - 2 * HOUR));
    await repository.pauseContactAutomations(workspaceId, account, "with_a_teammate", new Date(start.getTime() + HOUR).toISOString(), "manual_reply");

    // Two workers at the same moment: one of them starts it.
    await Promise.all([startDueBroadcasts(repository), startDueBroadcasts(repository)]);

    expect(mine()).toEqual(["wrote_yesterday", "wrote_an_hour_ago"]);
    expect(await repository.getBroadcast(workspaceId, data.id)).toMatchObject({ status: "RUNNING", total: 2, queuedAt: start.toISOString() });
    expect(await prisma.outboundDelivery.count({ where: { broadcastId: data.id, state: "PENDING" } })).toBe(2);
  });

  it("never both cancels and starts a broadcast", async () => {
    travelTo(now);
    const ids: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const { data } = await (await save({ scheduleStart: inHours(1).toISOString() })).json() as { data: { id: string } };
      ids.push(data.id);
    }
    travelTo(inHours(1.01));
    await wrote("someone", inHours(0.5));

    await Promise.all([startDueBroadcasts(repository), ...ids.map((id) => repository.cancelBroadcast(workspaceId, id))]);
    for (const id of ids) {
      const broadcast = await repository.getBroadcast(workspaceId, id);
      const waiting = await prisma.outboundDelivery.count({ where: { broadcastId: id, state: "PENDING" } });
      expect(broadcast?.status).toBe("CANCELLED");
      expect(waiting).toBe(0);
    }
  });

  it("takes and gives back the month's broadcast exactly once", async () => {
    travelTo(now);
    expect((await save()).status).toBe(201);
    expect(await used()).toBe(0);

    const { data } = await (await save({ scheduleStart: inHours(24).toISOString() })).json() as { data: { id: string } };
    expect((await save({ scheduleStart: inHours(48).toISOString() })).status).toBe(201);
    expect(await used()).toBe(2);
    await repository.cancelBroadcast(workspaceId, data.id);
    const given = await Promise.all(Array.from({ length: 5 }, () => repository.releaseUnsentBroadcasts({ workspaceId, id: data.id })));
    expect(given.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(await used()).toBe(1);
  });

  it("keeps the month's broadcast when a message went out or may have", async () => {
    travelTo(now);
    await repository.reserveMonthlyBroadcast(workspaceId, month, 10);
    for (const [index, state] of (["SENT", "UNKNOWN", "CLAIMED"] as const).entries()) {
      const broadcast = await repository.createBroadcast(workspaceId, { name: state, text: "Hi", segment: "all_contacts", total: 1, startsAt: new Date().toISOString() });
      await repository.ensureOutboundDeliveries([{
        deliveryKey: `broadcast:${broadcast.id}:${account}:p${index}`, workspaceId, broadcastId: broadcast.id, instagramAccountId: account, recipientId: `p${index}`, kind: "BROADCAST_RECIPIENT", payload: { type: "text", text: "Hi" },
      }]);
      await prisma.outboundDelivery.updateMany({ where: { broadcastId: broadcast.id }, data: { state } });
      await repository.cancelBroadcast(workspaceId, broadcast.id);
    }
    await startDueBroadcasts(repository);
    expect(await used()).toBe(1);
  });

  it("leaves broadcasts alone that were saved the old way, or belong to a suspended workspace", async () => {
    travelTo(now);
    const old = await repository.createBroadcast(workspaceId, { name: "Old", text: "Hi", segment: "all_contacts", total: 1, status: "PENDING" });
    const { data } = await (await save({ scheduleStart: inHours(0.5).toISOString() })).json() as { data: { id: string } };
    await prisma.workspace.update({ where: { id: workspaceId }, data: { status: "SUSPENDED" } });
    travelTo(inHours(0.6));

    await startDueBroadcasts(repository);

    expect(await repository.getBroadcast(workspaceId, old.id)).toMatchObject({ status: "PENDING", total: 1 });
    expect(await repository.getBroadcast(workspaceId, data.id)).toMatchObject({ status: "PENDING" });
  });

  it("ends a broadcast whose last messages got lost, but not one the console has just started again", async () => {
    const hoursAgo = (hours: number) => new Date(now.getTime() - hours * HOUR);
    const running = async (person: string) => {
      const { id } = await repository.createBroadcast(workspaceId, { name: person, text: "Hi", segment: "all_contacts", total: 1, startsAt: hoursAgo(26).toISOString() });
      await repository.ensureOutboundDeliveries([{
        deliveryKey: `broadcast:${id}:${account}:${person}`, workspaceId, broadcastId: id, instagramAccountId: account, recipientId: person, kind: "BROADCAST_RECIPIENT", payload: { type: "text", text: "Hi" },
      }]);
      await prisma.broadcast.update({ where: { id }, data: { queuedAt: hoursAgo(26) } });
      return id;
    };
    const [lost, again] = [await running("lost"), await running("again")];
    await prisma.outboundDelivery.updateMany({ where: { broadcastId: again }, data: { state: "FAILED", retryable: true } });
    await prisma.broadcast.update({ where: { id: again }, data: { status: "COMPLETED", completedAt: hoursAgo(20), failed: 1 } });
    const { version } = await prisma.broadcast.findUniqueOrThrow({ where: { id: again } });
    expect(await executeAdminOperation("broadcast", again, { action: "retry_failed", version, input: {} }, "owner")).toMatchObject({ retried: 1 });

    await startDueBroadcasts(repository);

    expect(await repository.getBroadcast(workspaceId, lost)).toMatchObject({ status: "CANCELLED", closedReason: "missed_start" });
    expect(await repository.getBroadcast(workspaceId, again)).toMatchObject({ status: "RUNNING" });
    expect(await prisma.outboundDelivery.findMany({ where: { workspaceId }, select: { recipientId: true, state: true }, orderBy: { recipientId: "asc" } }))
      .toEqual([{ recipientId: "again", state: "PENDING" }, { recipientId: "lost", state: "CANCELLED" }]);
  });

  it("measures the 24 hours the same way whatever the database's own time zone", async () => {
    const india = new PrismaClient({ adapter: databaseAdapter(`${url}&options=${encodeURIComponent("-c TimeZone=Asia/Kolkata")}`) });
    try {
      const [{ zone }] = await india.$queryRaw<[{ zone: string }]>`SELECT current_setting('TimeZone') AS zone`;
      expect(zone).toBe("Asia/Kolkata");
      travelTo(now);
      await wrote("inside", inHours(-23.5));
      await wrote("outside", inHours(-24.5));
      const { recipients, totalEligible } = await createPrismaRepository(india).listBroadcastRecipients(workspaceId, "all_contacts", 10);
      expect(recipients).toEqual([{ igScopedUserId: "inside", instagramAccountId: account, lastInboundAt: inHours(-23.5).toISOString() }]);
      expect(totalEligible).toBe(1);
    } finally {
      await india.$disconnect();
    }
  });
});
