import { beforeEach, describe, expect, it, vi } from "vitest";

// --- conformance preamble: only Meta, Redis and BullMQ are faked -----------
vi.mock("server-only", () => ({}));
// Lead webhooks resolve their host before posting; answer without real DNS.
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));
vi.mock("bullmq", async () => (await import("./fakes")).bullmqModule);
vi.mock("ioredis", async () => (await import("./fakes")).ioredisModule);
vi.mock("@/src/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/src/lib/env")>();
  const { conformanceEnv } = await import("./fakes");
  return { ...actual, getServerEnv: () => conformanceEnv(actual.getServerEnv()) };
});
// The real module, minus what has side effects: no health server, and no
// liveness watchdog (a scenario's fake clock could otherwise trip it into
// process.exit).
vi.mock("@/src/lib/worker-health", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/worker-health")>()),
  createWorkerHealthServer: () => ({ listen() {}, unref() {}, close() {} }),
  workerHealthPort: () => 0,
  startLivenessWatchdog: () => () => undefined,
}));
vi.mock("@/src/lib/automation/background-tasks", async () => (await import("./fakes")).backgroundTasksModule);
vi.mock("@/src/lib/entitlements/memory-repository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/src/lib/entitlements/memory-repository")>();
  const { planStore } = await import("./fakes");
  return {
    ...actual,
    // The plan's monthly allowance is whatever the scenario set (null = unlimited).
    createMemoryEntitlementRepository: (seed?: Parameters<typeof actual.createMemoryEntitlementRepository>[0]) => {
      const inner = actual.createMemoryEntitlementRepository(seed);
      return {
        ...inner,
        async getWorkspaceEntitlement(workspaceId: string) {
          const config = await inner.getWorkspaceEntitlement(workspaceId);
          return config && { ...config, plan: { ...config.plan, monthlyDeliveryLimit: planStore.monthlyDeliveryLimit } };
        },
      };
    },
  };
});
vi.mock("@/src/lib/auth/session", async () => ({
  getValidatedSession: async () => (await import("./fakes")).sessionStore.session,
}));
// ---------------------------------------------------------------------------

import { envOverrides, fakeMeta, queueStore, type MetaCall } from "./fakes";
import {
  addAutomation,
  commentPayload,
  deliverInstagram,
  drain,
  IG_ACCOUNT,
  messagePayload,
  person,
  postbackPayload,
  postInstagramWebhook,
  queuedJobs,
  resetWorld,
  runSweep,
  seedWorkspace,
  setMonthlyDeliveryLimit,
  WORKSPACE_ID,
} from "./harness";
import { recordAccountThrottle, resetAccountPauseStateForTests } from "../account-pause";
import type { AutomationRecord, AutomationRepository } from "../../repository";
import type { FlowDefinitionV1, FlowDefinitionV2 } from "../types";

/**
 * One person's way through a comment-to-link campaign, from the comment to the
 * link: late taps, failures on the way, second comments, and daily limits.
 */
let repository: AutomationRepository;

