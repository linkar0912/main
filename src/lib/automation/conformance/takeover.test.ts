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

import { fakeMeta } from "./fakes";
import {
  addAutomation,
  commentPayload,
  deliverInstagram,
  drain,
  echoPayload,
  IG_ACCOUNT,
  messagePayload,
  person,
  postInstagramWebhook,
  resetWorld,
  runSweep,
  seedWorkspace,
  WORKSPACE_ID,
} from "./harness";
import type { AutomationRepository } from "../../repository";
import { BROADCAST_OPT_OUT_LINE } from "../broadcast-opt-out";
import type { FlowDefinitionV1, FlowDefinitionV2 } from "../types";

/** Messages Linkar sends on a timer: reminders, sequences and broadcasts. */
let repository: AutomationRepository;

beforeEach(async () => {
  repository = await resetWorld();
  await seedWorkspace(repository);
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

async function at<T>(time: number, run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(time);
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

const textsTo = (id: string) => fakeMeta.sends()
  .filter((call) => call.kind === "direct_message" && call.recipient?.id === id)
  .map((call) => call.text);

const offer: FlowDefinitionV1 = {
  version: 1,
  trigger: { type: "message", match: "keyword", keywords: ["offer"] },
  conditions: [],
  actions: [{ type: "send_text", text: "20% off" }],
  followUps: [{ delayMinutes: 120, text: "Still interested?" }],
};
const guide: FlowDefinitionV1 = {
  version: 1,
  trigger: { type: "message", match: "keyword", keywords: ["guide"] },
  conditions: [],
  actions: [{ type: "send_text", text: "Here's the guide" }],
  emailCapture: { promptText: "Email?", confirmationText: "Thanks!" },
};
const POST = { id: "media_launch", mediaType: "IMAGE" as const, permalink: "https://www.instagram.com/p/launch/", timestamp: "2026-10-01T09:00:00.000Z" };
const campaign: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "specific_media", mediaIds: [POST.id], mediaSnapshots: [POST], match: "keyword", keywords: ["link"] },
  publicReplies: [],
  openingMessage: { text: "Want the link?", optInButtonLabel: "Send it" },
  followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
  delivery: { text: "Here it is!", url: "https://shop.example.com/launch" },
};

async function broadcast(text: string) {
  const { POST } = await import("@/app/api/broadcasts/route");
  const response = await POST(new Request("https://app.linkar.test/api/broadcasts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Diwali", text, segment: "all_contacts" }),
  }));
  expect(response.status).toBe(201);
}

async function sequence(...texts: string[]) {
  const source = await addAutomation(repository, "Guide", guide);
  await repository.createSequence(WORKSPACE_ID, {
    name: "Welcome series",
    status: "ACTIVE",
    sourceAutomationId: source.id,
    steps: texts.map((text, index) => ({ id: `s${index}`, delayHours: 2, text })),
  });
}
async function join(id: string) {
  await deliverInstagram(messagePayload({ from: id, text: "guide" }));
  await deliverInstagram(messagePayload({ from: id, text: "lead@example.com" }));
}

/** A teammate answers in the Instagram app: 12 hours of silence. */
async function answersByHand(id: string) {
  await postInstagramWebhook(echoPayload({ to: id, text: "Hi! I'm Kavya, how can I help?" }));
  await at(Date.now() + 9_000, () => drain());
  expect((await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, id))?.automationsPausedReason).toBe("manual_reply");
}
/** "Hand off to team" as it marks the campaigns a person is in: silence until somebody resumes them. */
async function handsOff(id: string) {
  await repository.pauseParticipantsBySender(WORKSPACE_ID, IG_ACCOUNT, id, "Wants a custom order", "user_owner", new Date().toISOString());
  expect(await repository.hasPausedParticipant(WORKSPACE_ID, IG_ACCOUNT, id)).toBe(true);
}
/** The same handoff on the contact itself: an end date nobody will see. */
async function handsOffTheContact(id: string) {
  await repository.pauseContactAutomations(WORKSPACE_ID, IG_ACCOUNT, id, "9999-12-31T00:00:00.000Z", "Wants a custom order");
}
const TAKEOVERS: [string, (id: string) => Promise<void>][] = [
  ["answers by hand", answersByHand],
  ["is handed the campaigns", handsOff],
  ["is handed the chat", handsOffTheContact],
];

/** Somebody in a campaign, so that it can be handed off too. */
async function customer(): Promise<string> {
  const id = person();
  await addAutomation(repository, "Launch", campaign);
  await deliverInstagram(commentPayload({ from: id, text: "link", mediaId: POST.id }));
  return id;
}

