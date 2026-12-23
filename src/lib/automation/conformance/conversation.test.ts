import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxMessage } from "@/src/lib/inbox";
import type { AutomationRepository } from "@/src/lib/repository";
import type { FlowDefinitionV1, FlowDefinitionV2 } from "../types";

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
  drain,
  echoPayload,
  IG_ACCOUNT,
  messagePayload,
  person,
  postbackPayload,
  postInstagramWebhook,
  resetWorld,
  seedWorkspace,
  setMonthlyDeliveryLimit,
  WORKSPACE_ID,
} from "./harness";

let repository: AutomationRepository;
let sender: string;

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
/** The next thing Instagram tells Linkar; the worker needs a moment to get to it. */
async function next(payload: unknown, workerAfter = 100) {
  later(1_000);
  expect((await postInstagramWebhook(payload)).status).toBe(200);
  later(workerAfter);
  return drain();
}
const writes = (text: string, mid?: string) => next(messagePayload({ from: sender, text, mid }));
/** Echoes are judged a few seconds after they came in. */
const echoed = (payload: unknown) => next(payload, 9_000);
const lastButton = () => String(fakeMeta.sends().findLast((call) => call.buttons)!.buttons!.at(-1)!.payload);
const taps = (title: string) => next(postbackPayload({ from: sender, payload: lastButton(), title }));

/** The conversation as the inbox shows it. */
async function thread(): Promise<InboxMessage[]> {
  const contact = await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, sender);
  const { GET } = await import("@/app/api/inbox/[contactId]/route");
  const response = await GET(new Request(`https://app.linkar.test/api/inbox/${contact!.id}`), { params: Promise.resolve({ contactId: contact!.id }) });
  return ((await response.json()) as { data: { messages: InboxMessage[] } }).data.messages;
}
const lines = async () => (await thread()).map(({ direction, text }) => `${direction === "inbound" ? "them" : "us"}: ${text}`);
/** An automatic message as it went out, with the line Linkar ends it with. */
const automatic = (text: string) => `us: ${text}\n\nNeed automation like this? Visit https://linkar.in`;
const row = async () => (await repository.listInboxContacts(WORKSPACE_ID, { limit: 10, sort: "newest", now: new Date().toISOString() })).rows
  .find(({ record }) => record.igScopedUserId === sender);
const pausedUntil = async () => (await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, sender))?.automationsPausedUntil;

async function replyFromLinkar(text: string) {
  const contact = await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, sender);
  const { POST } = await import("@/app/api/inbox/[contactId]/route");
  later(1_000);
  return POST(new Request(`https://app.linkar.test/api/inbox/${contact!.id}`, { method: "POST", body: JSON.stringify({ text }) }), { params: Promise.resolve({ contactId: contact!.id }) });
}

const takenBack = (mid: string, by: "person" | "account" = "person") => ({
  object: "instagram",
  entry: [{
    id: IG_ACCOUNT, time: Date.now(),
    messaging: [{
      sender: { id: by === "person" ? sender : IG_ACCOUNT }, recipient: { id: by === "person" ? IG_ACCOUNT : sender }, timestamp: Date.now(),
      message: { mid, is_deleted: true, ...(by === "account" ? { is_echo: true } : {}) },
    }],
  }],
});

const campaign: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [] },
  publicReplies: ["Check your DMs"],
  openingMessage: { text: "Want the size guide?", optInButtonLabel: "Get the guide" },
  followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
  delivery: { text: "Here you go", url: "https://shop.example.com/guide" },
};
const answersTo = (keyword: string, text: string): FlowDefinitionV1 => ({
  version: 1, trigger: { type: "message", match: "keyword", keywords: [keyword] }, conditions: [], actions: [{ type: "send_text", text }],
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  repository = await resetWorld();
  await seedWorkspace(repository);
  fakeMeta.media.set("media_1", { id: "media_1", media_type: "IMAGE", permalink: "https://www.instagram.com/p/1/", timestamp: new Date().toISOString() });
  sender = person();
});
afterEach(() => vi.useRealTimers());