beforeEach(async () => {
  repository = await resetWorld();
  await seedWorkspace(repository);
  // Account pauses and cool-downs live in process memory when Redis is faked.
  resetAccountPauseStateForTests();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const POST = {
  id: "media_launch",
  mediaType: "VIDEO" as const,
  mediaProductType: "REELS" as const,
  permalink: "https://www.instagram.com/reel/launch/",
  timestamp: "2026-10-01T09:00:00.000Z",
};

function campaign(overrides: Partial<FlowDefinitionV2> = {}): FlowDefinitionV2 {
  return {
    version: 2,
    trigger: { type: "comment", source: "specific_media", mediaIds: [POST.id], mediaSnapshots: [POST], match: "keyword", keywords: ["link"] },
    publicReplies: ["Sent you a DM!"],
    openingMessage: { text: "Want the link? Tap below.", optInButtonLabel: "Send it" },
    followGate: { required: true, notFollowingMessage: "Follow us first, then tap below.", recheckButtonLabel: "I followed" },
    delivery: { text: "Here it is!", url: "https://shop.example.com/launch", buttonLabel: "Open link" },
    ...overrides,
  };
}
const NO_GATE = { followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" } };

async function at<T>(time: number, run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(time);
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

const comment = (from: string, extra: Partial<Parameters<typeof commentPayload>[0]> = {}) =>
  deliverInstagram(commentPayload({ from, text: "link please", mediaId: POST.id, ...extra }));
const tap = (from: string, payload: string, when?: number) =>
  deliverInstagram(postbackPayload({ from, payload, ...(when ? { at: when } : {}) }));

const isLink = (call: MetaCall) => call.kind === "direct_message" && call.text === "Here it is!";
const isPrompt = (call: MetaCall) => call.kind === "direct_message" && call.text === "Follow us first, then tap below.";
const isOpening = (call: MetaCall) => call.kind === "private_reply";
const count = (match: (call: MetaCall) => boolean) => fakeMeta.calls.filter(match).length;
/** The payload of the button on the newest message of this kind. */
function button(match: (call: MetaCall) => boolean): string {
  const call = [...fakeMeta.calls].reverse().find((candidate) => match(candidate) && candidate.buttons);
  const payload = call?.buttons?.find((candidate) => candidate.type === "postback")?.payload;
  if (typeof payload !== "string") throw new Error("no button on that message");
  return payload;
}
const people = (automation: AutomationRecord) => repository.listParticipants(WORKSPACE_ID, automation.id, 50);
const only = async (automation: AutomationRecord) => (await people(automation))[0]!;
const history = async (automation: AutomationRecord) =>
  (await repository.listAutomationExecutions(WORKSPACE_ID, automation.id, 50)).map(({ status, reason }) => ({ status, reason }));
/** Because of the person, so Linkar does not try the message without its link button. */
const refuse = { status: 400, error: { message: "This person isn't available right now.", code: 551 } };
const noAnswer = { status: 0, network: true };

describe("a tap on an old button", () => {
  const start = Date.now();

  it("sends the link to someone who taps the next evening", async () => {
    const automation = await addAutomation(repository, "Launch", campaign(NO_GATE));
    const from = person();
    await at(start, () => comment(from));
    await at(start + 25 * HOUR, () => tap(from, button(isOpening)));

    expect(count(isLink)).toBe(1);
    expect(await only(automation)).toMatchObject({ state: "LINK_SENT" });
  });

  it("sends the link when the clean-up already closed the person's record", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    const from = person();
    fakeMeta.follows.set(from, true);
    await at(start, () => comment(from));
    await at(start + 25 * HOUR, () => runSweep("Participant retention sweep"));
    expect(await only(automation)).toMatchObject({ state: "EXPIRED" });

    const tappedAt = start + 9 * 24 * HOUR;
    await at(tappedAt, () => tap(from, button(isOpening)));

    expect(count(isLink)).toBe(1);
    const reached = await only(automation);
    expect(reached).toMatchObject({ state: "LINK_SENT", finalDeliveryStatus: "SENT" });
    expect(reached.finalDeliveryError).toBeUndefined();
    // The tap opened a new day to answer in.
    expect(reached.messagingWindowExpiresAt).toBe(new Date(tappedAt + 24 * HOUR).toISOString());
  });

  it("goes through the follow step on two old buttons", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    const from = person();
    await at(start, () => comment(from));
    await at(start + 25 * HOUR, () => runSweep("Participant retention sweep"));
    await at(start + 30 * HOUR, () => tap(from, button(isOpening)));
    expect(count(isPrompt)).toBe(1);

    await at(start + 55 * HOUR, () => runSweep("Participant retention sweep"));
    expect(await only(automation)).toMatchObject({ state: "EXPIRED" });
    fakeMeta.follows.set(from, true);
    await at(start + 60 * HOUR, () => tap(from, button(isPrompt)));

    expect(count(isLink)).toBe(1);
    expect(await only(automation)).toMatchObject({ state: "LINK_SENT", followStatus: true });
  });

  it("sends the link once, however often it is tapped", async () => {
    await addAutomation(repository, "Launch", campaign(NO_GATE));
    const from = person();
    await at(start, () => comment(from));
    await at(start + 26 * HOUR, () => tap(from, button(isOpening)));
    await at(start + 27 * HOUR, () => tap(from, button(isOpening)));
    await at(start + 90 * HOUR, () => tap(from, button(isOpening)));
    expect(count(isLink)).toBe(1);
  });

  it("stays quiet when the owner has switched the campaign off since", async () => {
    const automation = await addAutomation(repository, "Launch", campaign(NO_GATE));
    const late = person();
    const soon = person();
    await at(start, () => comment(late));
    const lateButton = button(isOpening);
    await at(start + 23 * HOUR, () => comment(soon));
    await repository.updateAutomation(WORKSPACE_ID, automation.id, { status: "PAUSED" });

    await at(start + 30 * HOUR, () => tap(late, lateButton));
    expect(count(isLink)).toBe(0);
    // Someone who is in the middle of it still gets what they were promised.
    await at(start + 30 * HOUR, () => tap(soon, button(isOpening)));
    expect(count(isLink)).toBe(1);

    // Switched on again, the old button works too.
    await repository.updateAutomation(WORKSPACE_ID, automation.id, { status: "ACTIVE" });
    await at(start + 31 * HOUR, () => tap(late, lateButton));
    expect(count(isLink)).toBe(2);
  });

  it("does not write to someone whose tap itself is more than a day old", async () => {
    const automation = await addAutomation(repository, "Launch", campaign(NO_GATE));
    const from = person();
    await at(start, () => comment(from));
    // Meta delivers this tap 25 hours late: Instagram no longer takes an answer to it.
    await at(start + 26 * HOUR, () => tap(from, button(isOpening), start + HOUR));
    expect(count(isLink)).toBe(0);
    expect(await only(automation)).toMatchObject({ state: "EXPIRED" });

    await at(start + 27 * HOUR, () => tap(from, button(isOpening)));
    expect(count(isLink)).toBe(1);
  });
});

describe("a follow check that fails", () => {
  const isCheck = (call: MetaCall) => call.kind === "follow_check";

  it("is asked again after a dropped connection, and the link goes out for the same tap", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    const from = person();
    fakeMeta.follows.set(from, true);
    await comment(from);
    fakeMeta.fail(isCheck, { status: 0, network: true, times: 2 });
    const report = await tap(from, button(isOpening));

    expect(report.failed).toHaveLength(0);
    expect(count(isCheck)).toBe(3);
    expect(count(isLink)).toBe(1);
    expect(await only(automation)).toMatchObject({ state: "LINK_SENT" });
  });

  it("does not end it for the person: the next tap checks again", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    const from = person();
    fakeMeta.follows.set(from, true);
    await comment(from);
    fakeMeta.fail(isCheck, { status: 0, network: true, times: 6 });
    await tap(from, button(isOpening));
    expect(await only(automation)).toMatchObject({ state: "FAILED", followCheckError: "Follower verification failed" });
    expect(count(isLink)).toBe(0);

    await tap(from, button(isOpening), Date.now() + MINUTE);
    expect(count(isLink)).toBe(1);
    expect(await only(automation)).toMatchObject({ state: "LINK_SENT" });
  });

  it("works the same on the second button", async () => {
    await addAutomation(repository, "Launch", campaign());
    const from = person();
    await comment(from);
    await tap(from, button(isOpening));
    fakeMeta.follows.set(from, true);
    fakeMeta.fail(isCheck, { status: 400, error: { message: "Unsupported get request", code: 100 } });
    await tap(from, button(isPrompt), Date.now() + MINUTE);
    expect(count(isLink)).toBe(0);

    await tap(from, button(isPrompt), Date.now() + 2 * MINUTE);
    expect(count(isLink)).toBe(1);
  });

  it("asks someone who was refused the message to follow again when they tap", async () => {
    await addAutomation(repository, "Launch", campaign());
    const from = person();
    await comment(from);
    fakeMeta.fail(isPrompt, refuse);
    await tap(from, button(isOpening));
    expect(count(isPrompt)).toBe(1);
    await tap(from, button(isOpening), Date.now() + MINUTE);
    expect(count(isPrompt)).toBe(2);
  });
});