describe.each(TAKEOVERS)("when a teammate %s", (_name, takeOver) => {
  it("drops the reminder", async () => {
    await addAutomation(repository, "Offer", offer);
    const id = await customer();
    await deliverInstagram(messagePayload({ from: id, text: "offer" }));
    await takeOver(id);

    await at(Date.now() + 2 * HOUR + MINUTE, () => drain());
    expect(textsTo(id)).toEqual(["20% off"]);
    const reminder = (await repository.listOutboundDeliveriesForRecipient(WORKSPACE_ID, IG_ACCOUNT, id, 10))
      .find(({ kind }) => kind === "FLOW_FOLLOWUP");
    expect(reminder).toMatchObject({ state: "FAILED", resultCode: "SUPPRESSED", lastError: "A teammate has taken over this chat" });
  });

  it("leaves them out of a broadcast that is on its way", async () => {
    const id = await customer();
    const other = person();
    await deliverInstagram(messagePayload({ from: id, text: "hello" }));
    await deliverInstagram(messagePayload({ from: other, text: "hello" }));
    await broadcast("Diwali sale is live!");
    await takeOver(id);

    await at(Date.now() + HOUR, () => drain());
    expect(textsTo(id)).toEqual([]);
    expect(textsTo(other)).toEqual([`Diwali sale is live!\n\n${BROADCAST_OPT_OUT_LINE}`]);
    expect((await repository.listBroadcasts(WORKSPACE_ID, 5))[0]).toMatchObject({ status: "COMPLETED", sent: 1, skipped: 1 });
  });

  it("holds the next step of a sequence, and sends it once the chat is theirs again", async () => {
    await sequence("Welcome to the list", "Here's a tip");
    const id = await customer();
    await join(id);
    const start = Date.now();
    await takeOver(id);

    for (const hours of [2.1, 3.2, 4.3]) await at(start + hours * HOUR, () => runSweep("Sequence sweep"));
    expect(textsTo(id)).not.toContain("Welcome to the list");

    const contact = (await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, id))!;
    await repository.resumeContactAutomations(WORKSPACE_ID, contact.id);
    await repository.resumeParticipantsBySender(WORKSPACE_ID, IG_ACCOUNT, id);
    await at(start + 6 * HOUR, () => runSweep("Sequence sweep"));
    await at(start + 6.1 * HOUR, () => runSweep("Sequence sweep"));
    expect(textsTo(id).filter((text) => text === "Welcome to the list")).toHaveLength(1);
    // The rest of the sequence keeps its distance.
    expect(textsTo(id)).not.toContain("Here's a tip");
    await at(start + 9 * HOUR, () => runSweep("Sequence sweep"));
    expect(textsTo(id)).toContain("Here's a tip");
  });

  it("ends a sequence whose person may no longer be written to by then", async () => {
    await sequence("Welcome to the list");
    const id = await customer();
    await join(id);
    const start = Date.now();
    await takeOver(id);
    for (let hours = 2; hours <= 26; hours += 1) await at(start + hours * HOUR + MINUTE, () => runSweep("Sequence sweep"));
    if (takeOver === answersByHand) {
      // Twelve hours later the chat is Linkar's again, and the person can still be written to.
      expect(textsTo(id).filter((text) => text === "Welcome to the list")).toHaveLength(1);
    } else {
      expect(textsTo(id)).not.toContain("Welcome to the list");
      expect(await repository.listDueSequenceSends(new Date(start + 48 * HOUR).toISOString(), 10)).toEqual([]);
    }
  });
});

describe("the person's name", () => {
  async function known(username: string): Promise<string> {
    const id = person();
    await deliverInstagram(commentPayload({ from: id, username, text: "lovely" }));
    return id;
  }

  it("is filled in for every step of a sequence", async () => {
    await sequence("Hi {username}, welcome! {offer}");
    const asha = await known("asha.k");
    const unknown = person();
    await join(asha);
    await join(unknown);
    await at(Date.now() + 2 * HOUR + MINUTE, () => runSweep("Sequence sweep"));
    expect(textsTo(asha).at(-1)).toBe("Hi asha.k, welcome! {offer}");
    expect(textsTo(unknown).at(-1)).toBe("Hi there, welcome! {offer}");
  });

  it("is filled in for everyone in a broadcast, and Linkar still knows the message as its own", async () => {
    const asha = await known("asha.k");
    const unknown = person();
    await deliverInstagram(messagePayload({ from: asha, text: "hello" }));
    await deliverInstagram(messagePayload({ from: unknown, text: "hello" }));
    await broadcast("Hi {username}! Diwali sale is live.");
    const later = Date.now() + 2 * MINUTE;
    await at(later, () => drain());
    expect(textsTo(asha)).toEqual([`Hi asha.k! Diwali sale is live.\n\n${BROADCAST_OPT_OUT_LINE}`]);
    expect(textsTo(unknown)).toEqual([`Hi there! Diwali sale is live.\n\n${BROADCAST_OPT_OUT_LINE}`]);

    // Meta sends the message back under another id: not a teammate's reply.
    await at(later + MINUTE, async () => {
      await postInstagramWebhook(echoPayload({ to: asha, text: `${textsTo(asha)[0]}\n\nNeed automation like this? Visit https://linkar.in` }));
      await drain();
    });
    await at(later + 2 * MINUTE, () => drain());
    expect((await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, asha))?.automationsPausedUntil).toBeUndefined();
  });

  it("stays the same when a refused broadcast message is sent again", async () => {
    const asha = await known("asha.k");
    await deliverInstagram(messagePayload({ from: asha, text: "hello" }));
    await broadcast("Hi {username}! Diwali sale is live.");
    fakeMeta.fail((call) => call.kind === "direct_message", { status: 500, error: { message: "Try again", code: 2 } });
    await at(Date.now() + HOUR, () => drain());
    expect(textsTo(asha)).toEqual(Array(2).fill(`Hi asha.k! Diwali sale is live.\n\n${BROADCAST_OPT_OUT_LINE}`));
  });

  it("never costs a broadcast its STOP line", async () => {
    const id = await known("a_very_long_name_for_a_shop_30");
    await deliverInstagram(messagePayload({ from: id, text: "hello" }));
    await broadcast(`Hi {username}! ${"a".repeat(940)}`);
    await at(Date.now() + HOUR, () => drain());
    expect(textsTo(id)[0]).toMatch(/^Hi there! a+\n\nReply STOP/);
    expect(textsTo(id)[0]!.length).toBeLessThanOrEqual(1_000);
  });
});
