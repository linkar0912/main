import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "../memory-repository";
import { MetaApiError } from "../meta/client";
import { sealSecret } from "../security/secrets";
import { pauseAccountAfterBlock, resetAccountPauseStateForTests } from "./account-pause";
import { processManualReplyEcho } from "./manual-reply";
import { isOptInCommand } from "./opt-in";
import { isOptOutCommand, processNormalizedEvent, type AutomationRunnerClient } from "./runner";
import type { NormalizedEvent } from "./types";
import { withLine } from "@/src/test/linkar-line";

vi.mock("./send-rate-limiter", () => ({ checkSendRateLimit: vi.fn().mockResolvedValue({ allowed: true }) }));

const TOKEN_KEY = "a".repeat(64);
const WORKSPACE = "workspace_a";
const STOPPED = "you won't receive any more automated messages";
const BACK = "you'll get our automated messages again";

describe("isOptInCommand", () => {
  it.each([
    "START", "start", " Start! ", "start 🙏", "ＳＴＡＲＴ", "Start again", "please start", "yes start", "Hi, start please", "START ALL", "restart", "unstop",
    "start messages", "Start the messages again please", "start messaging me", "start sending me messages again", "resume messages",
    "send me messages", "send me updates again", "I want to receive your messages again", "you can message me again", "text me again",
    "subscribe", "Subscribe me", "re-subscribe", "resubscribe", "opt in", "opt-in", "opt me back in", "optin",
  ])("recognises %j", (text) => expect(isOptInCommand(text)).toBe(true));

  it.each([
    "shuru karo", "Chalu karo", "start karo", "start kar do", "message shuru karo", "messages chalu kar do please", "msg bhejna shuru karo",
    "mujhe message bhejna shuru karo", "phir se shuru karo", "dobara start karo", "wapas chalu karo ji", "message phir se shuru karo",
    "message bhejo", "mujhe phir se message bhejo", "message bhejo na", "mujhe message chahiye", "notifications on kar do", "subscribe karo", "haan shuru karo", "ab start karo bhai",
    "शुरू करो", "शुरु करो", "शुरू", "स्टार्ट", "चालू करो", "स्टार्ट करें", "कृपया शुरू करें", "मैसेज शुरू करो", "मैसेज भेजना शुरू करो", "मुझे मैसेज भेजो",
    "मुझे फिर से मैसेज भेजिए", "मुझे मैसेज चाहिए", "फिर से शुरू करो", "मैसेज फिर से शुरू कर दो", "दोबारा चालू कर दीजिए", "हाँ शुरू करो", "सब्सक्राइब",
    // Zero-width joiners that some Hindi keyboards insert do not break matching.
    "शुरू‍ करो",
  ])("recognises the Hindi phrasing %j", (text) => expect(isOptInCommand(text)).toBe(true));

  it.each([
    "", "?", "🙏", "yes", "hi", "ok", "stop", "please stop", "band karo", "बंद करो", "don't start", "do not start again", "never start", "start mat karo", "start na karo",
    "message mat bhejo", "message nahi chahiye", "मैसेज मत भेजो", "मैसेज नहीं चाहिए", "मैसेज शुरू मत करो", "शुरू मत करो", "I don't want messages", "you can't message me again",
    "start?", "message bhejo?", "when do you start", "when does the sale start?", "shuru kab hoga", "sale kab start hogi", "sale start karo", "let's start the order",
    "I want to start a business", "start over my order", "restart my order", "resume", "on karo", "subscribe to my channel", "unsubscribe", "message me", "message me when it is back",
    "send me the price", "send me the link", "mujhe link bhejo", "price bhejo", "मुझे लिंक भेजो", "I want this", "start ".repeat(60),
  ])("leaves %j alone", (text) => expect(isOptInCommand(text)).toBe(false));

  it("never takes one message for both a STOP and a START", () => {
    for (const text of ["stop", "start", "stop karo", "start karo", "messages stop karo", "messages start karo", "unsubscribe", "subscribe", "opt out", "opt in", "मैसेज बंद करो", "मैसेज शुरू करो"]) {
      expect([text, isOptOutCommand(text), isOptInCommand(text)].slice(1).filter(Boolean)).toHaveLength(1);
    }
  });
});