describe("a link message that fails", () => {
  it("goes out at the next tap when Instagram refused it", async () => {
    const automation = await addAutomation(repository, "Launch", campaign(NO_GATE));
    const from = person();
    await comment(from);
    fakeMeta.fail(isLink, refuse);
    await tap(from, button(isOpening));
    expect(await only(automation)).toMatchObject({ state: "FAILED", finalDeliveryStatus: "FAILED" });

    await tap(from, button(isOpening), Date.now() + MINUTE);
    expect(count(isLink)).toBe(2);
    expect(await only(automation)).toMatchObject({ state: "LINK_SENT", finalDeliveryStatus: "SENT" });
  });

  it("goes out again when it may have arrived, but only for someone who asks again", async () => {
    const start = Date.now();
    const automation = await addAutomation(repository, "Launch", campaign());
    const from = person();
    fakeMeta.follows.set(from, true);
    await comment(from);
    fakeMeta.fail(isLink, noAnswer);
    await tap(from, button(isOpening), start);
    expect(await only(automation)).toMatchObject({ state: "FAILED" });

    // The second half of a double tap, and Meta sending the same tap once more.
    await tap(from, button(isOpening), start + 2_000);
    await tap(from, button(isOpening), start);
    expect(count(isLink)).toBe(1);

    await tap(from, button(isOpening), start + MINUTE);
    expect(count(isLink)).toBe(2);
    expect(await only(automation)).toMatchObject({ state: "LINK_SENT", finalDeliveryStatus: "SENT" });
    await tap(from, button(isOpening), start + 2 * MINUTE);
    expect(count(isLink)).toBe(2);
  });

  it("stays under Failed when they tap twice in a row, so the owner can retry and a new comment starts anew", async () => {
    const automation = await addAutomation(repository, "Launch", campaign(NO_GATE));
    const start = Date.now();
    const from = person();
    await at(start, () => comment(from));
    fakeMeta.fail(isLink, refuse);
    await at(start + MINUTE, () => tap(from, button(isOpening)));
    const failed = await only(automation);
    expect(failed).toMatchObject({ state: "FAILED", finalDeliveryStatus: "FAILED" });
    await at(start + MINUTE + 4_000, () => tap(from, button(isOpening)));
    expect(await only(automation)).toMatchObject({ state: "FAILED", finalDeliveryStatus: "FAILED", finalDeliveryError: failed.finalDeliveryError });
    expect(count(isLink)).toBe(1);

    await at(start + 2 * MINUTE, () => comment(from));
    expect(count(isOpening)).toBe(2);
    await at(start + 3 * MINUTE, () => tap(from, button(isOpening)));
    expect(count(isLink)).toBe(2);
  });

  it("brings the first message again to someone who comments again, once", async () => {
    for (const failure of [refuse, noAnswer]) {
      const automation = await addAutomation(repository, "Launch", campaign(NO_GATE));
      const from = person();
      await comment(from);
      fakeMeta.fail(isLink, failure);
      await tap(from, button(isOpening));
      const before = count(isOpening);

      await comment(from);
      await comment(from);
      expect(count(isOpening)).toBe(before + 1);
      const links = count(isLink);
      await tap(from, button(isOpening));
      expect(count(isLink)).toBe(links + 1);
      expect((await people(automation)).map(({ state }) => state).sort()).toEqual(["FAILED", "LINK_SENT"]);
      await repository.updateAutomation(WORKSPACE_ID, automation.id, { status: "PAUSED" });
    }
  });
});

/** Instagram has the first message, and its answer got lost on the way back. The person comments once more. */
describe("a button that arrived although nobody heard back from Instagram", () => {
  async function unconfirmed(definition: FlowDefinitionV2) {
    const automation = await addAutomation(repository, "Launch", definition);
    const from = person();
    fakeMeta.fail(isOpening, noAnswer);
    await comment(from);
    expect(await only(automation)).toMatchObject({ state: "FAILED" });
    return { automation, from, older: button(isOpening) };
  }

  it("leads to the link when Instagram refused the message of the newer comment", async () => {
    const { automation, from, older } = await unconfirmed(campaign(NO_GATE));
    fakeMeta.fail(isOpening, refuse);
    await comment(from);
    await tap(from, older);
    expect(count(isLink)).toBe(1);
    expect((await people(automation)).map(({ state }) => state).sort()).toEqual(["FAILED", "LINK_SENT"]);
    // They have it now, whatever they comment next.
    await comment(from);
    expect(count(isOpening)).toBe(2);
  });

  it("leads to the link when the campaign was full by the time of the newer comment", async () => {
    const { automation, from, older } = await unconfirmed(campaign({ ...NO_GATE, dailySendLimit: 1 }));
    await comment(from);
    expect(count(isOpening)).toBe(1);
    await tap(from, older);
    expect(count(isLink)).toBe(1);
    expect((await people(automation)).map(({ state, openingError }) => ({ state, openingError }))).toEqual(expect.arrayContaining([
      { state: "LINK_SENT", openingError: undefined },
      { state: "EXPIRED", openingError: "They answered the message for an earlier comment" },
    ]));
  });

  it("leads to the link while the message of the newer comment is on its way", async () => {
    const { automation, from, older } = await unconfirmed(campaign(NO_GATE));
    const { fetch } = fakeMeta;
    let tapped = false;
    vi.stubGlobal("fetch", async (...request: Parameters<typeof fetch>) => {
      if (!tapped) {
        tapped = true;
        await postInstagramWebhook(postbackPayload({ from, payload: older }));
        const job = queuedJobs().at(-1)!;
        await queueStore.processors.get(job.queueName)!(job, "conformance-token");
        job.state = "completed";
      }
      return fetch(...request);
    });
    await comment(from);
    expect(count(isLink)).toBe(1);
    expect((await people(automation)).map(({ state }) => state).sort()).toEqual(["LINK_SENT", "OPENING_SENT"]);
  });
});

