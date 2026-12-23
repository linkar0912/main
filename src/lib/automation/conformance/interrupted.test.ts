import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { fakeMeta, queueStore } from "./fakes";
import {
  addAutomation,
  commentPayload,
  deliverInstagram,
  drain,
  facebookCommentPayload,
  IG_ACCOUNT,
  messagePayload,
  PAGE_ID,
  person,
  postbackPayload,
  postFacebookWebhook,
  postInstagramWebhook,
  queuedJobs,
  resetWorld,
  runSweep,
  seedFacebookPage,
  seedWorkspace,
  WORKSPACE_ID,
} from "./harness";
import type { AutomationRecord, AutomationRepository } from "../../repository";
import type { FlowDefinitionV1, FlowDefinitionV2 } from "../types";

/**
 * The worker stops in the middle of an answer: a crash, a restart, a server
 * that goes down. The queue gives the job to the next worker, which finishes
 * what certainly never reached the person, and never sends the rest again.
 */
let repository: AutomationRepository;
/** 15:30 in India, so that no test runs over midnight. */
const START = Date.parse("2026-12-22T10:00:00.000Z");
const MINUTE = 60_000;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  repository = await resetWorld();
  await seedWorkspace(repository);
});
afterEach(() => { vi.useRealTimers(); });

const POST = {
  id: "media_sale", mediaType: "VIDEO" as const, mediaProductType: "REELS" as const,
  permalink: "https://www.instagram.com/reel/sale/", timestamp: "2026-10-01T09:00:00.000Z",
};
const onMessage = (keyword: string, texts: string[], extra: Partial<FlowDefinitionV1> = {}): FlowDefinitionV1 => ({
  version: 1, trigger: { type: "message", match: "keyword", keywords: [keyword] }, conditions: [],
  actions: texts.map((text) => ({ type: "send_text", text })), ...extra,
});
const anyMessage: FlowDefinitionV1 = { ...onMessage("", ["We'll get back to you"]), trigger: { type: "message", match: "any", keywords: [] } };
const onComment = (text: string): FlowDefinitionV1 => ({
  version: 1, trigger: { type: "comment", match: "keyword", keywords: ["link"], mediaIds: [] }, conditions: [], actions: [{ type: "private_reply", text }],
});
const campaign = (extra: Partial<FlowDefinitionV2> = {}): FlowDefinitionV2 => ({
  version: 2,
  trigger: { type: "comment", source: "specific_media", mediaIds: [POST.id], mediaSnapshots: [POST], match: "keyword", keywords: ["link"] },
  publicReplies: ["Check your messages"],
  openingMessage: { text: "Want the link?", optInButtonLabel: "Send it" },
  followGate: { required: false, notFollowingMessage: "Follow us first", recheckButtonLabel: "I follow you" },
  delivery: { text: "Here it is!", url: "https://shop.example.com/sale", buttonLabel: "Open" },
  ...extra,
});

const texts = () => fakeMeta.sends().map((call) => call.text);
const runs = async (automation: AutomationRecord) =>
  (await repository.listAutomationExecutions(WORKSPACE_ID, automation.id, 20)).map(({ status, reason }) => ({ status, reason }));
const lastJob = (name = "instagram-event") => queuedJobs(name).at(-1)!;
const later = (ms: number) => { vi.setSystemTime(Date.now() + ms); };