describe("the way back in after a STOP", () => {
  let repository: ReturnType<typeof createMemoryRepository>;
  let client: AutomationRunnerClient;
  let minute = 0;
  const connect = (status: "CONNECTED" | "EXPIRED") => repository.upsertConnection({
    workspaceId: WORKSPACE, igUserId: "ig_1", username: "shop", accessTokenEncrypted: sealSecret("token", TOKEN_KEY), status,
  });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-22T10:00:00.000Z") });
    minute = 0;
    resetAccountPauseStateForTests();
    repository = createMemoryRepository();
    await connect("CONNECTED");
    await repository.createAutomation(WORKSPACE, {
      name: "Any DM",
      definition: { version: 1, trigger: { type: "message", keywords: [], match: "any" }, conditions: [], actions: [{ type: "send_text", text: "Welcome!" }] },
      status: "ACTIVE",
    });
    let sent = 0;
    client = {
      sendPrivateReply: vi.fn(),
      sendDirectMessage: vi.fn(async () => ({ recipient_id: "person_1", message_id: `direct_${sent += 1}` })),
      replyToComment: vi.fn(),
      sendQuickReply: vi.fn(),
      getUserFollowStatus: vi.fn(),
      getMedia: vi.fn(),
    };
  });
  afterEach(() => {
    vi.useRealTimers();
    resetAccountPauseStateForTests();
  });

  /** One message from the person, a minute after the one before. */
  async function says(text: string, change: Partial<NormalizedEvent> = {}) {
    minute += 1;
    vi.setSystemTime(new Date(Date.parse("2026-12-22T10:00:00.000Z") + minute * 60_000));
    const before = vi.mocked(client.sendDirectMessage).mock.calls.length;
    const event: NormalizedEvent = { id: `event_${minute}`, accountId: "ig_1", type: "message.received", text, recipientId: "person_1", timestamp: Date.now(), ...change };
    const result = await processNormalizedEvent(event, repository, { client, tokenEncryptionKey: TOKEN_KEY });
    return { result, answers: vi.mocked(client.sendDirectMessage).mock.calls.slice(before).map(([, , message]) => (message as { text: string }).text) };
  }
  const contact = () => repository.getContact(WORKSPACE, "ig_1", "person_1");

  it.each(["START", "message phir se shuru karo", "मैसेज फिर से शुरू करो"])("lets somebody who writes %j back in, tells them, and answers them again", async (text) => {
    expect((await says("price")).answers).toEqual([withLine("Welcome!")]);
    expect((await says("STOP")).answers).toEqual([expect.stringContaining(STOPPED)]);
    expect((await says("price")).answers).toEqual([]);

    const back = await says(text);
    expect(back.result).toEqual({ matched: 1, sent: 1, skipped: 0, failed: 0 });
    expect(back.answers).toEqual([expect.stringContaining(BACK)]);
    expect(await contact()).toMatchObject({ suppressedAt: undefined, tags: [] });
    expect((await says("price")).answers).toEqual([withLine("Welcome!")]);

    // And out again, as often as they like.
    expect((await says("STOP")).answers).toEqual([expect.stringContaining(STOPPED)]);
    expect((await says("price")).answers).toEqual([]);
  });

  it("tells people about START when they stop", async () => {
    expect((await says("STOP")).answers[0]).toContain("Reply START if you change your mind");
  });

  it("is a word like any other for somebody who never opted out", async () => {
    expect((await says("START")).answers).toEqual([withLine("Welcome!")]);
  });

  it("also works when the contact was deleted after the STOP", async () => {
    await repository.recordMessagingOptOut({ workspaceId: WORKSPACE, instagramAccountId: "ig_1", igScopedUserId: "person_1", source: "contact_deleted", optedOutAt: "2026-12-01T10:00:00.000Z" });
    expect((await says("start")).answers).toEqual([expect.stringContaining(BACK)]);
    expect(await repository.findMessagingOptOut(WORKSPACE, "ig_1", "person_1")).toBeNull();
    expect((await contact())?.suppressedAt).toBeUndefined();
  });

  it("counts while the account waits to be connected again, though nobody is answered then", async () => {
    await says("STOP");
    await connect("EXPIRED");
    expect((await says("START")).answers).toEqual([]);
    expect((await contact())?.suppressedAt).toBeUndefined();
    await connect("CONNECTED");
    expect((await says("price")).answers).toEqual([withLine("Welcome!")]);
  });

  it("does not undo a STOP that was written after it", async () => {
    await says("STOP");
    const late = await says("START", { timestamp: Date.parse("2026-12-22T09:59:00.000Z") });
    expect(late.answers).toEqual([]);
    expect((await contact())?.suppressedAt).toBeTruthy();
  });

  it("does not undo a second STOP that was written after it", async () => {
    await says("STOP");
    minute += 1;
    // Told once is enough.
    expect((await says("STOP")).answers).toEqual([]);
    expect((await says("START", { timestamp: Date.parse("2026-12-22T10:02:00.000Z") })).answers).toEqual([]);
    expect((await says("price")).answers).toEqual([]);
    expect((await says("START")).answers).toEqual([expect.stringContaining(BACK)]);
  });

  it("does not count a comment", async () => {
    await says("STOP");
    expect((await says("START", { type: "comment.created", commentId: "comment_1", mediaId: "media_1" })).answers).toEqual([]);
    expect((await contact())?.suppressedAt).toBeTruthy();
  });

  /** The answer to START as the conversation shows it. */
  const kept = async () => (await repository.listOutboundDeliveriesForRecipient(WORKSPACE, "ig_1", "person_1", 10))
    .find(({ payload }) => String(payload.text).includes(BACK));

  it("keeps its answer in the conversation, without using up a message, and does not take the echo for a teammate's reply", async () => {
    await says("STOP");
    await says("START");
    expect(await kept()).toMatchObject({ state: "SENT", providerMessageId: "direct_2" });
    expect((await repository.getWorkspaceUsage(WORKSPACE, "2026-12-01")).deliveriesReserved).toBe(0);
    expect(await processManualReplyEcho({ messageId: "direct_2", accountId: "ig_1", recipientId: "person_1", timestamp: Date.now() }, repository)).toBe("automated");
    expect((await contact())?.automationsPausedUntil).toBeUndefined();
  });

  it.each([
    ["is refused", new MetaApiError("(#10) Not allowed", 400, true, false, 10), "FAILED"],
    ["gets no reply", new TypeError("fetch failed"), "UNKNOWN"],
  ])("stands when the answer to it %s, and the conversation says so", async (_, error, state) => {
    await says("STOP");
    vi.mocked(client.sendDirectMessage).mockRejectedValueOnce(error);
    await says("START");
    expect(await contact()).toMatchObject({ suppressedAt: undefined });
    expect(await kept()).toMatchObject({ state });
    expect((await says("price")).answers).toEqual([withLine("Welcome!")]);
  });

  it("stands without an answer while Meta has the account blocked", async () => {
    await says("STOP");
    await pauseAccountAfterBlock(repository, { channel: "instagram", accountId: "ig_1" });
    expect((await says("START")).answers).toEqual([]);
    expect((await contact())?.suppressedAt).toBeUndefined();
  });

  it("sends its answer once when the same message comes in twice", async () => {
    await says("STOP");
    const event = { id: "start_1", timestamp: Date.parse("2026-12-22T10:05:00.000Z") };
    expect((await says("START", event)).answers).toHaveLength(1);
    // Back in already, so the second time it is a word like any other.
    expect((await says("START", event)).answers).toEqual([withLine("Welcome!")]);
  });
});