describe("the first button, after “please follow”", () => {
  it("checks again, and sends the link to someone who followed", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    const from = person();
    await comment(from);
    const first = button(isOpening);
    await tap(from, first);
    expect(count(isPrompt)).toBe(1);

    fakeMeta.follows.set(from, true);
    await tap(from, first, Date.now() + MINUTE);
    expect(count(isLink)).toBe(1);
    expect(await only(automation)).toMatchObject({ state: "LINK_SENT", followStatus: true });
  });

  it.each([["the same day", false], ["days later, when their record is closed", true]])("starts anew for someone who used up the checks and comments again %s", async (_when, closed) => {
    await addAutomation(repository, "Launch", campaign());
    const start = Date.now();
    const from = person();
    await at(start, () => comment(from));
    await at(start + MINUTE, () => tap(from, button(isOpening)));
    for (let check = 1; check <= 11; check += 1) await at(start + (check + 1) * MINUTE, () => tap(from, button(isPrompt)));
    expect(count(isPrompt)).toBe(11);

    fakeMeta.follows.set(from, true);
    const back = start + (closed ? 72 * HOUR : HOUR);
    if (closed) await at(back, () => runSweep("Participant retention sweep"));
    await at(back, () => tap(from, button(isPrompt)));
    expect(count(isLink)).toBe(0);
    await at(back + MINUTE, () => comment(from));
    await at(back + 2 * MINUTE, () => tap(from, button(isOpening)));
    expect(count(isLink)).toBe(1);
  });

  it("answers a double tap once", async () => {
    await addAutomation(repository, "Launch", campaign());
    const from = person();
    await comment(from);
    const first = button(isOpening);
    await tap(from, first);
    await tap(from, first, Date.now() + 2_000);
    expect(fakeMeta.calls.filter((call) => call.kind === "direct_message")).toHaveLength(1);
  });

  it("sends the link right away once the owner took the follow step out", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    const from = person();
    await comment(from);
    await tap(from, button(isOpening));
    await repository.updateAutomation(WORKSPACE_ID, automation.id, { definition: campaign(NO_GATE) });
    await tap(from, button(isPrompt), Date.now() + MINUTE);
    expect(count(isLink)).toBe(1);
  });
});

describe("one person who comments several times", () => {
  const isPublicReply = (call: MetaCall) => call.kind === "public_reply";

  it("gets the public reply and the DM once", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    const from = person();
    for (let index = 0; index < 5; index += 1) await comment(from);

    expect(count(isOpening)).toBe(1);
    expect(count(isPublicReply)).toBe(1);
    expect(await people(automation)).toHaveLength(1);
    const reason = "This automation replies once per person, and this person already got its message";
    expect(await history(automation)).toEqual(expect.arrayContaining(Array.from({ length: 4 }, () => ({ status: "SKIPPED", reason }))));

    // Somebody else still gets theirs.
    await comment(person());
    expect(count(isOpening)).toBe(2);
  });

  it("gets it once even when two comments arrive together", async () => {
    await addAutomation(repository, "Launch", campaign());
    const from = person();
    await Promise.all([
      postInstagramWebhook(commentPayload({ from, text: "link", mediaId: POST.id })),
      postInstagramWebhook(commentPayload({ from, text: "link please", mediaId: POST.id })),
    ]);
    await drain();
    expect(count(isOpening)).toBe(1);
    expect(count(isPublicReply)).toBe(1);
  });

  it("gets a reply every time when the owner chose that", async () => {
    const everyTime = campaign();
    everyTime.trigger = { ...everyTime.trigger, replyOncePerUser: false };
    await addAutomation(repository, "Launch", everyTime);
    const from = person();
    await comment(from);
    await comment(from);
    expect(count(isOpening)).toBe(2);
    expect(count(isPublicReply)).toBe(2);
  });

  it("is remembered from before the option existed, and while it was off", async () => {
    const everyTime = campaign();
    everyTime.trigger = { ...everyTime.trigger, replyOncePerUser: false };
    const automation = await addAutomation(repository, "Launch", everyTime);
    const from = person();
    await comment(from);
    expect((await only(automation)).oncePerPersonKey).toBeUndefined();
    await repository.updateAutomation(WORKSPACE_ID, automation.id, { definition: campaign() });
    await comment(from);
    expect(count(isOpening)).toBe(1);
  });

  it("leaves nothing for another automation to answer", async () => {
    await addAutomation(repository, "Launch", campaign());
    const price: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "comment", match: "any", keywords: [], mediaIds: [] },
      conditions: [],
      actions: [{ type: "private_reply", text: "Rs 499" }],
    };
    await addAutomation(repository, "Price", price);
    const from = person();
    await comment(from);
    await comment(from);
    expect(count(isOpening)).toBe(1);
  });

  it("gets the message on a later comment when it never went out for the first", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    const from = person();
    fakeMeta.fail(isOpening, refuse);
    await comment(from);
    expect(await only(automation)).toMatchObject({ state: "FAILED" });

    await comment(from);
    expect(count(isOpening)).toBe(2);
    expect((await people(automation)).map(({ state }) => state).sort()).toEqual(["FAILED", "OPENING_SENT"]);
    await comment(from);
    expect(count(isOpening)).toBe(2);
  });

  it("gets the message on a later comment when the campaign was full that day", async () => {
    const start = Date.now();
    await addAutomation(repository, "Launch", campaign({ dailySendLimit: 1 }));
    await at(start, () => comment(person()));
    const from = person();
    await at(start, () => comment(from));
    expect(count(isOpening)).toBe(1);
    await at(start + 25 * HOUR, () => comment(from));
    expect(count(isOpening)).toBe(2);
  });
});

