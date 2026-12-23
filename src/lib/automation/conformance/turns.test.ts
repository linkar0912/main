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

import { fakeMeta, queueStore } from "./fakes";
import {
  addAutomation,
  commentPayload,
  deliverFacebook,
  deliverInstagram,
  drain,
  facebookCommentPayload,
  IG_ACCOUNT,
  messagePayload,
  PAGE_ID,
  person,
  postInstagramWebhook,
  queuedJobs,
  resetWorld,
  seedFacebookPage,
  seedWorkspace,
  WORKSPACE_ID,
} from "./harness";
import type { AutomationRecord, AutomationRepository } from "../../repository";
import type { FlowDefinitionV1, FlowDefinitionV2 } from "../types";

/**
 * One comment or message, several automations that could answer it: who gets
 * the turn, and who gets it next when the first one has nothing to say.
 */
let repository: AutomationRepository;

beforeEach(async () => {
  repository = await resetWorld();
  await seedWorkspace(repository);
});

const DAY = 24 * 60 * 60_000;
const ENDED = { startsAt: new Date(Date.now() - 10 * DAY).toISOString(), endsAt: new Date(Date.now() - DAY).toISOString() };
const NOT_STARTED = { startsAt: new Date(Date.now() + DAY).toISOString() };
const POST = {
  id: "media_sale",
  mediaType: "VIDEO" as const,
  mediaProductType: "REELS" as const,
  permalink: "https://www.instagram.com/reel/sale/",
  timestamp: "2026-10-01T09:00:00.000Z",
};
const graphPost = (id: string, publishedAt: number) => ({
  id, media_type: "VIDEO", media_product_type: "REELS", permalink: `https://www.instagram.com/reel/${id}/`, timestamp: new Date(publishedAt).toISOString(),
});

function campaign(opening: string, overrides: Partial<FlowDefinitionV2> = {}): FlowDefinitionV2 {
  return {
    version: 2,
    trigger: { type: "comment", source: "specific_media", mediaIds: [POST.id], mediaSnapshots: [POST], match: "keyword", keywords: ["link"] },
    publicReplies: [],
    openingMessage: { text: opening, optInButtonLabel: "Send it" },
    followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
    delivery: { text: "Here it is!", url: "https://shop.example.com/sale", buttonLabel: "Open" },
    ...overrides,
  };
}
const anyPost = (match: "keyword" | "any" = "keyword"): FlowDefinitionV2["trigger"] =>
  ({ type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match, keywords: match === "keyword" ? ["link"] : [] });
const nextPost = (match: "keyword" | "any" = "keyword"): FlowDefinitionV2["trigger"] => ({ ...anyPost(match), source: "next_media" });

function onComment(text: string, extra: Partial<FlowDefinitionV1> = {}): FlowDefinitionV1 {
  return {
    version: 1,
    trigger: { type: "comment", match: "keyword", keywords: ["link"], mediaIds: [] },
    conditions: [],
    actions: [{ type: "private_reply", text }],
    ...extra,
  };
}
function onMessage(keyword: string, text: string, extra: Partial<FlowDefinitionV1> = {}): FlowDefinitionV1 {
  return {
    version: 1,
    trigger: { type: "message", match: "keyword", keywords: [keyword] },
    conditions: [],
    actions: [{ type: "send_text", text }],
    ...extra,
  };
}
const welcome = (text: string, extra: Partial<FlowDefinitionV1> = {}): FlowDefinitionV1 =>
  ({ version: 1, trigger: { type: "first_contact" }, conditions: [], actions: [{ type: "send_text", text }], ...extra });
const form = (promptText: string): Partial<FlowDefinitionV1> => ({ emailCapture: { promptText, confirmationText: "Saved!" } });

const linkComment = (extra: Partial<Parameters<typeof commentPayload>[0]> = {}) =>
  commentPayload({ from: person(), text: "link please", mediaId: POST.id, ...extra });
const texts = () => fakeMeta.sends().map((call) => call.text);
const postReads = () => fakeMeta.calls.filter((call) => call.kind === "media");
const history = async (automation: AutomationRecord) =>
  (await repository.listAutomationExecutions(WORKSPACE_ID, automation.id, 50)).map(({ status, reason }) => ({ status, reason }));