/** The worker is gone when it makes this call to the database: it gets no answer, and nothing it would have done next happens. */
async function stopAt(method: keyof AutomationRepository, applies: (...args: never[]) => boolean = () => true) {
  const store = repository as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = store[method];
  let stopped = false;
  store[method] = (...args) => {
    if (stopped || !applies(...args as never[])) return original.apply(store, args);
    stopped = true;
    return new Promise(() => undefined);
  };
  return () => stopped;
}
/** The worker is gone while it waits for Meta's answer. */
function stopAtMeta(text: string) {
  let stopped = false;
  vi.stubGlobal("fetch", async (url: URL | string, init: RequestInit) => {
    if (stopped || !String(init?.body ?? "").includes(text)) return fakeMeta.fetch(url, init);
    stopped = true;
    // Meta takes the message all the same.
    await fakeMeta.fetch(url, init);
    return new Promise(() => undefined);
  });
  return () => stopped;
}
/** Meta sends an event, and the worker that takes it stops at the place chosen before. */
async function interrupted(send: () => Promise<Response>, stopped: () => boolean, name?: string) {
  await send();
  const job = lastJob(name);
  void queueStore.processors.get(job.queueName)!(job, "conformance-token");
  await vi.waitFor(() => expect(stopped()).toBe(true));
  // The queue notices after about half a minute, and the next worker takes the job.
  later(35_000);
  return drain({ maxRuns: 1 });
}
const message = (from: string, text: string) => () => postInstagramWebhook(messagePayload({ from, text }));
const comment = (from: string, commentId = "comment_1") => () => postInstagramWebhook(commentPayload({ from, text: "link please", mediaId: POST.id, commentId }));

describe("an answer to a message", () => {
  it("goes out when the worker stopped before sending it", async () => {
    const price = await addAutomation(repository, "Price", onMessage("price", ["Prices start at 499"]));
    const report = await interrupted(message(person(), "price"), await stopAt("prepareOutboundDelivery"));
    // It may still be at it, so the next worker waits until its claim is over.
    expect(report.deferred).toHaveLength(1);
    expect(lastJob()).toMatchObject({ state: "delayed", attemptsMade: 0 });
    expect(texts()).toEqual([]);

    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Prices start at 499"]);
    expect(await runs(price)).toEqual([{ status: "SENT", reason: undefined }]);
    expect(lastJob()).toMatchObject({ state: "completed", attemptsMade: 0 });
  });

  it("is not sent again when Meta may have it, and the owner sees that", async () => {
    const price = await addAutomation(repository, "Price", onMessage("price", ["Prices start at 499", "Which size?"]));
    await interrupted(message(person(), "price"), stopAtMeta("Prices start at 499"));
    await runSweep("Delivery reconciliation");
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Prices start at 499"]);
    expect(await runs(price)).toEqual([{ status: "FAILED", reason: expect.any(String) }]);
    expect(await repository.listOutboundDeliveryProblems(WORKSPACE_ID, 10, price.id)).toEqual([expect.objectContaining({ state: "UNKNOWN" })]);
  });

  it("goes on with the second message when the first one arrived", async () => {
    const price = await addAutomation(repository, "Price", onMessage("price", ["Prices start at 499", "Which size?"]));
    await interrupted(message(person(), "price"), await stopAt("prepareOutboundDelivery", ({ deliveryKey }: { deliveryKey: string }) => deliveryKey.endsWith(":action:1")));
    expect(texts()).toEqual(["Prices start at 499"]);
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Prices start at 499", "Which size?"]);
    expect(await runs(price)).toEqual([{ status: "SENT", reason: undefined }]);
  });

  it("is written down when only that was missing", async () => {
    const price = await addAutomation(repository, "Price", onMessage("price", ["Prices start at 499"]));
    await interrupted(message(person(), "price"), await stopAt("completeExecution"));
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Prices start at 499"]);
    expect(await runs(price)).toEqual([{ status: "SENT", reason: undefined }]);
  });

  it("keeps its turn, and the next automation gets it only when Meta refuses the first", async () => {
    await addAutomation(repository, "Price", onMessage("price", ["Prices start at 499"]), { priority: 9 });
    const second = await addAutomation(repository, "Shop", onMessage("price", ["See the shop"]), { priority: 5 });
    await interrupted(message(person(), "price"), await stopAt("prepareOutboundDelivery"));
    expect(texts()).toEqual([]);
    expect(await runs(second)).toEqual([]);

    fakeMeta.fail((call) => call.text === "Prices start at 499", { status: 400, error: { message: "Not possible", code: 100 } });
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Prices start at 499", "See the shop"]);
    expect(await runs(second)).toEqual([{ status: "SENT", reason: undefined }]);
  });

  it("does not hold up the answer when only the welcome was interrupted", async () => {
    const hello = await addAutomation(repository, "Welcome", { ...onMessage("", ["Hi there!"]), trigger: { type: "first_contact" } }, { priority: 9 });
    await addAutomation(repository, "Price", onMessage("price", ["Prices start at 499"]));
    await interrupted(message(person(), "price"), await stopAt("prepareOutboundDelivery"));
    expect(texts()).toEqual(["Prices start at 499"]);
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Prices start at 499", "Hi there!"]);
    expect(await runs(hello)).toEqual([{ status: "SENT", reason: undefined }]);
  });

  it("stays unsent when a teammate has taken over in the meantime", async () => {
    await addAutomation(repository, "Price", onMessage("price", ["Prices start at 499"]));
    const sender = person();
    await interrupted(message(sender, "price"), await stopAt("prepareOutboundDelivery"));
    await repository.pauseContactAutomations(WORKSPACE_ID, IG_ACCOUNT, sender, new Date(Date.now() + 60 * MINUTE).toISOString(), "manual_reply");
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual([]);
  });
});