describe("the daily limit", () => {
  // Late tomorrow morning in India: some minutes later is still the same day.
  const start = new Date().setUTCHours(30, 0, 0, 0);

  it("counts people, and lets everyone who has started finish", async () => {
    const automation = await addAutomation(repository, "Launch", campaign({ dailySendLimit: 2 }));
    const [first, second, third] = [person(), person(), person()];
    for (const from of [first, second]) {
      await comment(from);
      const opening = button(isOpening);
      await tap(from, opening);
      fakeMeta.follows.set(from, true);
      await tap(from, button(isPrompt), Date.now() + MINUTE);
    }
    await comment(third);

    expect(count(isOpening)).toBe(2);
    expect(count(isPrompt)).toBe(2);
    expect(count(isLink)).toBe(2);
    expect(fakeMeta.calls.filter((call) => call.kind === "public_reply")).toHaveLength(2);
    const [refused] = (await people(automation)).filter(({ state }) => state !== "LINK_SENT");
    expect(refused).toMatchObject({
      publicReplyStatus: "SKIPPED",
      openingStatus: "SKIPPED",
      openingError: "This automation reached its limit for the day",
    });
  });

  it("lets someone finish on a later day that is already full", async () => {
    await addAutomation(repository, "Launch", campaign({ ...NO_GATE, dailySendLimit: 1 }));
    const from = person();
    await at(start, () => comment(from));
    const opening = button(isOpening);
    await at(start + 25 * HOUR, () => comment(person()));
    await at(start + 25 * HOUR + MINUTE, () => tap(from, opening));
    expect(count(isLink)).toBe(1);
  });

  it("gives the place to the next person when nothing went out", async () => {
    await addAutomation(repository, "Launch", campaign({ publicReplies: [], dailySendLimit: 1 }));
    fakeMeta.fail(isOpening, refuse);
    await comment(person());
    await comment(person());
    await comment(person());
    // The refused one, and one more: the third is over the limit.
    expect(count(isOpening)).toBe(2);
  });

  it("counts someone who may comment again once a day", async () => {
    const everyTime = campaign({ dailySendLimit: 2 });
    everyTime.trigger = { ...everyTime.trigger, replyOncePerUser: false };
    await addAutomation(repository, "Launch", everyTime);
    const from = person();
    await at(start, () => comment(from));
    await at(start + MINUTE, () => comment(from));
    await at(start + 2 * MINUTE, () => comment(from));
    await at(start + 3 * MINUTE, () => comment(person()));
    expect(count(isOpening)).toBe(4);
    await at(start + 4 * MINUTE, () => comment(person()));
    expect(count(isOpening)).toBe(4);
  });
});

describe("the names in a campaign's messages", () => {
  const personal = campaign({
    publicReplies: ["Hi {username}, sent you a DM!"],
    openingMessage: { text: "Hi {username}! You asked for {keyword} under {media}.", optInButtonLabel: "Yes, {username}" },
    followGate: { required: true, notFollowingMessage: "{username}, follow us for the {keyword}.", recheckButtonLabel: "I followed" },
    delivery: { text: "Here you go, {username}: {keyword}", url: "https://shop.example.com/launch", buttonLabel: "For {username}" },
  });
  const run = async (username: string) => {
    await addAutomation(repository, "Launch", personal);
    const from = person();
    await comment(from, { username });
    await tap(from, button(isOpening));
    fakeMeta.follows.set(from, true);
    await tap(from, button((call) => call.kind === "direct_message"), Date.now() + MINUTE);
    return fakeMeta.calls.filter((call) => call.text).map((call) => call.text);
  };

  it("are filled in everywhere, in public and in private", async () => {
    expect((await run("asha.crafts")).sort()).toEqual([
      "Hi asha.crafts! You asked for link under your post.",
      "Hi asha.crafts, sent you a DM!",
      "Here you go, asha.crafts: link",
      "asha.crafts, follow us for the link.",
    ].sort());
  });

  it("read well when Instagram gives no name", async () => {
    const texts = await run("");
    expect(texts).toContain("Hi there, sent you a DM!");
    expect(texts.join(" ")).not.toMatch(/[{}]/);
  });

  it("never make a button longer than Instagram takes", async () => {
    await run("a_very_long_instagram_name_30ch");
    const titles = fakeMeta.calls.flatMap((call) => call.buttons ?? []).map(({ title }) => title as string);
    expect(titles).toContain("Yes, a_very_long_ins");
    expect(titles).toContain("For a_very_long_inst");
    expect(titles.every((title) => title.length <= 20)).toBe(true);
  });
});

describe("two versions of a message", () => {
  const versions = campaign({
    ...NO_GATE,
    openingMessage: { text: "Opening A", textVariants: ["Opening B"], optInButtonLabel: "Send it" },
    delivery: { text: "Link A", textVariants: ["Link B"], url: "https://shop.example.com/launch", buttonLabel: "Open link" },
  });

  it("are counted under the text the person got, also after a retry", async () => {
    const automation = await addAutomation(repository, "Launch", versions);
    const got = new Map<string, { opening?: string; delivery?: string }>();
    for (let index = 0; index < 40; index += 1) {
      const from = person();
      const before = fakeMeta.calls.length;
      fakeMeta.fail(isOpening, { status: 500, error: { message: "Try later", code: 2 } });
      await comment(from);
      fakeMeta.fail((call) => call.kind === "direct_message", { status: 500, error: { message: "Try later", code: 2 } });
      await tap(from, button(isOpening));
      const texts = fakeMeta.calls.slice(before).map((call) => call.text).filter(Boolean) as string[];
      // The second attempt sends what the first one tried to.
      expect(new Set(texts.filter((text) => text.startsWith("Opening"))).size).toBe(1);
      expect(new Set(texts.filter((text) => text.startsWith("Link"))).size).toBe(1);
      got.set(from, {
        opening: texts.find((text) => text.startsWith("Opening"))!.at(-1),
        delivery: texts.find((text) => text.startsWith("Link"))!.at(-1),
      });
    }
    const recorded = await people(automation);
    expect(recorded).toHaveLength(40);
    for (const row of recorded) {
      expect({ opening: row.variantLabel, delivery: row.deliveryVariantLabel }).toEqual(got.get(row.igScopedUserId!));
    }
    // Both versions of both messages are in use, independently of each other.
    const pairs = new Set(recorded.map((row) => `${row.variantLabel}${row.deliveryVariantLabel}`));
    expect(pairs).toEqual(new Set(["AA", "AB", "BA", "BB"]));
  });
});