describe("an automation outside its dates", () => {
  it.each([["ended", ENDED], ["not started yet", NOT_STARTED]])("leaves the comment to the running campaign when it has %s", async (_label, schedule) => {
    const christmas = await addAutomation(repository, "Christmas sale", campaign("Christmas!", { schedule }), { priority: 5 });
    await addAutomation(repository, "New Year sale", campaign("New Year!"));
    await deliverInstagram(linkComment());
    expect(texts()).toEqual(["New Year!"]);
    expect(await history(christmas)).toEqual([{ status: "SKIPPED", reason: "outside scheduled window" }]);
  });

  it("leaves the comment to an ordinary automation", async () => {
    await addAutomation(repository, "Christmas sale", campaign("Christmas!", { schedule: ENDED }));
    await addAutomation(repository, "Price list", onComment("Rs 499"));
    await deliverInstagram(linkComment());
    expect(texts()).toEqual(["Rs 499"]);
  });

  it("does not look up posts, or hold anything back, while a \"next post\" campaign has not started", async () => {
    await addAutomation(repository, "Next drop", campaign("Drop!", { trigger: nextPost(), schedule: ENDED }));
    await addAutomation(repository, "Price list", onComment("Rs 499"));
    await deliverInstagram(linkComment());
    expect(texts()).toEqual(["Rs 499"]);
    expect(postReads()).toHaveLength(0);
  });

  it("gives the next automation its turn on a Facebook Page too", async () => {
    await seedFacebookPage(repository);
    const page = { provider: "FACEBOOK" as const, instagramAccountId: undefined, facebookPageId: PAGE_ID };
    const ended = await addAutomation(repository, "Christmas", onComment("Christmas!", { schedule: ENDED }), { ...page, priority: 5 });
    await addAutomation(repository, "New Year", onComment("New Year!"), page);
    await deliverFacebook(facebookCommentPayload({ from: person(), text: "link" }));
    expect(texts()).toEqual(["New Year!"]);
    expect(await history(ended)).toEqual([{ status: "SKIPPED", reason: "outside scheduled window" }]);
  });

  it("does not write a row for every other message an ended automation sees", async () => {
    const ended = await addAutomation(repository, "Old menu", onMessage("menu", "Old menu", { schedule: ENDED }));
    await deliverInstagram(messagePayload({ from: person(), text: "hello" }));
    expect(await history(ended)).toEqual([]);
    await deliverInstagram(messagePayload({ from: person(), text: "menu" }));
    expect(await history(ended)).toEqual([{ status: "SKIPPED", reason: "outside scheduled window" }]);
  });
});

describe("a post look-up Meta refuses", () => {
  it.each([["the next post", nextPost()], ["any post", anyPost()]])("lets the next automation answer when the campaign is about %s", async (_label, trigger) => {
    const refused = await addAutomation(repository, "Drop", campaign("Drop!", { trigger }), { priority: 5 });
    await addAutomation(repository, "Price list", onComment("Rs 499"));
    // Meta knows nothing about this post: every read answers 400.
    await deliverInstagram(linkComment({ mediaId: "media_unknown" }));
    expect(texts()).toEqual(["Rs 499"]);
    expect(await history(refused)).toEqual([{ status: "FAILED", reason: "Meta media lookup failed" }]);
  });

  it("does not hold back comments that are not for a waiting campaign at all", async () => {
    await addAutomation(repository, "Drop", campaign("Drop!", { trigger: nextPost() }));
    await addAutomation(repository, "Price list", onComment("Rs 499", { trigger: { type: "comment", match: "keyword", keywords: ["price"], mediaIds: [] } }));
    fakeMeta.fail((call) => call.kind === "media", { status: 0, network: true, times: 10 });
    const report = await deliverInstagram(linkComment({ text: "price?" }));
    expect(texts()).toEqual(["Rs 499"]);
    expect(report.failed).toEqual([]);
  });

  it("reads a post once, however many comments it gets", async () => {
    fakeMeta.media.set(POST.id, graphPost(POST.id, Date.now() - 30 * DAY));
    await addAutomation(repository, "Drop", campaign("Drop!", { trigger: nextPost() }));
    for (let index = 0; index < 20; index += 1) await deliverInstagram(linkComment());
    expect(postReads()).toHaveLength(1);
  });

  it("asks again after a refusal instead of remembering it", async () => {
    await addAutomation(repository, "Any post", campaign("Hi!", { trigger: anyPost() }));
    await deliverInstagram(linkComment());
    expect(texts()).toEqual([]);
    fakeMeta.media.set(POST.id, graphPost(POST.id, Date.now() - 30 * DAY));
    await deliverInstagram(linkComment());
    expect(texts()).toEqual(["Hi!"]);
  });

  it("still binds to the next post on a comment that is not the keyword", async () => {
    fakeMeta.media.set("media_first", graphPost("media_first", Date.now() - 1_000));
    fakeMeta.media.set("media_second", graphPost("media_second", Date.now()));
    const drop = await addAutomation(repository, "Drop", campaign("Drop!", { trigger: nextPost() }));
    await deliverInstagram(commentPayload({ from: person(), text: "so pretty", mediaId: "media_first" }));
    expect((await repository.getAutomation(WORKSPACE_ID, drop.id))?.boundMediaId).toBe("media_first");
    await deliverInstagram(commentPayload({ from: person(), text: "link", mediaId: "media_second" }));
    expect(texts()).toEqual([]);
    await deliverInstagram(commentPayload({ from: person(), text: "link", mediaId: "media_first" }));
    expect(texts()).toEqual(["Drop!"]);
  });
});

