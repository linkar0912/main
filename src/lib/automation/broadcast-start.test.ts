import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "../memory-repository";
import type { BroadcastSendJob } from "../queue";

const mocks = vi.hoisted(() => ({
  enqueueBroadcastSends: vi.fn(),
  getMonthlyDeliveryLimit: vi.fn(),
}));
vi.mock("../queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queue")>()),
  enqueueBroadcastSends: mocks.enqueueBroadcastSends,
}));
vi.mock("../entitlements/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../entitlements/service")>()),
  getEntitlementService: () => ({ getMonthlyDeliveryLimit: mocks.getMonthlyDeliveryLimit }),
}));

const { currentPeriodStart, previewBroadcast, startDueBroadcasts } = await import("./broadcast-start");

const HOUR = 60 * 60_000;
const WORKSPACE = "workspace_1";

describe("starting broadcasts that are due", () => {
  let repository: ReturnType<typeof createMemoryRepository>;
  let queued: { job: BroadcastSendJob; delay: number }[];
  let events = 0;

  /** Every contact writes `hoursAgo` hours before `at`. */
  async function wrote(person: string, at: Date, hoursAgo = 0) {
    const receivedAt = new Date(at.getTime() - hoursAgo * HOUR).toISOString();
    await repository.touchContact(WORKSPACE, "ig_1", person, receivedAt);
    events += 1;
    await repository.recordWebhookEvent(WORKSPACE, {
      providerEventId: `dm_${events}`,
      eventType: "message.received",
      receivedAt,
      payload: { accountId: "ig_1", recipientId: person, text: "hi" },
    });
  }
  async function schedule(startsAt: Date) {
    await repository.reserveMonthlyBroadcast(WORKSPACE, currentPeriodStart(), 10);
    return repository.createBroadcast(WORKSPACE, {
      name: "Diwali offer", text: "20% off today", segment: "all_contacts", total: 0, status: "PENDING", startsAt: startsAt.toISOString(),
    });
  }
  const used = async () => (await repository.getWorkspaceUsage(WORKSPACE, currentPeriodStart())).broadcastsCreated;
  const people = () => queued.map(({ job }) => job.igScopedUserId);

  beforeEach(async () => {
    vi.useRealTimers();
    repository = createMemoryRepository();
    await repository.ensureWorkspace(WORKSPACE, "owner@example.test");
    await repository.upsertConnection({ workspaceId: WORKSPACE, igUserId: "ig_1", username: "shop", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    queued = [];
    mocks.getMonthlyDeliveryLimit.mockReset().mockResolvedValue(null);
    mocks.enqueueBroadcastSends.mockReset().mockImplementation(async (jobs: BroadcastSendJob[], delays: number[]) => {
      jobs.forEach((job, index) => queued.push({ job, delay: delays[index]! }));
      return { accepted: jobs, rejected: [] };
    });
  });

  it("messages the people who wrote before the start, not those who wrote before it was saved", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-20T06:00:00.000Z") });
    await wrote("early", new Date(), 1);
    const broadcast = await schedule(new Date(Date.now() + 25 * HOUR));
    expect(await startDueBroadcasts(repository)).toMatchObject({ started: 0 });
    expect(queued).toEqual([]);

    vi.setSystemTime(new Date("2026-12-21T07:00:20.000Z"));
    await wrote("late_1", new Date(), 20);
    await wrote("late_2", new Date(), 2);
    expect(await startDueBroadcasts(repository)).toMatchObject({ started: 1 });

    expect(people()).toEqual(["late_1", "late_2"]);
    expect(await repository.getBroadcast(WORKSPACE, broadcast.id)).toMatchObject({ status: "RUNNING", total: 2, queuedAt: expect.any(String) });
    // The next round leaves it alone.
    expect(await startDueBroadcasts(repository)).toMatchObject({ started: 0 });
    expect(queued).toHaveLength(2);
  });

  it("leaves out people who said STOP and chats a teammate has taken over", async () => {
    const now = new Date();
    for (const person of ["fine", "stopped", "taken_over", "taken_over_earlier"]) await wrote(person, now, 1);
    await repository.suppressContact(WORKSPACE, "ig_1", "stopped", now.toISOString());
    await repository.pauseContactAutomations(WORKSPACE, "ig_1", "taken_over", new Date(now.getTime() + HOUR).toISOString(), "manual_reply");
    await repository.pauseContactAutomations(WORKSPACE, "ig_1", "taken_over_earlier", new Date(now.getTime() - HOUR).toISOString(), "manual_reply");
    await schedule(new Date(now.getTime() - 1_000));

    await startDueBroadcasts(repository);

    expect(people().sort()).toEqual(["fine", "taken_over_earlier"]);
  });

  it("leaves out people of an account that has to be connected again", async () => {
    const now = new Date();
    await wrote("asha", now, 1);
    const [connection] = await repository.listConnections(WORKSPACE);
    await repository.updateConnectionStatus(connection.id, "EXPIRED");
    const broadcast = await schedule(new Date(now.getTime() - 1_000));

    expect(await previewBroadcast(repository, WORKSPACE, { segment: "all_contacts", startAt: null, broadcastsLimit: null })).toMatchObject({ people: 0 });
    expect(await startDueBroadcasts(repository)).toMatchObject({ nobody: 1 });
    expect(await repository.getBroadcast(WORKSPACE, broadcast.id)).toMatchObject({ status: "COMPLETED", total: 0 });
  });

  it("messages those who run out of time soonest first, but still picks the most recent when it cannot reach everyone", async () => {
    const now = new Date();
    await wrote("day_old", now, 23);
    await wrote("new", now, 1);
    await wrote("half_day", now, 12);
    mocks.getMonthlyDeliveryLimit.mockResolvedValue(2);
    await schedule(new Date(now.getTime() - 1_000));

    await startDueBroadcasts(repository);

    expect(people()).toEqual(["half_day", "new"]);
    expect(queued[0]!.delay).toBeLessThan(queued[1]!.delay);
  });

  it("gives the month's broadcast back when there is nobody to message", async () => {
    const broadcast = await schedule(new Date(Date.now() - 1_000));
    expect(await used()).toBe(1);

    expect(await startDueBroadcasts(repository)).toMatchObject({ nobody: 1 });

    expect(await repository.getBroadcast(WORKSPACE, broadcast.id)).toMatchObject({ status: "COMPLETED", total: 0 });
    expect(await used()).toBe(0);
    await startDueBroadcasts(repository);
    expect(await used()).toBe(0);
  });

  it("waits for quiet hours to end and then starts, however long they were", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-20T16:29:50.000Z") }); // 21:59:50 in India
    await repository.setMessagingWindow(WORKSPACE, { startHour: 22, endHour: 8, timezone: "Asia/Kolkata" });
    const broadcast = await schedule(new Date());
    vi.setSystemTime(new Date("2026-12-20T16:30:10.000Z"));
    await wrote("someone", new Date(), 1);
    expect(await startDueBroadcasts(repository)).toMatchObject({ waiting: 1 });
    expect((await repository.getBroadcast(WORKSPACE, broadcast.id))?.status).toBe("PENDING");

    vi.setSystemTime(new Date("2026-12-21T02:30:10.000Z")); // 08:00:10
    expect(await startDueBroadcasts(repository)).toMatchObject({ started: 1 });
    expect(people()).toEqual(["someone"]);
  });

  it("does not send hours late after sending was off, says why, and gives the month's broadcast back", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-20T06:00:00.000Z") });
    const broadcast = await schedule(new Date());
    vi.setSystemTime(new Date("2026-12-20T09:30:00.000Z"));
    await wrote("someone", new Date(), 1);

    expect(await startDueBroadcasts(repository)).toMatchObject({ closed: 1, started: 0 });

    expect(queued).toEqual([]);
    expect(await repository.getBroadcast(WORKSPACE, broadcast.id)).toMatchObject({ status: "CANCELLED", closedReason: "missed_start" });
    expect(await used()).toBe(0);
  });

  it("does not start when no messages are left this month", async () => {
    await wrote("someone", new Date(), 1);
    const broadcast = await schedule(new Date(Date.now() - 1_000));
    mocks.getMonthlyDeliveryLimit.mockResolvedValue(0);

    await startDueBroadcasts(repository);

    expect(await repository.getBroadcast(WORKSPACE, broadcast.id)).toMatchObject({ status: "CANCELLED", closedReason: "no_messages_left" });
    expect(await used()).toBe(0);
  });

  it("queues the rest again when the queue was off for some of the people", async () => {
    await wrote("a", new Date(), 5);
    await wrote("b", new Date(), 3);
    const broadcast = await schedule(new Date(Date.now() - 5 * 60_000));
    mocks.enqueueBroadcastSends.mockImplementationOnce(async (jobs: BroadcastSendJob[]) => ({ accepted: jobs.slice(0, 1), rejected: jobs.slice(1) }));
    expect(await startDueBroadcasts(repository)).toMatchObject({ waiting: 1 });
    expect((await repository.getBroadcast(WORKSPACE, broadcast.id))?.queuedAt).toBeUndefined();

    expect(await startDueBroadcasts(repository)).toMatchObject({ started: 1 });

    expect(people()).toEqual(["a", "b"]);
    expect((await repository.getBroadcast(WORKSPACE, broadcast.id))?.queuedAt).toEqual(expect.any(String));
  });

  it("ends a broadcast whose last messages got lost, once nobody in it can be written to any more", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-20T06:00:00.000Z") });
    await wrote("reached", new Date(), 5);
    await wrote("lost", new Date(), 3);
    const broadcast = await schedule(new Date(Date.now() - 1_000));
    await startDueBroadcasts(repository);
    const { deliveryKey } = queued[0]!.job;
    await repository.claimOutboundDelivery(deliveryKey, "worker", new Date(Date.now() + 30_000).toISOString());
    await repository.completeOutboundDelivery(deliveryKey, "worker", "mid_1", new Date().toISOString());

    // It may still be going, for as long as somebody has some of their 24 hours left.
    vi.setSystemTime(Date.now() + 24 * HOUR);
    expect(await startDueBroadcasts(repository)).toMatchObject({ closed: 0 });
    expect((await repository.getBroadcast(WORKSPACE, broadcast.id))?.status).toBe("RUNNING");

    vi.setSystemTime(Date.now() + 1.1 * HOUR);
    expect(await startDueBroadcasts(repository)).toMatchObject({ closed: 1 });
    expect(await repository.getBroadcast(WORKSPACE, broadcast.id)).toMatchObject({ status: "CANCELLED", closedReason: "missed_start", total: 2, sent: 1, skipped: 1 });
    expect(await startDueBroadcasts(repository)).toMatchObject({ closed: 0 });
    // Something went out, so the month's broadcast is used.
    expect(await used()).toBe(1);
  });

  it("closes a broadcast whose start died before anyone was stored", async () => {
    await repository.reserveMonthlyBroadcast(WORKSPACE, currentPeriodStart(), 10);
    const broadcast = await repository.createBroadcast(WORKSPACE, {
      name: "Now", text: "Hello", segment: "all_contacts", total: 12, startsAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    });

    await startDueBroadcasts(repository);

    expect(await repository.getBroadcast(WORKSPACE, broadcast.id)).toMatchObject({ status: "CANCELLED", closedReason: "missed_start" });
    expect(await used()).toBe(0);
  });

  it("never touches a broadcast saved the old way, whose messages are already queued", async () => {
    const old = await repository.createBroadcast(WORKSPACE, { name: "Old", text: "Hello", segment: "all_contacts", total: 3, status: "PENDING" });
    vi.useFakeTimers({ now: Date.now() + 72 * HOUR });

    await startDueBroadcasts(repository);

    expect(await repository.getBroadcast(WORKSPACE, old.id)).toMatchObject({ status: "PENDING", total: 3 });
    expect(queued).toEqual([]);
  });

  it("starts the others when one of them fails", async () => {
    await wrote("someone", new Date(), 1);
    const first = await schedule(new Date(Date.now() - 2_000));
    const second = await schedule(new Date(Date.now() - 1_000));
    const start = repository.startBroadcast.bind(repository);
    repository.startBroadcast = async (workspaceId, id, deliveries) => {
      if (id === first.id) throw new Error("database unavailable");
      return start(workspaceId, id, deliveries);
    };
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(await startDueBroadcasts(repository)).toMatchObject({ failed: 1, started: 1 });

    expect((await repository.getBroadcast(WORKSPACE, second.id))?.status).toBe("RUNNING");
    errorLog.mockRestore();
  });

  it("gives the month's broadcast back once for one the console cancelled before anything went out", async () => {
    const broadcast = await schedule(new Date(Date.now() + HOUR));
    await repository.cancelBroadcast(WORKSPACE, broadcast.id);
    expect(await used()).toBe(1);

    expect(await startDueBroadcasts(repository)).toMatchObject({ givenBack: 1 });
    expect(await startDueBroadcasts(repository)).toMatchObject({ givenBack: 0 });
    expect(await used()).toBe(0);
  });
});

