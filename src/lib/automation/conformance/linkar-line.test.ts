import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// --- conformance preamble: only Meta, Redis and BullMQ are faked -----------
vi.mock("server-only", () => ({}));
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
    // The plan's allowance and its switch for the line are whatever the scenario set.
    createMemoryEntitlementRepository: (seed?: Parameters<typeof actual.createMemoryEntitlementRepository>[0]) => {
      const inner = actual.createMemoryEntitlementRepository(seed);
      return {
        ...inner,
        async getWorkspaceEntitlement(workspaceId: string) {
          const config = await inner.getWorkspaceEntitlement(workspaceId);
          return config && { ...config, plan: { ...config.plan, ...planStore } };
        },
      };
    },
  };
});
vi.mock("@/src/lib/auth/session", async () => ({
  getValidatedSession: async () => (await import("./fakes")).sessionStore.session,
}));
// ---------------------------------------------------------------------------

import { fakeMeta, type MetaCall } from "./fakes";
import {
  addAutomation,
  commentPayload,
  deliverFacebook,
  deliverInstagram,
  drain,
  echoPayload,
  facebookCommentPayload,
  IG_ACCOUNT,
  messagePayload,
  optinPayload,
  PAGE_ID,
  person,
  postbackPayload,
  postInstagramWebhook,
  referralPayload,
  resetWorld,
  runSweep,
  seedFacebookPage,
  seedWorkspace,
  setLinkarLine,
  storyMentionPayload,
  WORKSPACE_ID,
} from "./harness";
import type { AutomationRepository } from "../../repository";
import type { FlowAction, FlowDefinitionV1, FlowDefinitionV2 } from "../types";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LINE = "\n\nNeed automation like this? Visit https://linkar.in";
/** The same in a message with buttons, where people can tap only those. */
const LINE_WITH_BUTTON = "\n\nNeed automation like this? [Visit linkar.in: https://linkar.in]";

let repository: AutomationRepository;
let sender: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  repository = await resetWorld();
  await seedWorkspace(repository);
  sender = person();
});
afterEach(() => vi.useRealTimers());

const later = (ms: number) => { vi.setSystemTime(Date.now() + ms); };
const next = (payload: unknown) => { later(1_000); return deliverInstagram(payload); };
const writes = (text: string) => next(messagePayload({ from: sender, text }));

/** What Meta was asked to send, word for word, with the last button when it leads to Linkar. */
function sentTexts(kinds: MetaCall["kind"][] = ["private_reply", "direct_message"]): unknown[] {
  return fakeMeta.sends().filter((call) => kinds.includes(call.kind)).map(({ body }) => {
    const message = body?.message as { text?: string; attachment?: { payload?: { text?: string; buttons?: { title: string; url?: string }[] } } };
    const { text = message.text, buttons = [] } = message.attachment?.payload ?? {};
    const last = buttons.at(-1);
    return last?.url === "https://linkar.in" ? `${text} [${last.title}: ${last.url}]` : text;
  });
}

const flow = (trigger: FlowDefinitionV1["trigger"], actions: FlowAction[], extra: Partial<FlowDefinitionV1> = {}): FlowDefinitionV1 =>
  ({ version: 1, trigger, conditions: [], actions, ...extra });
const onKeyword = (actions: FlowAction[], extra: Partial<FlowDefinitionV1> = {}) =>
  flow({ type: "message", match: "keyword", keywords: ["price"] }, actions, extra);
const says = (text: string): FlowAction => ({ type: "send_text", text });
const POST = { id: "media_launch", mediaType: "IMAGE" as const, permalink: "https://www.instagram.com/p/launch/", timestamp: "2026-10-01T09:00:00.000Z" };
const campaign: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "specific_media", mediaIds: [POST.id], mediaSnapshots: [POST], match: "keyword", keywords: ["link"] },
  publicReplies: ["Check your messages"],
  openingMessage: { text: "Want the link, {username}?", optInButtonLabel: "Send it" },
  followGate: { required: true, notFollowingMessage: "Follow us first", recheckButtonLabel: "I follow you" },
  delivery: { text: "Here it is!", url: "https://shop.example.com/launch", buttonLabel: "Open" },
};