describe("the higher number replies", () => {
  it("lets an ordinary comment automation win from a campaign", async () => {
    const sale = await addAutomation(repository, "Sale", campaign("Sale!"), { priority: 0 });
    await addAutomation(repository, "Price list", onComment("Rs 499"), { priority: 100 });
    await deliverInstagram(linkComment());
    expect(texts()).toEqual(["Rs 499"]);
    expect(await history(sale)).toEqual([{ status: "SKIPPED", reason: expect.stringContaining("another automation already replied") }]);
    expect(await repository.listParticipants(WORKSPACE_ID, sale.id, 10)).toEqual([]);
  });

  it("keeps today's order when the numbers are equal: the campaign first", async () => {
    await addAutomation(repository, "A price list", onComment("Rs 499"));
    await addAutomation(repository, "Sale", campaign("Sale!"));
    await deliverInstagram(linkComment());
    expect(texts()).toEqual(["Sale!"]);
  });

  it("sends one answer to a message two keyword automations match", async () => {
    await addAutomation(repository, "Old price list", onMessage("price", "Rs 399"));
    await addAutomation(repository, "New price list", onMessage("price", "Rs 499"), { priority: 10 });
    await deliverInstagram(messagePayload({ from: person(), text: "price" }));
    expect(texts()).toEqual(["Rs 499"]);
  });

  it("starts one lead form, not two", async () => {
    await addAutomation(repository, "Guide", onMessage("guide", "The guide is coming", form("Email for the guide?")), { priority: 2 });
    await addAutomation(repository, "Course", onMessage("guide", "The course is coming", form("Email for the course?")), { priority: 1 });
    await deliverInstagram(messagePayload({ from: person(), text: "guide" }));
    expect(texts()).toEqual(["The guide is coming", "Email for the guide?"]);
  });
});