describe("“Retry delivery”", () => {
  const start = Date.now();
  const isPublicReply = (call: MetaCall) => call.kind === "public_reply";

  async function retry(automation: AutomationRecord, participantId: string) {
    const { POST } = await import("@/app/api/automations/[id]/activity/retry/route");
    const response = await POST(
      new Request(`https://app.linkar.test/api/automations/${automation.id}/activity/retry`, {
        method: "POST",
        body: JSON.stringify({ participantId }),
      }),
      { params: Promise.resolve({ id: automation.id }) },
    );
    expect(response.status).toBe(200);
    return ((await response.json()) as { data: { outcome: string; message: string } }).data;
  }

  /** Someone who tapped, and whose link Instagram refused. */
  async function refusedLink(definition = campaign(NO_GATE)) {
    const automation = await addAutomation(repository, "Launch", definition);
    const from = person();
    await comment(from);
    fakeMeta.fail(isLink, refuse);
    await tap(from, button(isOpening));
    expect(await only(automation)).toMatchObject({ state: "FAILED", finalDeliveryStatus: "FAILED" });
    return { automation, from, id: (await only(automation)).id };
  }

  it("sends the first message, and not the public reply that is there already", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    fakeMeta.fail(isOpening, refuse);
    await comment(person());
    const { id } = await only(automation);

    expect(await retry(automation, id)).toEqual({ outcome: "sent", message: "Sent. They have the first message now." });
    expect(count(isOpening)).toBe(2);
    expect(count(isPublicReply)).toBe(1);
    expect(await only(automation)).toMatchObject({ state: "OPENING_SENT", openingStatus: "SENT" });

    await tap((await only(automation)).igScopedUserId!, button(isOpening));
    expect(count(isPrompt)).toBe(1);
  });

  it("sends a refused public reply too", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    fakeMeta.fail(isOpening, refuse);
    fakeMeta.fail(isPublicReply, refuse);
    await comment(person());
    await retry(automation, (await only(automation)).id);
    expect(count(isPublicReply)).toBe(2);
    expect(await only(automation)).toMatchObject({ state: "OPENING_SENT", publicReplyStatus: "SENT" });
  });

  it("sends the link, and moves nobody back a step", async () => {
    const { automation, id } = await refusedLink();
    expect(await retry(automation, id)).toEqual({ outcome: "sent", message: "Sent. They have the link now." });
    expect(count(isLink)).toBe(2);
    expect(count(isOpening)).toBe(1);
    expect(await only(automation)).toMatchObject({ state: "LINK_SENT", finalDeliveryStatus: "SENT" });
    expect(await retry(automation, id)).toEqual({ outcome: "refused", message: "Only failed deliveries can be retried." });
  });

  it("checks again whether they follow, and says what happened", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    const from = person();
    await comment(from);
    fakeMeta.fail((call) => call.kind === "follow_check", { status: 400, error: { message: "Unsupported get request", code: 100 } });
    await tap(from, button(isOpening));
    const { id } = await only(automation);
    expect(await retry(automation, id)).toEqual({
      outcome: "sent",
      message: "They don't follow you yet, so Linkar asked them to follow first.",
    });
    expect(count(isPrompt)).toBe(1);
    expect(await only(automation)).toMatchObject({ state: "FOLLOW_REQUIRED" });
  });

  it("works after moving to a plan with more messages", async () => {
    const automation = await addAutomation(repository, "Launch", campaign({ publicReplies: [] }));
    await setMonthlyDeliveryLimit(1);
    await comment(person());
    const from = person();
    await comment(from);
    const waiting = (await people(automation)).find(({ state }) => state === "FAILED")!;
    expect(waiting.openingError).toBe("Monthly delivery limit reached");
    expect(await retry(automation, waiting.id)).toEqual({
      outcome: "failed",
      message: "It didn't go out: Monthly delivery limit reached.",
    });

    await setMonthlyDeliveryLimit(100);
    expect(await retry(automation, waiting.id)).toMatchObject({ outcome: "sent" });
    expect(count(isOpening)).toBe(2);
  });

  it("says why when it fails again, and can be asked once more", async () => {
    const { automation, id } = await refusedLink();
    fakeMeta.fail(isLink, refuse);
    const again = await retry(automation, id);
    expect(again).toMatchObject({ outcome: "failed" });
    expect(again.message).toMatch(/^It didn't go out: .+\.$/);
    expect(await only(automation)).toMatchObject({ state: "FAILED", finalDeliveryStatus: "FAILED" });
    expect(await retry(automation, id)).toMatchObject({ outcome: "sent" });
    expect(count(isLink)).toBe(3);
  });

  it("never sends again what may have arrived", async () => {
    const automation = await addAutomation(repository, "Launch", campaign(NO_GATE));
    const [first, second] = [person(), person()];
    fakeMeta.fail(isOpening, noAnswer);
    await comment(first);
    await comment(second);
    fakeMeta.fail(isLink, noAnswer);
    await tap(second, button(isOpening));
    const before = fakeMeta.calls.length;
    for (const { id, state, openingStatus } of await people(automation)) {
      expect(state).toBe("FAILED");
      expect(await retry(automation, id)).toEqual({
        outcome: "refused",
        message: `Instagram may have delivered this message already, so Linkar won't send it twice. ${openingStatus === "SENT"
          ? "If they tap the button in their chat again, they get it again."
          : "If they comment again, they get it again."}`,
      });
    }
    expect(fakeMeta.calls).toHaveLength(before);
  });

  it("does not write to someone whose day is over, but does when they wrote since", async () => {
    const { automation, from, id } = await refusedLink();
    expect(await at(start + 25 * HOUR, () => retry(automation, id))).toEqual({
      outcome: "refused",
      message: "Instagram only lets Linkar write to someone within 24 hours of their last message or tap. The button in their chat still works: when they tap it, the link goes out.",
    });
    await at(start + 26 * HOUR, () => deliverInstagram(messagePayload({ from, text: "where is my link?", at: start + 26 * HOUR })));
    expect(await at(start + 27 * HOUR, () => retry(automation, id))).toMatchObject({ outcome: "sent" });
  });

  it("does not answer a comment that is more than 7 days old", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    fakeMeta.fail(isOpening, refuse);
    await at(start, () => comment(person()));
    const { id } = await only(automation);
    expect(await at(start + 8 * 24 * HOUR, () => retry(automation, id))).toEqual({
      outcome: "refused",
      message: "Instagram only allows a private reply within 7 days of the comment.",
    });
    expect(count(isOpening)).toBe(1);
  });

  describe("for someone who commented again since", () => {
    const HAS_IT = "This automation replies once per person, and this person has its message already, for another comment.";
    const NEWER_COUNTS = "This automation replies once per person, and this person commented again since. If that comment failed too, retry it instead.";
    /** Their first comment, whose message Instagram refused. */
    async function refusedComment(definition = campaign({ publicReplies: [] })) {
      const automation = await addAutomation(repository, "Launch", definition);
      const from = person();
      fakeMeta.fail(isOpening, refuse);
      await at(start, () => comment(from));
      return { automation, from, id: (await only(automation)).id };
    }
    const newest = async (automation: AutomationRecord, id: string) => (await people(automation)).find((row) => row.id !== id)!;

    it("never sends the message a second time", async () => {
      const { automation, from, id } = await refusedComment();
      await at(start + HOUR, () => comment(from));
      expect(count(isOpening)).toBe(2);
      const before = await repository.getParticipantById(id);

      expect(await retry(automation, id)).toEqual({ outcome: "refused", message: HAS_IT });
      expect(count(isOpening)).toBe(2);
      expect(await repository.getParticipantById(id)).toEqual(before);
    });

    it("leaves it to the newer comment, also when that one failed too", async () => {
      const { automation, from, id } = await refusedComment();
      fakeMeta.fail(isOpening, refuse);
      await at(start + HOUR, () => comment(from));
      expect(await retry(automation, id)).toEqual({ outcome: "refused", message: NEWER_COUNTS });
      expect(count(isOpening)).toBe(2);

      expect(await retry(automation, (await newest(automation, id)).id)).toMatchObject({ outcome: "sent" });
      expect(await retry(automation, id)).toEqual({ outcome: "refused", message: HAS_IT });
      expect(count(isOpening)).toBe(3);
    });

    it("sends it once when they comment in the very same moment", async () => {
      for (const moment of ["before", "after"] as const) {
        const { automation, from, id } = await refusedComment();
        const sent = count(isOpening);
        // The comment comes in right before or right after the retry takes its turn.
        const change = repository.transitionParticipant.bind(repository);
        let begun = false;
        const spy = vi.spyOn(repository, "transitionParticipant").mockImplementation(async (rowId, states, patch) => {
          if (begun || rowId !== id || patch.state !== "COMMENT_MATCHED") return change(rowId, states, patch);
          begun = true;
          if (moment === "before") await at(start + HOUR, () => comment(from));
          const changed = await change(rowId, states, patch);
          if (moment === "after") await comment(from);
          return changed;
        });
        const answer = await at(start + HOUR, () => retry(automation, id));
        spy.mockRestore();
        expect(begun).toBe(true);
        expect(answer).toMatchObject(moment === "before" ? { outcome: "refused", message: HAS_IT } : { outcome: "sent" });
        expect(count(isOpening)).toBe(sent + 1);
        await repository.updateAutomation(WORKSPACE_ID, automation.id, { status: "PAUSED" });
      }
    });

    it("still works for a failure from before Linkar kept track, and counts from then on", async () => {
      const { automation, from, id } = await refusedComment();
      await repository.transitionParticipant(id, ["FAILED"], { oncePerPersonKey: null });
      expect(await retry(automation, id)).toMatchObject({ outcome: "sent" });
      await comment(from);
      expect(count(isOpening)).toBe(2);
    });

    it("answers each of their comments when the owner chose that", async () => {
      const everyTime = campaign({ publicReplies: [] });
      everyTime.trigger = { ...everyTime.trigger, replyOncePerUser: false };
      const { automation, from, id } = await refusedComment(everyTime);
      await comment(from);
      expect(await retry(automation, id)).toMatchObject({ outcome: "sent" });
      expect(count(isOpening)).toBe(3);
    });

    it("sends nothing once they said stop", async () => {
      const { automation, from, id } = await refusedComment();
      await deliverInstagram(messagePayload({ from, text: "STOP" }));
      expect(await retry(automation, id)).toEqual({ outcome: "refused", message: "This person asked not to get automated messages." });
      expect(count(isOpening)).toBe(1);
    });

    it("sends nothing when Linkar no longer knows who wrote the comment", async () => {
      const { automation, id } = await refusedComment();
      await repository.transitionParticipant(id, ["FAILED"], { oncePerPersonKey: null });
      await repository.deleteOldWebhookEvents(new Date(Date.now() + HOUR).toISOString());
      expect(await retry(automation, id)).toEqual({
        outcome: "refused",
        message: "Linkar no longer knows who wrote this comment, so it can't tell whether they have the message already.",
      });
      expect(count(isOpening)).toBe(1);
    });
  });

  it("goes through on a day whose limit is reached: the owner asked for this person", async () => {
    const automation = await addAutomation(repository, "Launch", campaign({ publicReplies: [], dailySendLimit: 1 }));
    fakeMeta.fail(isOpening, refuse);
    await comment(person());
    await comment(person());
    const waiting = (await people(automation)).find(({ state }) => state === "FAILED")!;
    expect(await retry(automation, waiting.id)).toMatchObject({ outcome: "sent" });
  });

  it("leaves somebody alone who said stop and whose contact was deleted since", async () => {
    const { automation, from, id } = await refusedLink();
    await repository.recordMessagingOptOut({ workspaceId: WORKSPACE_ID, instagramAccountId: IG_ACCOUNT, igScopedUserId: from, source: "contact_deleted", optedOutAt: new Date().toISOString() });
    expect(await retry(automation, id)).toEqual({ outcome: "refused", message: "This person asked not to get automated messages." });
  });

  it("leaves a chat alone that a teammate has taken over, until automations are resumed", async () => {
    const { automation, from, id } = await refusedLink();
    const message = "Your team is handling this conversation, so automated messages are paused for this person. Resume automations for them in the inbox, then retry.";
    const before = fakeMeta.calls.length;
    await repository.pauseContactAutomations(WORKSPACE_ID, IG_ACCOUNT, from, new Date(start + 12 * HOUR).toISOString(), "manual_reply");
    expect(await retry(automation, id)).toEqual({ outcome: "refused", message });
    await repository.resumeContactAutomations(WORKSPACE_ID, (await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, from))!.id);
    await repository.pauseParticipant(id, "Wants to talk", "user_owner", new Date(start).toISOString());
    expect(await retry(automation, id)).toEqual({ outcome: "refused", message });
    expect(fakeMeta.calls).toHaveLength(before);

    await repository.resumeParticipant(id, new Date(start).toISOString());
    expect(await retry(automation, id)).toMatchObject({ outcome: "sent" });
  });

  it("sends nothing from an account that the plan has no room for", async () => {
    const { automation, id } = await refusedLink();
    const connected = (await repository.findWorkspaceByInstagramAccount(IG_ACCOUNT))!;
    await repository.upsertConnection({ ...connected.connection, planLimitedAt: new Date().toISOString() } as typeof connected.connection);
    const before = fakeMeta.calls.length;
    expect(await retry(automation, id)).toEqual({
      outcome: "refused",
      message: "Your plan has room for fewer accounts, so this one doesn't reply for now. Upgrade or disconnect another account, then retry.",
    });
    expect(fakeMeta.calls).toHaveLength(before);
  });

  it("leaves it to the newer comment when that one's message reached them", async () => {
    const { automation, from, id } = await refusedLink();
    await comment(from);
    expect(await retry(automation, id)).toEqual({
      outcome: "refused",
      message: "This automation replies once per person, and this person has its message already, for another comment.",
    });
    // Both failed: either of them can be asked for.
    fakeMeta.fail(isLink, refuse);
    await tap(from, button(isOpening));
    expect((await people(automation)).map(({ state }) => state)).toEqual(["FAILED", "FAILED"]);
    expect(await retry(automation, id)).toMatchObject({ outcome: "sent" });
  });

  it("does not call a message failed that went out while its public reply was still being posted", async () => {
    const automation = await addAutomation(repository, "Launch", campaign(NO_GATE));
    const from = person();
    fakeMeta.fail(isOpening, refuse);
    let answer: Awaited<ReturnType<typeof retry>> | undefined;
    const { fetch } = fakeMeta;
    vi.stubGlobal("fetch", async (...request: Parameters<typeof fetch>) => {
      const [url] = request;
      if (!answer && String(url instanceof Request ? url.url : url).includes("/replies")) {
        await vi.waitFor(async () => expect((await only(automation)).state).toBe("FAILED"));
        answer = await retry(automation, (await only(automation)).id);
      }
      return fetch(...request);
    });
    await comment(from);
    expect(answer).toEqual({ outcome: "sent", message: "Sent. They have the first message now." });
    expect(count(isPublicReply)).toBe(1);
    await tap(from, button(isOpening));
    expect(await only(automation)).toMatchObject({ state: "LINK_SENT", publicReplyStatus: "SENT" });
  });

  it("leaves people alone who said stop, and campaigns that are off", async () => {
    const { automation, from, id } = await refusedLink();
    await repository.updateAutomation(WORKSPACE_ID, automation.id, { status: "PAUSED" });
    expect(await retry(automation, id)).toEqual({ outcome: "refused", message: "Turn this automation on, then retry." });
    await repository.updateAutomation(WORKSPACE_ID, automation.id, { status: "ACTIVE" });
    await deliverInstagram(messagePayload({ from, text: "STOP" }));
    const before = fakeMeta.calls.length;
    expect(await retry(automation, id)).toEqual({ outcome: "refused", message: "This person asked not to get automated messages." });
    expect(fakeMeta.calls).toHaveLength(before);
  });

  it("says when Instagram has slowed the account down, and works afterwards", async () => {
    const { automation, id } = await refusedLink();
    for (let strike = 0; strike < 5; strike += 1) await recordAccountThrottle({ channel: "instagram", accountId: IG_ACCOUNT });
    // Instagram is not even asked while the account rests.
    const asked = count(isLink);
    const held = await retry(automation, id);
    expect(held).toMatchObject({ outcome: "failed" });
    expect(held.message).toMatch(/^It didn't go out: .+ Try again in about \d+ minutes?\.$/);
    expect(count(isLink)).toBe(asked);
    expect(await only(automation)).toMatchObject({ state: "FAILED", finalDeliveryError: expect.stringContaining("Try again in about") });

    expect(await at(Date.now() + 2 * HOUR, () => retry(automation, id))).toMatchObject({ outcome: "sent" });
    expect(count(isLink)).toBe(asked + 1);
  });

  it("sends once when it is clicked twice", async () => {
    const { automation, id } = await refusedLink();
    const answers = await Promise.all([retry(automation, id), retry(automation, id), retry(automation, id)]);
    expect(answers.map(({ outcome }) => outcome).sort()).toEqual(["refused", "refused", "sent"]);
    expect(count(isLink)).toBe(2);
    expect(await only(automation)).toMatchObject({ state: "LINK_SENT" });
  });
});
