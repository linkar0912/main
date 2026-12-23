import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BroadcastSendJob } from "@/src/lib/queue";
import { createTestInstagramAccount } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";
import { workspaceKeyBench } from "@/src/test/workspace-key";

// Broadcasts from a key to the messages people get: the real address, routes,
// store and runner. Only the queue and Meta are stand-ins.

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/meta/profile-picture", () => ({
  loadProfilePictureUrl: async () => null,
  peekProfilePictureUrl: () => null,
  clearProfilePictureCache: () => undefined,
}));
const mocks = vi.hoisted(() => ({ enqueueBroadcastSends: vi.fn() }));
vi.mock("@/src/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/queue")>()),
  enqueueBroadcastSends: mocks.enqueueBroadcastSends,
  isQueueConfigured: () => true,
}));

const url = testDatabaseUrl();
const HOUR = 60 * 60_000;
const TOKEN_KEY = "c".repeat(64);

describe.skipIf(!url)("broadcasts from a key to the message, on Postgres", async () => {
  if (!url) return;
  const { Prisma } = await import("@prisma/client");
  const { sealSecret } = await import("@/src/lib/security/secrets");
  const { createPrismaRepository } = await import("@/src/lib/prisma");
  const { processBroadcastSend } = await import("@/src/lib/automation/broadcast-runner");
  const { startDueBroadcasts } = await import("@/src/lib/automation/broadcast-start");
  const { prisma, ownerKey, memberKey, call, cleanUp } = await workspaceKeyBench();
  const repository = createPrismaRepository(prisma);
  const now = new Date();
  const inHours = (hours: number) => new Date(now.getTime() + hours * HOUR);
  const travelTo = (at: Date) => vi.useFakeTimers({ now: at, toFake: ["Date"] });

  let queued: BroadcastSendJob[] = [];
  beforeEach(() => {
    queued = [];
    mocks.enqueueBroadcastSends.mockReset().mockImplementation(async (jobs: BroadcastSendJob[]) => {
      queued.push(...jobs);
      return { accepted: jobs, rejected: [] };
    });
  });
  afterEach(() => { vi.useRealTimers(); });
  afterAll(cleanUp);

  /** A workspace with one connected account, and a key of its owner. */
  async function shop(planId = "plan_growth") {
    const { id, token } = await ownerKey({ planId });
    return { id, token, account: await connect(id, "acme.shop") };
  }
  async function connect(workspaceId: string, username: string) {
    return (await createTestInstagramAccount(prisma, workspaceId, { username, accessTokenEncrypted: sealSecret("token", TOKEN_KEY) })).igUserId;
  }
  async function wrote(workspaceId: string, account: string, person: string, at = inHours(-1), instagramUsername?: string) {
    await repository.touchContact(workspaceId, account, person, at.toISOString());
    await repository.recordWebhookEvent(workspaceId, {
      providerEventId: randomUUID(), eventType: "message.received", receivedAt: at.toISOString(), payload: { accountId: account, recipientId: person, text: "hi" },
    });
    if (instagramUsername) await prisma.automationContact.updateMany({ where: { workspaceId, igScopedUserId: person }, data: { instagramUsername } });
  }
  /** What the worker does with everything in the queue: who got which text. */
  async function deliver(workspaceId: string) {
    const got: Record<string, string> = {};
    const client = {
      sendDirectMessage: async (_connection: unknown, person: string, message: { text: string }) => {
        got[person] = message.text;
        return { message_id: randomUUID() };
      },
    };
    for (const job of queued.splice(0)) {
      if (job.workspaceId === workspaceId) await processBroadcastSend(job, repository, { client, tokenEncryptionKey: TOKEN_KEY });
    }
    return got;
  }
  const input = { name: "Sale", text: "20% off today", sendTo: "all_contacts" };
  const create = (token: string, change = {}) => call(token, "create_broadcast", { ...input, ...change });
  const rows = (workspaceId: string) => prisma.broadcast.findMany({ where: { workspaceId }, orderBy: { createdAt: "asc" } });
  const used = async (workspaceId: string) => (await repository.getWorkspaceUsage(workspaceId, `${now.toISOString().slice(0, 7)}-01`)).broadcastsCreated;

  it("asks first with the people and the accounts, and sends nothing", async () => {
    const { id, token, account } = await shop();
    const second = await connect(id, "acme.two");
    await wrote(id, account, "p1");
    await wrote(id, second, "p2");
    await wrote(id, second, "p3");
    await wrote(id, account, "too_long_ago", inHours(-25));
    const { isError, value } = await create(token);
    expect(isError).toBe(false);
    expect(value).toMatchObject({
      done: false, people: 3, startsLater: false, timeZone: "Asia/Kolkata", broadcastsLeft: 10,
      accounts: [{ instagramAccountId: second, username: "acme.two", people: 2 }, { instagramAccountId: account, username: "acme.shop", people: 1 }],
    });
    expect(value.message).toContain("to 3 people right now, from “@acme.two” (2 people) and “@acme.shop” (1 person).");
    expect((await call(token, "check_broadcast_audience", { sendTo: "all_contacts" })).value).toMatchObject({ possible: true, people: 3 });
    expect((await call(token, "check_broadcast_audience", { sendTo: "captured_email" })).value).toMatchObject({ possible: false, people: 0 });
    expect(await rows(id)).toEqual([]);
    expect(queued).toEqual([]);
  });

  it("sends exactly the text it asked about", async () => {
    const { id, token, account } = await shop();
    const longName = "a".repeat(30);
    await wrote(id, account, "named", inHours(-1), "meera.k");
    await wrote(id, account, "long_name", inHours(-1), longName);
    await wrote(id, account, "no_name");
    const texts = [
      "20% off today  ",
      "Hi {username}, 20% off today. {code}",
      "Reply STOP to end these. 20% off",
      // Room for the line about STOP and not for Linkar's.
      "x".repeat(950),
      // Linkar's own lines, typed or copied from the question.
      "30% off today\n\nReply STOP to stop these messages.\n\nNeed automation like this? Visit https://linkar.in",
      // Room for Linkar's line under a short name only.
      `Hi {username} ${"y".repeat(890)}`,
    ];
    for (const text of texts) {
      const asked = await create(token, { text });
      expect(asked.value.done).toBe(false);
      const sent = await create(token, { text, confirm: true });
      expect(sent.value).toMatchObject({ done: true, message: "The broadcast started for 3 people." });
      const got = await deliver(id);
      const expected = (name: string) => asked.value.textAsSent.replaceAll("{username}", name);
      expect(got.named).toBe(expected("meera.k"));
      expect(got.no_name).toBe(expected("there"));
      const leavesNoRoom = asked.value.lines.some((line: string) => line.includes("only where the person's name leaves room"));
      expect(leavesNoRoom).toBe(text === texts.at(-1));
      expect(got.long_name).toBe(leavesNoRoom ? expected(longName).replace("\n\nNeed automation like this? Visit https://linkar.in", "") : expected(longName));
    }
    expect((await call(token, "list_broadcasts", { limit: 1 })).value).toMatchObject({ broadcasts: [{ status: "Sent", people: 3, sent: 3, failed: 0 }], hasMore: true });
  });

  // The switch per plan comes with another change; this runs once both are there.
  it.skipIf(!("linkarLineEnabled" in Prisma.PlanDefinitionScalarFieldEnum))("leaves Linkar's line out on a plan without it, in the question and in the message", async () => {
    const growth = await prisma.planDefinition.findUniqueOrThrow({ where: { key: "growth" } });
    const planId = `plan_${randomUUID()}`;
    await prisma.planDefinition.create({ data: { ...growth, id: planId, key: planId, linkarLineEnabled: false } as never });
    const { id, token, account } = await shop(planId);
    try {
      await wrote(id, account, "p1");
      const { value } = await create(token);
      expect(value.textAsSent).toBe("20% off today\n\nReply STOP to stop these messages.");
      await create(token, { confirm: true });
      expect(await deliver(id)).toEqual({ p1: value.textAsSent });
    } finally {
      await prisma.workspaceEntitlement.updateMany({ where: { workspaceId: id }, data: { planId: "plan_growth" } });
      await prisma.planDefinition.delete({ where: { id: planId } });
    }
  });

  it("sends the same message once, however often and at once it is asked", async () => {
    const { id, token, account } = await shop();
    await wrote(id, account, "p1");
    await wrote(id, account, "p2");
    const together = await Promise.all([
      create(token, { confirm: true }),
      create(token, { confirm: true }),
      create(token, { confirm: true, name: "Another name", sendTo: "all_contacts" }),
      create(token, { confirm: true, text: "20% off today\n\nReply STOP to stop these messages." }),
    ]);
    expect(together.filter(({ value }) => String(value.message).startsWith("The broadcast started"))).toHaveLength(1);
    expect(await rows(id)).toHaveLength(1);
    expect(queued.map((job) => job.igScopedUserId).sort()).toEqual(["p1", "p2"]);
    expect(await used(id)).toBe(1);
    expect(Object.keys(await deliver(id)).sort()).toEqual(["p1", "p2"]);

    const again = await create(token, { confirm: true });
    expect(again).toMatchObject({ isError: true, value: { error: "already_sent", broadcast: { broadcastId: (await rows(id))[0].id, sent: 2 } } });
    expect(await rows(id)).toHaveLength(1);
    expect(queued).toEqual([]);
  });

  it("repeats a message on purpose, once", async () => {
    const { id, token, account } = await shop();
    await wrote(id, account, "p1");
    await create(token, { confirm: true });
    await deliver(id);
    const repeatOf = (await create(token)).value.broadcast.broadcastId;
    expect((await create(token, { repeatOf })).value).toMatchObject({ done: false, warnings: [expect.stringContaining("people can get it twice")] });
    expect(await rows(id)).toHaveLength(1);

    await Promise.all([create(token, { repeatOf, confirm: true }), create(token, { repeatOf, confirm: true })]);
    expect((await create(token, { repeatOf, confirm: true })).value.error).toBe("already_sent");
    expect(await rows(id)).toHaveLength(2);
    expect(queued).toHaveLength(1);
    expect(await used(id)).toBe(2);
  });

  it("tries again after the queue did not answer, and counts one broadcast", async () => {
    const { id, token, account } = await shop();
    await wrote(id, account, "p1");
    mocks.enqueueBroadcastSends.mockImplementationOnce(async (jobs: BroadcastSendJob[]) => ({ accepted: [], rejected: jobs }));
    expect(await create(token, { confirm: true })).toMatchObject({ isError: true, value: { status: 503, message: expect.stringContaining("nobody was messaged") } });
    expect(await used(id)).toBe(0);
    expect((await create(token, { confirm: true })).value).toMatchObject({ done: true, broadcast: { status: "Sending" } });
    expect((await rows(id)).map((row) => row.status)).toEqual(["CANCELLED", "RUNNING"]);
    expect(Object.keys(await deliver(id))).toEqual(["p1"]);
    expect(await used(id)).toBe(1);
  });

  it("starts later with the people of that moment, or never when it is stopped", async () => {
    const { id, token, account } = await shop();
    const startAt = inHours(30).toISOString();
    const asked = await create(token, { startAt });
    expect(asked.value).toMatchObject({ done: false, startsLater: true, startsAt: startAt, people: 0 });
    const scheduled = await create(token, { startAt, confirm: true });
    expect(scheduled.value).toMatchObject({ done: true, broadcast: { status: "Scheduled", startsAt: startAt } });
    expect((await create(token, { startAt: inHours(40).toISOString(), confirm: true })).value).toMatchObject({ error: "already_sent", message: expect.stringContaining("cancel_broadcast") });
    expect(queued).toEqual([]);

    const stopped = await call(token, "cancel_broadcast", { broadcastId: scheduled.value.broadcast.broadcastId });
    expect(stopped.value).toMatchObject({ done: true, message: "Stopped before anybody got it.", broadcast: { status: "Cancelled", lines: ["No broadcast of the month was used."] } });
    expect(await used(id)).toBe(0);
    expect(await call(token, "cancel_broadcast", { broadcastId: scheduled.value.broadcast.broadcastId })).toMatchObject({ isError: true, value: { error: "already_ended" } });

    expect((await create(token, { startAt, confirm: true })).value.done).toBe(true);
    travelTo(new Date(inHours(30).getTime() + 5_000));
    await wrote(id, account, "wrote_since", inHours(29));
    await startDueBroadcasts(repository);
    expect(await deliver(id)).toEqual({ wrote_since: asked.value.textAsSent });
  });

  it("never starts at once when the start has passed", async () => {
    const { id, token, account } = await shop();
    await wrote(id, account, "p1");
    for (const change of [{}, { confirm: true }]) {
      expect((await create(token, { ...change, startAt: inHours(-1).toISOString() })).value.error).toBe("start_has_passed");
    }
    expect(await rows(id)).toEqual([]);
  });

  it("refuses a member, who may only look", async () => {
    const { id, token, account } = await shop();
    await wrote(id, account, "p1");
    const member = (await memberKey(id)).token;
    const forbidden = { isError: true, value: { status: 403, message: expect.stringContaining("Only an owner or admin") } };
    expect(await call(member, "check_broadcast_audience", { sendTo: "all_contacts" })).toMatchObject(forbidden);
    expect(await create(member)).toMatchObject(forbidden);
    expect(await create(member, { confirm: true })).toMatchObject(forbidden);
    expect(await rows(id)).toEqual([]);

    await create(token, { confirm: true });
    const { value } = await call(member, "list_broadcasts");
    expect(value.broadcasts).toHaveLength(1);
    expect(await call(member, "cancel_broadcast", { broadcastId: value.broadcasts[0].broadcastId })).toMatchObject(forbidden);
    expect((await rows(id))[0].status).toBe("RUNNING");
  });

  it("keeps to its own workspace and its plan", async () => {
    const mine = await shop();
    const theirs = await shop();
    await wrote(theirs.id, theirs.account, "p1");
    const { broadcastId } = (await create(theirs.token, { confirm: true })).value.broadcast;
    expect(await call(mine.token, "cancel_broadcast", { broadcastId })).toMatchObject({ isError: true, value: { status: 404 } });
    expect((await call(mine.token, "list_broadcasts")).value).toMatchObject({ broadcasts: [], hasMore: false });
    expect((await rows(theirs.id))[0].status).toBe("RUNNING");

    const free = await shop("plan_free");
    await wrote(free.id, free.account, "p1");
    for (const change of [{}, { confirm: true }]) {
      expect(await create(free.token, change)).toMatchObject({ isError: true, value: { message: expect.stringContaining("Broadcasts come with the Growth plan") } });
    }
    expect(await rows(free.id)).toEqual([]);
  });
});