describe("the answers of a lead form", () => {
  const guide = onMessage("guide", ["Happy to share it"], {
    emailCapture: { promptText: "Your email?", confirmationText: "Saved, thank you!", fields: [{ id: "city", question: "Which city?" }] },
  });

  it("are taken when the worker stopped on the address", async () => {
    await addAutomation(repository, "Guide", guide);
    await addAutomation(repository, "Any", anyMessage);
    const sender = person();
    await deliverInstagram(messagePayload({ from: sender, text: "guide" }));
    fakeMeta.calls.length = 0;

    later(MINUTE);
    await interrupted(message(sender, "asha@example.com"), await stopAt("captureContactEmail"));
    // Nobody else takes the address for an ordinary message meanwhile.
    expect(texts()).toEqual([]);
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Which city?"]);
    expect(await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, sender)).toMatchObject({ email: "asha@example.com", state: "AWAITING_FIELD" });
  });

  it("are taken when the worker stopped on a later question", async () => {
    await addAutomation(repository, "Guide", guide);
    const sender = person();
    await deliverInstagram(messagePayload({ from: sender, text: "guide" }));
    later(MINUTE);
    await deliverInstagram(messagePayload({ from: sender, text: "asha@example.com" }));
    fakeMeta.calls.length = 0;

    later(MINUTE);
    await interrupted(message(sender, "Pune"), await stopAt("prepareOutboundDelivery"));
    expect(texts()).toEqual([]);
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Saved, thank you!"]);
    expect(await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, sender)).toMatchObject({ fields: { city: "Pune" }, state: "CAPTURED" });
  });
});