describe("what Linkar sent", () => {
  it("starts a campaign's conversation with the message they answered, and leaves the public reply out", async () => {
    await addAutomation(repository, "Guide", campaign);

    await next(commentPayload({ from: sender, text: "guide please" }));
    await taps("Get the guide");

    expect(await lines()).toEqual([automatic("Want the size guide?"), "them: Get the guide", automatic("Here you go")]);
  });

  it("shows a picture as a picture", async () => {
    await addAutomation(repository, "Menu", { ...answersTo("menu", ""), actions: [{ type: "send_image", imageUrl: "https://cdn.example.com/menu.jpg" }] });

    await writes("menu");

    expect((await thread()).at(-1)).toMatchObject({ direction: "outbound", text: "Sent a photo", attachment: { type: "image" } });
  });

  it("shows the answer to STOP, and does not take it for a reply by the team", async () => {
    await writes("STOP");
    const [answer] = fakeMeta.sends();

    await echoed(echoPayload({ to: sender, text: answer.text!, mid: "mid_1" }));

    expect(await lines()).toEqual(["them: STOP", `us: ${answer.text}`]);
    expect(await pausedUntil()).toBeUndefined();
  });

  it("does not send the answer to STOP again when it cannot be added to the conversation", async () => {
    vi.spyOn(repository, "recordSentMessage").mockRejectedValue(new Error("database unavailable"));

    expect((await writes("STOP")).failed).toEqual([]);

    expect(fakeMeta.sends()).toHaveLength(1);
  });

  it("shows the request to wait a moment, which uses none of the plan's messages", async () => {
    await addAutomation(repository, "Guide", {
      ...campaign, followGate: { required: true, notFollowingMessage: "Follow us first", recheckButtonLabel: "I follow now" },
    });
    await addAutomation(repository, "Price", answersTo("price", "Prices start at 499"));
    await next(commentPayload({ from: sender, text: "guide please" }));
    await taps("Get the guide");
    const used = fakeMeta.sends().length;

    await taps("I follow now");

    expect(await lines()).toEqual([
      automatic("Want the size guide?"), "them: Get the guide", automatic("Follow us first"),
      "them: I follow now", automatic("Give it a few more seconds, then tap the button below again."),
    ]);
    // The plan has room for one more message, and there still is.
    await setMonthlyDeliveryLimit(used + 1);
    await next(messagePayload({ from: person(), text: "price" }));
    expect(fakeMeta.sends().at(-1)).toMatchObject({ text: "Prices start at 499" });
  });
});

describe("a reply typed in the Instagram app", () => {
  it("is in the conversation once, and the person no longer waits", async () => {
    await writes("Do you ship to Pune?");
    expect(await row()).toMatchObject({ unread: true, lastMessageDirection: "INBOUND" });

    const reply = echoPayload({ to: sender, text: "Yes, in two days", mid: "mid_app" });
    await echoed(reply);
    await echoed(reply);

    expect(await thread()).toMatchObject([
      { direction: "inbound", text: "Do you ship to Pune?" }, { direction: "outbound", text: "Yes, in two days", status: "sent" },
    ]);
    expect(await row()).toMatchObject({ unread: false, lastMessageDirection: "OUTBOUND" });
  });

  it("never starts an automation", async () => {
    await addAutomation(repository, "Price", answersTo("price", "Prices start at 499"));
    await writes("hello");

    await echoed(echoPayload({ to: sender, text: "The price is 499" }));

    expect(fakeMeta.sends()).toEqual([]);
    expect(await lines()).toEqual(["them: hello", "us: The price is 499"]);
  });

  it("shows a picture as a picture", async () => {
    await writes("Which colours?");
    const { entry: [entry] } = echoPayload({ to: sender, text: "" });
    const photo = { mid: "mid_app", is_echo: true, attachments: [{ type: "image", payload: { url: "https://lookaside.fbsbx.com/colours" } }] };

    await echoed({ object: "instagram", entry: [{ ...entry, messaging: [{ ...entry.messaging[0], message: photo }] }] });

    expect((await thread()).at(-1)).toMatchObject({
      direction: "outbound", text: "Sent a photo", attachment: { type: "image", url: "https://lookaside.fbsbx.com/colours" },
    });
  });

  it("is kept while the connection has expired", async () => {
    await writes("Do you ship to Pune?");
    const [connection] = await repository.listConnections(WORKSPACE_ID);
    await repository.updateConnectionStatus(connection.id, "EXPIRED");

    await echoed(echoPayload({ to: sender, text: "Yes, in two days" }));

    expect(await lines()).toEqual(["them: Do you ship to Pune?", "us: Yes, in two days"]);
  });

  it("is not kept for somebody who never wrote to the account", async () => {
    await echoed(echoPayload({ to: sender, text: "Dinner at eight?" }));

    expect(await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, sender)).toBeNull();
    expect(await repository.listOutboundDeliveriesForRecipient(WORKSPACE_ID, IG_ACCOUNT, sender, 5)).toEqual([]);
  });

  it("is kept, without pausing on a guess, while Linkar's own sends never settle", async () => {
    await writes("hello");
    vi.spyOn(repository, "hasInFlightAutomatedDelivery").mockResolvedValue(true);

    await echoed(echoPayload({ to: sender, text: "Hi, how can I help?" }));

    expect(await lines()).toEqual(["them: hello", "us: Hi, how can I help?"]);
    expect(await pausedUntil()).toBeUndefined();
  });
});