describe.each([
  ["every automatic message ends with Linkar's line", LINE, LINE_WITH_BUTTON],
  ["on a plan without the line, every automatic message goes out as it was written", "", ""],
])("%s", (_name, line, lineWithButton) => {
  beforeEach(() => setLinkarLine(line !== ""));

  it("a private reply to a comment, with its names filled in", async () => {
    await addAutomation(repository, "Guide", flow({ type: "comment", match: "any", keywords: [], mediaIds: [] }, [{ type: "private_reply", text: "Hi {username}!" }]));
    await next(commentPayload({ from: sender, username: "asha", text: "guide" }));
    expect(sentTexts()).toEqual([`Hi asha!${line}`]);
  });

  it("answers to a keyword: a text, a link, a button, choices, and the words under a picture", async () => {
    await addAutomation(repository, "Price", onKeyword([
      says("From 499"),
      { type: "send_link", text: "The list", url: "https://shop.example.com" },
      { type: "send_button", text: "The shop", buttonLabel: "Open", url: "https://shop.example.com" },
      { type: "quick_replies", text: "Which one?", replies: ["Small", "Large"] },
      { type: "send_image", imageUrl: "https://cdn.example.com/menu.jpg", caption: "Our menu" },
    ]));
    await writes("price");
    // The picture itself has no text, and gets none.
    expect(sentTexts()).toEqual([`From 499${line}`, `The list${lineWithButton}`, `The shop${lineWithButton}`, `Which one?${line}`, undefined, `Our menu${line}`]);
  });

  it.each([
    ["a welcome", { type: "first_contact" }, () => messagePayload({ from: sender, text: "hi" })],
    ["thanks for a story mention", { type: "story_mention" }, () => storyMentionPayload({ from: sender })],
    ["an answer to a story reply", { type: "story_reply", match: "any", keywords: [] }, () => messagePayload({ from: sender, text: "wow", storyId: "story_1" })],
    ["a greeting after an ad", { type: "referral" }, () => referralPayload({ from: sender })],
    ["a confirmed opt-in", { type: "optin" }, () => optinPayload({ from: sender })],
  ] as [string, FlowDefinitionV1["trigger"], () => unknown][])("%s", async (_what, trigger, event) => {
    await addAutomation(repository, "Hello", flow(trigger, [says("Good to see you")]));
    await next(event());
    expect(sentTexts()).toEqual([`Good to see you${line}`]);
  });

  it("the questions of a form, and what follows them", async () => {
    await addAutomation(repository, "Lead", onKeyword([says("Happy to help")], {
      emailCapture: {
        promptText: "Your email?", retryText: "Once more?", confirmationText: "All done!",
        fields: [{ id: "name", question: "Your name?", kind: "text" }],
      },
    }));
    for (const text of ["price", "no idea", "asha@example.com", "Asha"]) await writes(text);
    expect(sentTexts()).toEqual(["Happy to help", "Your email?", "Once more?", "Your name?", "All done!"].map((text) => text + line));
  });

  it("all the messages of a campaign, but not its public reply", async () => {
    await addAutomation(repository, "Launch", campaign);
    const taps = (ms: number) => {
      later(ms);
      const button = fakeMeta.sends().findLast((call) => call.buttons)!.buttons!.at(-1)!;
      return deliverInstagram(postbackPayload({ from: sender, payload: String(button.payload) }));
    };
    await next(commentPayload({ from: sender, username: "asha", text: "link", mediaId: POST.id }));
    await taps(MINUTE);
    await taps(2_000);
    fakeMeta.follows.set(sender, true);
    await taps(MINUTE);
    expect(sentTexts()).toEqual([
      "Want the link, asha?", "Follow us first", "Give it a few more seconds, then tap the button below again.", "Here it is!",
    ].map((text) => text + lineWithButton));
    expect(fakeMeta.sends().filter((call) => call.kind === "public_reply").map((call) => call.body?.message)).toEqual(["Check your messages"]);
  });

  it("a reminder, a step of a sequence and a broadcast", async () => {
    const automation = await addAutomation(repository, "Offer", onKeyword([says("20% off")], {
      followUps: [{ delayMinutes: 60, text: "Still interested?" }],
      emailCapture: { promptText: "Your email?", confirmationText: "All done!" },
    }));
    await repository.createSequence(WORKSPACE_ID, {
      name: "Welcome", status: "ACTIVE", sourceAutomationId: automation.id, steps: [{ id: "s1", delayHours: 2, text: "A tip for {username}" }],
    });
    await writes("price");
    await writes("asha@example.com");
    const before = sentTexts().length;

    later(3 * HOUR);
    await runSweep("Sequence sweep");
    const { POST: create } = await import("@/app/api/broadcasts/route");
    const response = await create(new Request("https://app.linkar.test/api/broadcasts", {
      method: "POST", body: JSON.stringify({ name: "Sale", text: "Hi {username}, the sale is on!", segment: "all_contacts" }),
    }));
    expect(response.status).toBe(201);
    later(HOUR);
    await drain();

    expect(sentTexts().slice(before)).toEqual([
      `A tip for there${line}`,
      // The line is the last one, also where people are told how to stop.
      `Hi there, the sale is on!\n\nReply STOP to stop these messages.${line}`,
    ]);

    // Somebody who gave no email and wrote nothing since gets the reminder.
    sender = person();
    await writes("price");
    later(HOUR + MINUTE);
    await drain();
    expect(sentTexts().at(-1)).toBe(`Still interested?${line}`);
  });
});