describe("with the same number, the one that waits for certain words goes first", () => {
  const every = (trigger: "message" | "story_reply", text: string): FlowDefinitionV1 =>
    ({ version: 1, trigger: { type: trigger, match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text }] });
  const fromAd = (text: string) => {
    const payload = messagePayload({ from: person(), text });
    Object.assign((payload.entry[0].messaging[0] as unknown as { message: object }).message, { referral: { ad_id: "1202", source: "ADS", type: "OPEN_THREAD" } });
    return payload;
  };

  it("answers a Story reply by its word before thanking for any reply", async () => {
    await addAutomation(repository, "All story replies", every("story_reply", "Thanks for the reply!"));
    await addAutomation(repository, "Story reply link", { ...every("story_reply", "Here's the link"), trigger: { type: "story_reply", match: "keyword", keywords: ["link"] } });
    await deliverInstagram(messagePayload({ from: person(), text: "link please", storyId: "story_1" }));
    await deliverInstagram(messagePayload({ from: person(), text: "so nice", storyId: "story_1" }));
    expect(texts()).toEqual(["Here's the link", "Thanks for the reply!"]);
  });

  it("answers the question of somebody from an ad before greeting them", async () => {
    await addAutomation(repository, "Ad referral welcome", { version: 1, trigger: { type: "referral" }, conditions: [], actions: [{ type: "send_text", text: "Thanks for tapping through!" }] });
    await addAutomation(repository, "Anything else", every("message", "We'll get back to you"));
    await addAutomation(repository, "Guide", onMessage("guide", "Happy to share it", form("What's your email?")));
    await addAutomation(repository, "Price list", onMessage("price", "Rs 499"));
    for (const text of ["price", "guide", "hello"]) await deliverInstagram(fromAd(text));
    expect(texts()).toEqual(["Rs 499", "Happy to share it", "What's your email?", "Thanks for tapping through!"]);
  });

  it("does the same for comments, on Instagram and on a Facebook Page", async () => {
    await seedFacebookPage(repository);
    const page = { provider: "FACEBOOK" as const, instagramAccountId: undefined, facebookPageId: PAGE_ID };
    const thanks = onComment("Thank you!", { trigger: { type: "comment", match: "any", keywords: [], mediaIds: [] } });
    for (const target of [{}, page]) {
      await addAutomation(repository, "All comments", thanks, target);
      await addAutomation(repository, "Price list", onComment("Rs 499"), target);
    }
    await deliverInstagram(linkComment());
    await deliverFacebook(facebookCommentPayload({ from: person(), text: "link" }));
    await deliverFacebook(facebookCommentPayload({ from: person(), text: "lovely" }));
    expect(texts()).toEqual(["Rs 499", "Rs 499", "Thank you!"]);
  });

  it("still goes by the number first", async () => {
    await addAutomation(repository, "All story replies", every("story_reply", "Thanks for the reply!"), { priority: 1 });
    await addAutomation(repository, "Story reply link", { ...every("story_reply", "Here's the link"), trigger: { type: "story_reply", match: "keyword", keywords: ["link"] } });
    await deliverInstagram(messagePayload({ from: person(), text: "link please", storyId: "story_1" }));
    expect(texts()).toEqual(["Thanks for the reply!"]);
  });
});

describe("a message whose first choice stays silent", () => {
  it("goes to the next automation when the first is at its daily limit", async () => {
    await addAutomation(repository, "New price list", onMessage("price", "Rs 499", { dailySendLimit: 1 }), { priority: 10 });
    await addAutomation(repository, "Old price list", onMessage("price", "Rs 399"));
    await deliverInstagram(messagePayload({ from: person(), text: "price" }));
    await deliverInstagram(messagePayload({ from: person(), text: "price" }));
    expect(texts()).toEqual(["Rs 499", "Rs 399"]);
  });

  it("goes to the next automation when Meta refuses the first one's message", async () => {
    await addAutomation(repository, "Photo price list", onMessage("price", "x", { actions: [{ type: "send_image", imageUrl: "https://cdn.example.com/gone.jpg" }] }), { priority: 10 });
    await addAutomation(repository, "Price list", onMessage("price", "Rs 499"));
    fakeMeta.fail((call) => call.attachmentType === "image", { status: 400, error: { message: "Image not found", code: 100 } });
    await deliverInstagram(messagePayload({ from: person(), text: "price" }));
    expect(texts()).toEqual([undefined, "Rs 499"]);
  });

  it("stays with the first when nobody knows whether its message arrived", async () => {
    await addAutomation(repository, "New price list", onMessage("price", "Rs 499"), { priority: 10 });
    await addAutomation(repository, "Old price list", onMessage("price", "Rs 399"));
    await addAutomation(repository, "Anything else", { ...onMessage("x", "A person will reply"), trigger: { type: "message", match: "any", keywords: [] } });
    fakeMeta.fail((call) => call.kind === "direct_message", { status: 0, network: true });
    const payload = messagePayload({ from: person(), text: "price" });
    await deliverInstagram(payload);
    for (const job of queuedJobs()) await job.remove();
    await deliverInstagram(payload);
    expect(texts()).toEqual(["Rs 499"]);
  });

  it("keeps the turn while a temporary failure is retried", async () => {
    await addAutomation(repository, "New price list", onMessage("price", "Rs 499"), { priority: 10 });
    await addAutomation(repository, "Old price list", onMessage("price", "Rs 399"));
    fakeMeta.fail((call) => call.kind === "direct_message", { status: 500, error: { message: "Try again", code: 2, is_transient: true } });
    await deliverInstagram(messagePayload({ from: person(), text: "price" }));
    expect(texts()).toEqual(["Rs 499", "Rs 499"]);
  });
});