describe("what a customer is told before confirming", () => {
  let repository: ReturnType<typeof createMemoryRepository>;
  const now = new Date("2026-12-20T15:30:00.000Z"); // 21:00 in India

  beforeEach(async () => {
    vi.useFakeTimers({ now });
    repository = createMemoryRepository();
    await repository.ensureWorkspace(WORKSPACE, "owner@example.test");
    await repository.upsertConnection({ workspaceId: WORKSPACE, igUserId: "ig_1", username: "shop", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    for (const [index, hoursAgo] of [1, 2, 23.5].entries()) {
      const receivedAt = new Date(now.getTime() - hoursAgo * HOUR).toISOString();
      await repository.touchContact(WORKSPACE, "ig_1", `person_${index}`, receivedAt);
      await repository.recordWebhookEvent(WORKSPACE, {
        providerEventId: `dm_${index}`, eventType: "message.received", receivedAt, payload: { accountId: "ig_1", recipientId: `person_${index}`, text: "hi" },
      });
    }
    mocks.getMonthlyDeliveryLimit.mockReset().mockResolvedValue(1_000);
    await repository.reserveMonthlyBroadcast(WORKSPACE, "2026-12-01", 10);
  });

  it("counts the people, the messages and the broadcasts left for a start now", async () => {
    expect(await previewBroadcast(repository, WORKSPACE, { segment: "all_contacts", startAt: null, broadcastsLimit: 10 })).toMatchObject({
      startsLater: false, people: 3, willMessage: 3, outOfTime: 0, messagesLeft: 1_000, messagesLimit: 1_000, broadcastsLeft: 9, broadcastsLimit: 10,
    });
  });

  it("says how many of them hear from which account, without those who run out of time", async () => {
    await repository.upsertConnection({ workspaceId: WORKSPACE, igUserId: "ig_2", username: "shop.two", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    // Messages of one account go out one after another, so the second of these two is too late.
    for (const [person, secondsLeft] of [["just_in_time", 5], ["too_late", 6]] as const) {
      const receivedAt = new Date(now.getTime() - 24 * HOUR + secondsLeft * 1_000).toISOString();
      await repository.touchContact(WORKSPACE, "ig_2", person, receivedAt);
      await repository.recordWebhookEvent(WORKSPACE, {
        providerEventId: person, eventType: "message.received", receivedAt, payload: { accountId: "ig_2", recipientId: person, text: "hi" },
      });
    }
    const ask = (startAt: Date | null) => previewBroadcast(repository, WORKSPACE, { segment: "all_contacts", startAt, broadcastsLimit: 10 });
    const expected = {
      people: 5, willMessage: 4, outOfTime: 1,
      accounts: [{ instagramAccountId: "ig_1", people: 3 }, { instagramAccountId: "ig_2", people: 1 }],
    };
    expect(await ask(null)).toMatchObject(expected);
    expect(await ask(new Date(now.getTime() + 2 * 24 * HOUR))).toMatchObject({ startsLater: true, ...expected });
  });

  it("says who runs out of time while quiet hours hold a later start", async () => {
    await repository.setMessagingWindow(WORKSPACE, { startHour: 21, endHour: 8, timezone: "Asia/Kolkata" });
    const preview = await previewBroadcast(repository, WORKSPACE, { segment: "all_contacts", startAt: null, broadcastsLimit: null });
    // Quiet hours are on now, so it starts at 8 and picks its people then.
    expect(preview).toMatchObject({ startsLater: true, startsAt: "2026-12-21T02:30:00.000Z", outOfTime: 0, broadcastsLeft: null });
  });

  it("measures a start next month against next month's messages", async () => {
    mocks.getMonthlyDeliveryLimit.mockResolvedValue(2);
    expect(await previewBroadcast(repository, WORKSPACE, { segment: "all_contacts", startAt: new Date("2027-01-02T06:00:00.000Z"), broadcastsLimit: 10 }))
      .toMatchObject({ startsLater: true, messagesLeft: 2, willMessage: 2 });
  });

  it("does not run out of messages without saying so", async () => {
    mocks.getMonthlyDeliveryLimit.mockResolvedValue(2);
    expect(await previewBroadcast(repository, WORKSPACE, { segment: "all_contacts", startAt: null, broadcastsLimit: 10 }))
      .toMatchObject({ people: 3, willMessage: 2, messagesLeft: 2 });
  });
});