describe("a reply sent from Linkar's inbox", () => {
  beforeEach(() => writes("Do you ship to Pune?"));

  it.each(["mid_1", "another_id_for_the_same_message"])("is not shown a second time when Instagram repeats it as %s", async (mid) => {
    expect((await replyFromLinkar("Yes, in two days")).status).toBe(201);

    await echoed(echoPayload({ to: sender, text: "Yes, in two days", mid }));

    expect(await lines()).toEqual(["them: Do you ship to Pune?", "us: Yes, in two days"]);
  });

  it("is confirmed by Instagram's repeat when its answer was lost", async () => {
    fakeMeta.fail((call) => call.kind === "direct_message", { status: 0, network: true });
    expect((await replyFromLinkar("Yes, in two days")).status).toBe(502);
    expect((await thread()).at(-1)).toMatchObject({ status: "unknown" });

    await echoed(echoPayload({ to: sender, text: "Yes, in two days", mid: "mid_lost" }));

    expect(await thread()).toMatchObject([{ direction: "inbound" }, { text: "Yes, in two days", status: "sent" }]);
  });

  it("is not mistaken for the same words typed in the app later", async () => {
    await replyFromLinkar("Thank you!");
    later(5 * 60_000);

    await echoed(echoPayload({ to: sender, text: "Thank you!" }));
    await echoed(echoPayload({ to: sender, text: "Thank you!" }));

    expect(await lines()).toEqual(["them: Do you ship to Pune?", "us: Thank you!", "us: Thank you!", "us: Thank you!"]);
  });
});

describe("a message that is taken back", () => {
  const CARD = "My card is 4111 1111 1111 1111";
  const queued = () => JSON.stringify([...queueStore.jobs.values()].map(({ data }) => data));
  const stored = async () => JSON.stringify(await repository.listRecentWebhookEvents(WORKSPACE_ID, 10));

  it("loses its text in the conversation, in the list and in the queue", async () => {
    await writes(CARD, "mid_card");
    expect(queued()).toContain("4111");

    await next(takenBack("mid_card"));

    expect(await lines()).toEqual(["them: Message deleted"]);
    expect((await row())?.preview).toBe("Message deleted");
    expect(await stored()).not.toContain("4111");
    expect(queued()).not.toContain("4111");
  });

  it("is neither answered nor kept when Linkar had not got to it yet", async () => {
    await addAutomation(repository, "Card", answersTo("card", "Please do not send your card"));
    const message = messagePayload({ from: sender, text: CARD, mid: "mid_card" });
    await postInstagramWebhook(message);
    await postInstagramWebhook(takenBack("mid_card"));

    await drain();
    // Meta may deliver the message again afterwards.
    await next(message);

    expect(fakeMeta.sends()).toEqual([]);
    expect(await stored()).not.toContain("4111");
  });

  it("loses its text when the team took it back in the Instagram app", async () => {
    await writes("hello");
    await echoed(echoPayload({ to: sender, text: "Our bank details are 0042", mid: "mid_app" }));

    await next(takenBack("mid_app", "account"));

    expect(await lines()).toEqual(["them: hello", "us: Message deleted"]);
    expect(queued()).not.toContain("0042");
  });
});