describe("no line", () => {
  it("stands under a public comment reply on Facebook", async () => {
    await seedFacebookPage(repository);
    await addAutomation(repository, "Page", flow({ type: "comment", match: "any", keywords: [], mediaIds: [] }, [{ type: "private_reply", text: "Thank you {username}!" }]), {
      provider: "FACEBOOK", instagramAccountId: undefined, facebookPageId: PAGE_ID,
    });
    await deliverFacebook(facebookCommentPayload({ from: "fb_1", name: "Asha", text: "nice" }));
    expect(fakeMeta.sends().map((call) => call.body)).toEqual([{ message: "Thank you Asha!" }]);
  });

  it("stands under the answers to STOP and START, or under what a teammate types in the inbox", async () => {
    await writes("STOP");
    await writes("START");
    const contact = await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, sender);
    const { POST: reply } = await import("@/app/api/inbox/[contactId]/route");
    const response = await reply(
      new Request(`https://app.linkar.test/api/inbox/${contact!.id}`, { method: "POST", body: JSON.stringify({ text: "Hi, this is Kavya" }) }),
      { params: Promise.resolve({ contactId: contact!.id }) },
    );
    expect(response.ok).toBe(true);
    expect(sentTexts()).toEqual([
      expect.stringMatching(/won't receive any more automated messages\S*( .*)?$/), expect.stringMatching(/^Welcome back - .* end them\.$/), "Hi, this is Kavya",
    ]);
  });

  it("costs a long text its last words: that one goes out as it was written", async () => {
    const [text, button] = ["a".repeat(990), "b".repeat(620)];
    await addAutomation(repository, "Price", onKeyword([says(text), { type: "send_button", text: button, buttonLabel: "Open", url: "https://shop.example.com" }]));
    await writes("price");
    expect(sentTexts()).toEqual([text, button]);
  });

  it("comes twice, when somebody wrote it themselves", async () => {
    await addAutomation(repository, "Price", onKeyword([says(`From 499${LINE}`)]));
    await writes("price");
    expect(sentTexts()).toEqual([`From 499${LINE}`]);
  });
});

describe("a message with the line", () => {
  it("goes out without the link button, once, when Instagram refuses it with that", async () => {
    await addAutomation(repository, "Launch", campaign);
    fakeMeta.fail((call) => call.kind === "private_reply", { status: 400, error: { message: "(#100) Invalid parameter", code: 100 } });
    await next(commentPayload({ from: sender, username: "asha", text: "link", mediaId: POST.id }));
    expect(sentTexts()).toEqual([`Want the link, asha?${LINE_WITH_BUTTON}`, `Want the link, asha?${LINE}`]);
    // Her tap goes on as always.
    await next(postbackPayload({ from: sender, payload: String(fakeMeta.sends().findLast((call) => call.buttons)!.buttons!.at(-1)!.payload) }));
    expect(sentTexts().at(-1)).toBe(`Follow us first${LINE_WITH_BUTTON}`);
  });

  it("is sent again word for word when Instagram refused it the first time", async () => {
    await addAutomation(repository, "Price", onKeyword([says("From 499")]));
    fakeMeta.fail((call) => call.kind === "direct_message", { status: 500, error: { message: "Try again", code: 2 } });
    await writes("price");
    expect(sentTexts()).toEqual([`From 499${LINE}`, `From 499${LINE}`]);
  });

  it.each([
    ["an answer", "off", true], ["an answer", "on", false],
    ["a campaign's first message", "off", true], ["a campaign's first message", "on", false],
  ])("%s stays the same, word for word, when the line is switched %s before the second try", async (what, _to, before) => {
    await addAutomation(repository, "Price", onKeyword([says("From 499")]));
    await addAutomation(repository, "Launch", campaign);
    const arrives = () => what === "an answer"
      ? next(messagePayload({ from: person(), text: "price" }))
      : next(commentPayload({ from: person(), username: "asha", text: "link", mediaId: POST.id }));
    const [text, line] = what === "an answer" ? ["From 499", LINE] : ["Want the link, asha?", LINE_WITH_BUTTON];
    const [now, then] = before ? [text + line, text] : [text, text + line];
    await setLinkarLine(before);
    // The owner uses the switch in the moment Instagram refuses the message.
    fakeMeta.fail((call) => {
      const refused = call.kind === "direct_message" || call.kind === "private_reply";
      if (refused) void setLinkarLine(!before);
      return refused;
    }, { status: 500, error: { message: "Try again", code: 2 } });
    await arrives();
    expect(sentTexts()).toEqual([now, now]);
    // The next message is a new one, and follows the switch.
    await arrives();
    expect(sentTexts()).toEqual([now, now, then]);
  });

  it("is not taken for a teammate's reply when Instagram sends it back under another id", async () => {
    await addAutomation(repository, "Price", onKeyword([says("From 499")]));
    await writes("price");
    await postInstagramWebhook(echoPayload({ to: sender, text: `From 499${LINE}`, mid: "mid_unknown" }));
    later(MINUTE);
    await drain();
    expect((await repository.getContact(WORKSPACE_ID, IG_ACCOUNT, sender))?.automationsPausedUntil).toBeUndefined();
  });
});