describe("a campaign", () => {
  const participant = async (automation: AutomationRecord) => (await repository.listParticipants(WORKSPACE_ID, automation.id, 5))[0];
  const isOpening = ({ deliveryKey }: { deliveryKey: string }) => deliveryKey.endsWith("opening_reply");
  const tap = (from: string) => () => {
    const button = fakeMeta.sends().find((call) => call.text === "Want the link?")!.buttons![0];
    return postInstagramWebhook(postbackPayload({ from, payload: String(button.payload) }));
  };

  it("sends its first message when the worker stopped before that", async () => {
    const launch = await addAutomation(repository, "Launch", campaign());
    await interrupted(comment(person()), await stopAt("prepareOutboundDelivery", isOpening));
    later(2 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Check your messages", "Want the link?"]);
    expect(await participant(launch)).toMatchObject({ state: "OPENING_SENT", openingStatus: "SENT", publicReplyStatus: "SENT" });
  });

  it("knows who got the first message when only writing it down was cut short", async () => {
    const launch = await addAutomation(repository, "Launch", campaign({ publicReplies: [] }));
    const fan = person();
    await interrupted(comment(fan), await stopAt("completeOwnedExecution"));
    later(2 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Want the link?"]);
    expect(await participant(launch)).toMatchObject({ state: "OPENING_SENT", openingStatus: "SENT", igScopedUserId: fan });

    await tap(fan)();
    await drain();
    expect(texts()).toEqual(["Want the link?", "Here it is!"]);
  });

  it("does not send the first message again when Meta may have it", async () => {
    const launch = await addAutomation(repository, "Launch", campaign({ publicReplies: [] }));
    await interrupted(comment(person()), stopAtMeta("Want the link?"));
    later(2 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Want the link?"]);
    expect(await participant(launch)).toMatchObject({ state: "FAILED", openingStatus: "FAILED", openingError: expect.stringContaining("outcome is ambiguous") });
  });

  it("answers a tap the worker had just taken", async () => {
    const launch = await addAutomation(repository, "Launch", campaign({ publicReplies: [] }));
    const fan = person();
    await comment(fan)();
    await drain();
    later(MINUTE);
    const goesOn = await stopAt("transitionParticipant", (...[, , patch]: [string, string[], { state?: string }]) => patch.state === "FOLLOW_VERIFIED");
    await interrupted(tap(fan), goesOn);
    expect(texts()).toEqual(["Want the link?"]);
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Want the link?", "Here it is!"]);
    expect(await participant(launch)).toMatchObject({ state: "LINK_SENT" });
  });

  it("sends the link when the worker stopped just before it", async () => {
    const launch = await addAutomation(repository, "Launch", campaign({ publicReplies: [], followGate: { required: true, notFollowingMessage: "Follow us first", recheckButtonLabel: "I follow you" } }));
    const fan = person();
    fakeMeta.follows.set(fan, true);
    await comment(fan)();
    await drain();
    later(MINUTE);
    await interrupted(tap(fan), await stopAt("prepareOutboundDelivery"));
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Want the link?", "Here it is!"]);
    expect(await participant(launch)).toMatchObject({ state: "LINK_SENT", finalDeliveryStatus: "SENT" });
  });

  it("asks to follow only once when the worker stopped after asking", async () => {
    const launch = await addAutomation(repository, "Launch", campaign({ publicReplies: [], followGate: { required: true, notFollowingMessage: "Follow us first", recheckButtonLabel: "I follow you" } }));
    const fan = person();
    await comment(fan)();
    await drain();
    later(MINUTE);
    await interrupted(tap(fan), await stopAt("completeOwnedExecution"));
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Want the link?", "Follow us first"]);
    expect(await participant(launch)).toMatchObject({ state: "FOLLOW_REQUIRED" });
  });
});

describe("a private reply to a comment", () => {
  it("goes out once, and nobody else takes the comment", async () => {
    await addAutomation(repository, "Link", onComment("Here is the link"), { priority: 9 });
    await addAutomation(repository, "Other", onComment("Something else"));
    await interrupted(comment(person()), await stopAt("prepareOutboundDelivery"));
    expect(texts()).toEqual([]);
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["Here is the link"]);
  });
});

describe("a reply under a Facebook comment", () => {
  it("is posted when the worker stopped before that", async () => {
    await seedFacebookPage(repository);
    const link = await addAutomation(repository, "Link", onComment("It is in our bio"), { provider: "FACEBOOK", instagramAccountId: undefined, facebookPageId: PAGE_ID });
    const report = await interrupted(() => postFacebookWebhook(facebookCommentPayload({ from: person(), text: "link please" })), await stopAt("prepareOutboundDelivery"), "facebook-event");
    expect(report.deferred).toHaveLength(1);
    expect(texts()).toEqual([]);
    later(7 * MINUTE);
    await drain();
    expect(texts()).toEqual(["It is in our bio"]);
    expect(await runs(link)).toEqual([{ status: "SENT", reason: expect.any(String) }]);
  });
});
