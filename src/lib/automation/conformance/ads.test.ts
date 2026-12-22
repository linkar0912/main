import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AutomationRepository } from "@/src/lib/repository";
import type { CommentTrigger, FlowDefinitionV1, FlowDefinitionV2 } from "../types";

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

import { fakeMeta } from "./fakes";
import {
  addAutomation,
  commentPayload,
  deliverInstagram,
  IG_ACCOUNT,
  messagePayload,
  person,
  postbackPayload,
  resetWorld,
  seedWorkspace,
  WORKSPACE_ID,
} from "./harness";

let repository: AutomationRepository;

const POST = "media_1";
const AD = "media_of_the_ad";
const HOUR = 60 * 60_000;

beforeEach(async () => {
  repository = await resetWorld();
  await seedWorkspace(repository);
  publish(POST, Date.now() - 48 * HOUR);
});

function publish(id: string, at: number, extra: Record<string, unknown> = {}) {
  fakeMeta.media.set(id, { id, media_type: "IMAGE", permalink: `https://www.instagram.com/p/${id}/`, timestamp: new Date(at).toISOString(), ...extra });
}

/** Meta's own shape for a comment on an ad: the ad's id first, the promoted post's next to it. */
function adCommentPayload(input: Parameters<typeof commentPayload>[0], post = POST) {
  const payload = commentPayload(input);
  Object.assign(payload.entry[0].changes[0].value.media, { id: AD, ad_id: "1202", ad_title: "Autumn", original_media_id: post, media_product_type: "AD" });
  return payload;
}

const classic = (trigger: Partial<CommentTrigger>, conditions: FlowDefinitionV1["conditions"] = []): FlowDefinitionV1 => ({
  version: 1, trigger: { type: "comment", match: "any", keywords: [], mediaIds: [], ...trigger }, conditions, actions: [{ type: "private_reply", text: "Here you go" }],
});
const campaign = (trigger: Partial<FlowDefinitionV2["trigger"]>): FlowDefinitionV2 => ({
  version: 2,
  trigger: { type: "comment", source: "specific_media", mediaIds: [POST], mediaSnapshots: [], match: "any", keywords: [], ...trigger },
  publicReplies: [],
  openingMessage: { text: "Want the guide?", optInButtonLabel: "Yes" },
  followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
  delivery: { text: "Here", url: "https://shop.example.com" },
});

describe("a comment on an ad", () => {
  it.each([
    ["an automation for the promoted post", classic({ mediaIds: [POST] })],
    ["a second check on the post", classic({}, [{ type: "media_is", mediaIds: [POST] }])],
    ["a campaign for the promoted post", campaign({})],
  ])("starts %s", async (_label, definition) => {
    await addAutomation(repository, "Guide", definition);

    await deliverInstagram(adCommentPayload({ from: person(), text: "guide" }));

    expect(fakeMeta.sends()).toHaveLength(1);
  });

  it("does not start an automation for another post", async () => {
    await addAutomation(repository, "Other", classic({ mediaIds: ["media_2"] }));
    await deliverInstagram(adCommentPayload({ from: person(), text: "guide" }));
    expect(fakeMeta.sends()).toEqual([]);
  });

  it("counts for the promoted post", async () => {
    const automation = await addAutomation(repository, "Guide", campaign({}));
    await deliverInstagram(adCommentPayload({ from: person(), text: "guide", commentId: "comment_ad" }));
    expect(await repository.findParticipantBySource(WORKSPACE_ID, IG_ACCOUNT, "comment_ad")).toMatchObject({ automationId: automation.id, sourceMediaId: POST });
  });

  it("does not make an earlier post the next one", async () => {
    const automation = await addAutomation(repository, "Next", campaign({ source: "next_media", mediaIds: [] }));
    publish(AD, Date.now() + HOUR);
    publish("media_new", Date.now() + HOUR);

    await deliverInstagram(adCommentPayload({ from: person(), text: "guide" }));
    expect((await repository.getAutomation(WORKSPACE_ID, automation.id))?.boundMediaId).toBeUndefined();

    await deliverInstagram(adCommentPayload({ from: person(), text: "guide" }, "media_new"));
    expect((await repository.getAutomation(WORKSPACE_ID, automation.id))?.boundMediaId).toBe("media_new");
  });

  it("keeps a campaign going that took the ad itself for its next post", async () => {
    const automation = await addAutomation(repository, "Next", campaign({ source: "next_media", mediaIds: [] }));
    publish(AD, Date.now() + HOUR);
    await repository.bindNextMedia(WORKSPACE_ID, automation.id, AD, new Date(Date.now() + HOUR).toISOString());

    await deliverInstagram(adCommentPayload({ from: person(), text: "guide" }));

    expect(fakeMeta.sends()).toHaveLength(1);
  });
});

describe("somebody new who comes from a referral link or an ad", () => {
  const link = { ref: "store_qr", source: "SHORTLINKS", type: "OPEN_THREAD" };
  const ad = { ad_id: "1202", source: "ADS", type: "OPEN_THREAD" };
  const greeting = { version: 1, trigger: { type: "referral" }, conditions: [], actions: [{ type: "send_text", text: "Welcome from our shop!" }] } satisfies FlowDefinitionV1;
  const replies = () => fakeMeta.sends().map(({ text }) => text);

  /** Meta tells where somebody new came from inside their first message or tap. */
  const cameFrom = (payload: ReturnType<typeof messagePayload>, part: "message" | "postback", referral: unknown) => {
    Object.assign((payload.entry[0].messaging[0] as unknown as Record<string, object>)[part], { referral });
    return payload;
  };

  beforeEach(async () => {
    await addAutomation(repository, "Shop", greeting);
    await addAutomation(repository, "Default", { ...greeting, trigger: { type: "message", match: "any", keywords: [] }, actions: [{ type: "send_text", text: "We will write back soon" }] });
  });

  it.each([
    ["writes first", () => cameFrom(messagePayload({ from: person(), text: "Hi" }), "message", link)],
    ["taps a suggested question", () => cameFrom(postbackPayload({ from: person(), payload: "ICE", title: "What do you sell?" }), "postback", link)],
    ["comes from an ad", () => cameFrom(messagePayload({ from: person(), text: "Hi" }), "message", ad)],
  ])("is greeted once when they %s", async (_label, payload) => {
    await deliverInstagram(payload());
    expect(replies()).toEqual(["Welcome from our shop!"]);
  });

  it("still has their message in the inbox, word for word", async () => {
    await deliverInstagram(cameFrom(messagePayload({ from: person(), text: "Hi, are you open?" }), "message", link));
    expect(await repository.listRecentWebhookEvents(WORKSPACE_ID, 1)).toMatchObject([
      { eventType: "message.received", payload: { text: "Hi, are you open?", referral: "store_qr" } },
    ]);
  });

  it("is not greeted for asking about a product in the shop", async () => {
    await deliverInstagram(cameFrom(messagePayload({ from: person(), text: "Is this in stock?" }), "message", { product: { id: "product_1" } }));
    expect(replies()).toEqual(["We will write back soon"]);
  });
});