describe("a comment that was already answered", () => {
  it("is not taken over by a campaign when the same comment comes in again", async () => {
    const drop = await addAutomation(repository, "Any post", campaign("Drop!", { trigger: anyPost(), publicReplies: ["Check your DM"] }), { priority: 5 });
    await addAutomation(repository, "Price list", onComment("Rs 499"));
    const comment = linkComment();
    // The first time Meta refuses the post, so the price list answers.
    await deliverInstagram(comment);
    expect(texts()).toEqual(["Rs 499"]);
    fakeMeta.media.set(POST.id, graphPost(POST.id, Date.now() - 30 * DAY));
    for (const job of queuedJobs()) await job.remove();
    await deliverInstagram(comment);
    await drain();
    expect(texts()).toEqual(["Rs 499"]);
    expect(await repository.listParticipants(WORKSPACE_ID, drop.id, 10)).toEqual([]);
  });
});

describe("a welcome message", () => {
  it("still goes out next to the answer to a first question", async () => {
    await addAutomation(repository, "Price list", onMessage("price", "Rs 499"));
    await addAutomation(repository, "Welcome", welcome("Welcome!"));
    await deliverInstagram(messagePayload({ from: person(), text: "price?" }));
    expect(texts().sort()).toEqual(["Rs 499", "Welcome!"]);
  });

  it("is sent once, by the one with the higher number, when two would greet", async () => {
    await addAutomation(repository, "Old welcome", welcome("Hello"));
    await addAutomation(repository, "New welcome", welcome("Welcome!"), { priority: 1 });
    await deliverInstagram(messagePayload({ from: person(), text: "hi" }));
    expect(texts()).toEqual(["Welcome!"]);
  });

  it("is sent once when somebody's first two messages come in the wrong order", async () => {
    await addAutomation(repository, "Welcome", welcome("Welcome!", { followUps: [{ delayMinutes: 60, text: "Any questions?" }] }));
    await addAutomation(repository, "Price list", onMessage("price", "Rs 499"));
    const sender = person();
    const now = Date.now();
    await deliverInstagram(messagePayload({ from: sender, text: "are you there?", at: now }));
    await deliverInstagram(messagePayload({ from: sender, text: "price", at: now - 5_000 }));
    expect(texts()).toEqual(["Welcome!", "Rs 499"]);
    expect(queuedJobs("flow-followup")).toHaveLength(1);
    // Everyone else is still greeted.
    await deliverInstagram(messagePayload({ from: person(), text: "hello" }));
    expect(texts()).toEqual(["Welcome!", "Rs 499", "Welcome!"]);
  });

  it("is sent once when somebody's first two messages are handled at the same moment", async () => {
    await addAutomation(repository, "Welcome", welcome("Welcome!"));
    const sender = person();
    const now = Date.now();
    await postInstagramWebhook(messagePayload({ from: sender, text: "are you there?", at: now }));
    await postInstagramWebhook(messagePayload({ from: sender, text: "hello", at: now - 5_000 }));
    const jobs = queuedJobs();
    expect(jobs).toHaveLength(2);
    await Promise.all(jobs.map((job) => queueStore.processors.get(job.queueName)!(job, "conformance-token")));
    expect(texts()).toEqual(["Welcome!"]);
  });

  it("does not take the place of the answer to the older message", async () => {
    await addAutomation(repository, "Welcome", welcome("Welcome!"));
    await addAutomation(repository, "Anything else", { ...onMessage("", "We'll get back to you."), trigger: { type: "message", match: "any", keywords: [] } });
    const sender = person();
    const now = Date.now();
    await deliverInstagram(messagePayload({ from: sender, text: "are you there?", at: now }));
    await deliverInstagram(messagePayload({ from: sender, text: "hello", at: now - 5_000 }));
    expect(texts()).toEqual(["Welcome!", "We'll get back to you."]);
  });

  it("goes out again to somebody whose contact was deleted since", async () => {
    await addAutomation(repository, "Welcome", welcome("Welcome!"));
    const sender = person();
    await deliverInstagram(messagePayload({ from: sender, text: "hello" }));
    await repository.deleteContactsByWorkspaceIds([WORKSPACE_ID]);
    await deliverInstagram(messagePayload({ from: sender, text: "hello again" }));
    expect(texts()).toEqual(["Welcome!", "Welcome!"]);
  });

  it("asks for the email once when the first two messages come in the wrong order", async () => {
    await addAutomation(repository, "Welcome", welcome("Welcome!", form("Leave your email?")));
    const sender = person();
    const now = Date.now();
    await deliverInstagram(messagePayload({ from: sender, text: "are you there?", at: now }));
    await deliverInstagram(messagePayload({ from: sender, text: "hello", at: now - 5_000 }));
    // The older message was written before the question: it is no wrong answer to it.
    expect(texts()).toEqual(["Welcome!", "Leave your email?"]);
    await deliverInstagram(messagePayload({ from: sender, text: "asha@example.com", at: now + 5_000 }));
    expect(await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, sender)).toMatchObject({ email: "asha@example.com", attempts: 0 });
  });

  it("is finished, not started again, when it is tried a second time", async () => {
    await addAutomation(repository, "Welcome", welcome("Welcome!", {
      actions: [{ type: "send_text", text: "Welcome!" }, { type: "send_text", text: "Here is what we do." }],
    }));
    fakeMeta.fail((call) => call.text === "Here is what we do.", { status: 500, error: { message: "Try again", code: 2 } });
    await deliverInstagram(messagePayload({ from: person(), text: "hello" }));
    expect(texts().filter((text) => text === "Welcome!")).toHaveLength(1);
    expect(texts().at(-1)).toBe("Here is what we do.");
    expect(fakeMeta.sends()).toHaveLength(3);
  });

  it("is not repeated for somebody greeted just before an update of Linkar", async () => {
    const automation = await addAutomation(repository, "Welcome", welcome("Welcome!"));
    const sender = person();
    const at = Date.now();
    // How the version before filed it: under the message.
    await repository.touchContact(WORKSPACE_ID, IG_ACCOUNT, sender, new Date(at).toISOString());
    const key = `automation:${automation.id}:event:mid_first:action:0`;
    await repository.ensureOutboundDelivery({
      deliveryKey: key, workspaceId: WORKSPACE_ID, automationId: automation.id, instagramAccountId: IG_ACCOUNT,
      recipientId: sender, kind: "CLASSIC_ACTION", payload: { type: "send_text", text: "Welcome!" },
    });
    await repository.claimOutboundDelivery(key, "worker", new Date(Date.now() + 60_000).toISOString());
    await repository.completeOutboundDelivery(key, "worker", "mid_welcome", new Date().toISOString());
    await deliverInstagram(messagePayload({ from: sender, text: "hello", mid: "mid_first", at }));
    expect(texts()).toEqual([]);
  });

  it("does not ask for the email when the answer to the question asks for it", async () => {
    const guide = await addAutomation(repository, "Guide", onMessage("guide", "Here comes the guide", form("Where shall we send it?")));
    await addAutomation(repository, "Welcome", welcome("Welcome!", form("Leave your email?")), { priority: 5 });
    const sender = person();
    await deliverInstagram(messagePayload({ from: sender, text: "guide" }));
    expect(texts()).toEqual(["Welcome!", "Here comes the guide", "Where shall we send it?"]);
    expect(await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, sender)).toMatchObject({ awaitingAutomationId: guide.id });

    // Someone who only says hello is asked by the welcome.
    await deliverInstagram(messagePayload({ from: person(), text: "hello" }));
    expect(texts().slice(3)).toEqual(["Welcome!", "Leave your email?"]);
  });
});
