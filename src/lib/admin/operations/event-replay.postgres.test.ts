import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { FacebookNormalizedEvent } from "@/src/lib/facebook/types";
import { withoutLinkarLine } from "@/src/lib/automation/linkar-line";
import type { NormalizedEvent } from "@/src/lib/automation/types";
import type { ReplayedEvent } from "@/src/lib/automation/event-job";
import { createTestAutomation, createTestInstagramAccount, createTestWorkspace, TEST_DEFINITION } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const queue = vi.hoisted(() => ({ jobs: [] as unknown[], down: false }));
vi.mock("@/src/lib/queue", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/src/lib/queue")>(),
  enqueueWebhookEvents: async (events: unknown[]) => { if (queue.down) return 0; queue.jobs.push(...events); return events.length; },
  enqueueFacebookEvents: async (events: unknown[]) => { queue.jobs.push(...events); return events.length; },
}));
const url = testDatabaseUrl();

describe.skipIf(!url)("replaying an event Linkar handled before, on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { getRepository } = await import("@/src/lib/repository-provider");
  const { runEventJob } = await import("@/src/lib/automation/event-job");
  const { inboundEvent } = await import("@/src/lib/automation/incoming-event");
  const { processNormalizedEvent } = await import("@/src/lib/automation/runner");
  const { createInteractionPayload } = await import("@/src/lib/automation/postback");
  const { MetaApiError } = await import("@/src/lib/meta/client");
  const { FacebookApiError } = await import("@/src/lib/facebook/client");
  const { processNormalizedFacebookEvent } = await import("@/src/lib/facebook/runner");
  const { sealSecret } = await import("@/src/lib/security/secrets");
  const { executeAdminOperation } = await import("./service");
  const { createAdminOperationsRepository } = await import("./repository");

  const key = "ab".repeat(32);
  const secret = "s".repeat(48);
  const workspaceIds: string[] = [];
  let workspaceId = "";
  let account = "";
  let person = "";
  type Endpoint = "private" | "public" | "dm" | "page";
  /** What Meta answers to a send; no error means it accepts. */
  let refuse: (endpoint: Endpoint, text: string) => Error | undefined = () => undefined;
  let sent: string[] = [];
  let followStatus: () => boolean = () => true;
  /** Who wrote each comment: Meta names that person when it accepts a private reply. */
  const writers = new Map<string, string>();
  const refusal = (code = 100) => new MetaApiError("Meta refused the message", 400, true, false, code);
  const answer = (endpoint: Endpoint, text: string) => {
    const error = refuse(endpoint, text);
    if (error) throw error;
    sent.push(`${endpoint}: ${text}`);
    return `mid_${randomUUID()}`;
  };
  /** A direct message as it was written, without the line Linkar ends it with. */
  const textOf = (message: unknown) => withoutLinkarLine(typeof message === "string" ? message : (message as { text: string }).text);
  const client = {
    sendPrivateReply: async (_connection: unknown, commentId: string, message: unknown) => ({ recipient_id: writers.get(commentId), message_id: answer("private", textOf(message)) }),
    replyToComment: async (_connection: unknown, _comment: string, text: string) => ({ id: answer("public", text) }),
    sendDirectMessage: async (_connection: unknown, _to: string, message: unknown) => ({ message_id: answer("dm", textOf(message)) }),
    getUserFollowStatus: async () => ({ isUserFollowingBusiness: followStatus() }),
    getMedia: async (_connection: unknown, id: string) => ({ id, mediaType: "IMAGE", permalink: "https://www.instagram.com/p/x/", timestamp: "2026-12-01T00:00:00Z" }),
  } as never;

  /** The worker's own steps for one event. */
  const work = (job: NormalizedEvent & ReplayedEvent) => {
    const { linkarReplay, ...event } = job;
    return runEventJob({ id: event.id, linkarReplay }, getRepository(), (onEventStored) => processNormalizedEvent(event, getRepository(), {
      client, tokenEncryptionKey: key, interactionSecret: secret, campaignsEnabled: true, finalAttempt: true, onEventStored,
    }));
  };
  const comment = (input: Partial<NormalizedEvent> = {}): NormalizedEvent => {
    const id = `comment_${randomUUID()}`;
    writers.set(id, input.recipientId ?? person);
    return { id, commentId: id, accountId: account, type: "comment.created", text: "guide", mediaId: "post_1", recipientId: person, timestamp: Date.now(), ...input };
  };
  const message = (text: string, input: Partial<NormalizedEvent> = {}): NormalizedEvent => ({ id: `mid_in_${randomUUID()}`, accountId: account, type: "message.received", text, recipientId: person, timestamp: Date.now(), ...input });
  const stored = (event: { id: string }) => prisma.webhookEvent.findFirstOrThrow({ where: { workspaceId, providerEventId: event.id } });
  const detail = async (event: { id: string }) => (await createAdminOperationsRepository(prisma, secret).get("webhook", (await stored(event)).id))!;
  const replay = async (event: { id: string }) => {
    const row = await stored(event);
    return executeAdminOperation("webhook", row.id, { action: "reprocess", version: row.version, input: {} }, "owner");
  };
  const workReplay = async () => { for (const job of queue.jobs.splice(0)) await work(job as NormalizedEvent & ReplayedEvent); };
  const automation = (input: Parameters<typeof createTestAutomation>[2] = {}) => createTestAutomation(prisma, workspaceId, { instagramAccountId: account, ...input });
  const messageFlow = (keyword: string, texts: string[]) => ({ version: 1, trigger: { type: "message", match: "keyword", keywords: [keyword] }, conditions: [], actions: texts.map((text) => ({ type: "send_text", text })) });
  const campaign = {
    version: 2,
    trigger: { type: "comment", source: "any_media", match: "keyword", keywords: ["guide"], mediaIds: [], mediaSnapshots: [] },
    publicReplies: ["Check your messages!"],
    openingMessage: { text: "Want the guide?", optInButtonLabel: "Yes please" },
    followGate: { required: false, notFollowingMessage: "Follow us first", recheckButtonLabel: "I follow you" },
    delivery: { text: "Here it is", url: "https://example.com/guide" },
  };

  beforeEach(async () => {
    refuse = () => undefined; followStatus = () => true; sent = []; queue.jobs.length = 0; queue.down = false;
    workspaceId = await createTestWorkspace(prisma);
    workspaceIds.push(workspaceId);
    person = `person_${randomUUID()}`;
    account = (await createTestInstagramAccount(prisma, workspaceId, { accessTokenEncrypted: sealSecret("TOKEN", key) })).igUserId;
  });
  afterAll(async () => { await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } }); await prisma.$disconnect(); });

  it("sends the reply Meta refused the first time, once, and says what it did", async () => {
    await automation();
    const event = comment();
    refuse = (endpoint) => endpoint === "private" ? refusal() : undefined;
    await work(event);
    expect(await detail(event)).toMatchObject({
      status: "PROCESSED",
      steps: [{ automation: "Guide", step: "Reply", outcome: "FAILED", reason: "Meta refused the message" }],
      effects: { reprocess: { lines: ["Tried again: “Guide”, reply."] } },
    });

    refuse = () => undefined;
    await expect(replay(event)).resolves.toMatchObject({ triedAgain: 1, leftAlone: 0, message: expect.stringContaining("Tried again: “Guide”, reply.") });
    expect((await detail(event)).status).toBe("RECEIVED");
    await workReplay();
    expect(sent).toEqual(["private: Here is the guide"]);
    const handled = await detail(event);
    expect(handled).toMatchObject({ status: "PROCESSED", steps: [{ outcome: "SENT", reason: null }] });
    expect(Math.abs(Date.now() - Date.parse(String(handled.attributes.handledAt)))).toBeLessThan(60_000);

    await expect(replay(event)).rejects.toMatchObject({ status: 409, code: "already_answered", publicMessage: "“Guide” answered this event already, so nothing is sent again." });
    expect(queue.jobs).toEqual([]);
  });

  it("waits for the account to be connected again after an expired token", async () => {
    await automation();
    const event = comment();
    refuse = () => refusal(190);
    await work(event);
    refuse = () => undefined;
    expect((await detail(event)).effects).toEqual({ reprocess: { lines: ["The account this event came to is not connected. Reconnect it first, then replay."], refused: true } });
    await prisma.instagramConnection.updateMany({ where: { workspaceId }, data: { status: "CONNECTED" } });
    await replay(event);
    await workReplay();
    expect(sent).toEqual(["private: Here is the guide"]);
  });

  it("keeps the failure when the worker never gets to the replay", async () => {
    await automation();
    const event = comment();
    refuse = (endpoint) => endpoint === "private" ? refusal() : undefined;
    await work(event);
    await replay(event);
    expect(await detail(event)).toMatchObject({ steps: [{ outcome: "FAILED" }] });
    expect(await prisma.outboundDelivery.count({ where: { workspaceId, state: "FAILED" } })).toBe(1);
  });

  it("never sends again what may have arrived", async () => {
    await automation();
    const event = comment();
    refuse = () => new TypeError("fetch failed");
    await work(event);
    refuse = () => undefined;
    expect(await detail(event)).toMatchObject({ steps: [{ outcome: "UNKNOWN" }], effects: { reprocess: { refused: true } } });
    await expect(replay(event)).rejects.toMatchObject({ status: 409, code: "outcome_unknown" });
    expect(queue.jobs).toEqual([]);
  });

  it("repeats only the second of two messages when the first one arrived", async () => {
    await automation({ definition: messageFlow("price", ["It costs 499", "Order here"]) });
    const event = message("price");
    refuse = (_endpoint, text) => text === "Order here" ? refusal() : undefined;
    await work(event);
    expect(sent).toEqual(["dm: It costs 499"]);
    refuse = () => undefined;
    await replay(event);
    await workReplay();
    expect(sent).toEqual(["dm: It costs 499", "dm: Order here"]);
  });

  it("repeats a welcome Meta refused, once", async () => {
    await automation({ name: "Welcome", definition: { version: 1, trigger: { type: "first_contact" }, conditions: [], actions: [{ type: "send_text", text: "Nice to meet you" }] } });
    const event = message("hello");
    refuse = () => refusal();
    await work(event);
    refuse = () => undefined;
    expect((await detail(event)).steps).toEqual([{ automation: "Welcome", step: "Reply", outcome: "FAILED", reason: "Meta refused the message" }]);
    await expect(replay(event)).resolves.toMatchObject({ message: expect.stringContaining("Tried again: “Welcome”, reply.") });
    await workReplay();
    expect(sent).toEqual(["dm: Nice to meet you"]);
    expect((await detail(event)).steps).toEqual([expect.objectContaining({ outcome: "SENT" })]);
    // It greets, it does not answer: another automation may still answer, but nobody is greeted twice.
    await replay(event);
    await workReplay();
    expect(sent).toHaveLength(1);
  });

  it("repeats a campaign's first message without posting its public reply twice", async () => {
    await automation({ name: "Guide campaign", definition: campaign });
    const event = comment();
    refuse = (endpoint) => endpoint === "private" ? refusal() : undefined;
    await work(event);
    expect(sent).toEqual(["public: Check your messages!"]);
    refuse = () => undefined;
    await expect(replay(event)).resolves.toMatchObject({ message: expect.stringContaining("Tried again: “Guide campaign”, first message. Left alone, already sent: “Guide campaign”, public reply.") });
    await workReplay();
    expect(sent).toEqual(["public: Check your messages!", "private: Want the guide?"]);
    expect(await prisma.automationParticipant.findFirstOrThrow({ where: { workspaceId } })).toMatchObject({ state: "OPENING_SENT", openingStatus: "SENT", openingError: null });
  });

  it("does not write to a person again who got the campaign's message for another comment", async () => {
    await automation({ name: "Guide campaign", definition: { ...campaign, publicReplies: [] } });
    const first = comment();
    refuse = () => refusal();
    await work(first);
    const second = comment();
    await work(second);
    // The turn is with the newer comment now, also while that one has failed too.
    await expect(replay(first)).rejects.toMatchObject({ status: 409, code: "answered_elsewhere", publicMessage: "“Guide campaign” writes to each person once, and this person has commented again since. Replay that comment instead." });
    refuse = () => undefined;
    await replay(second);
    await workReplay();
    expect(sent).toEqual(["private: Want the guide?"]);
    await expect(replay(first)).rejects.toMatchObject({ code: "answered_elsewhere", publicMessage: "“Guide campaign” writes to each person once, and this person has its message already, for another comment." });
    expect((await detail(first)).steps).toEqual([expect.objectContaining({ step: "First message", outcome: "FAILED", reason: "Meta refused the message" })]);
    expect(sent).toHaveLength(1);
  });

  it("leaves a comment that waited alone once a newer one got the message", async () => {
    const row = await automation({ name: "Guide campaign", definition: { ...campaign, publicReplies: [], dailySendLimit: 1 } });
    await work(comment({ recipientId: `person_${randomUUID()}` }));
    const waited = comment();
    await work(waited);
    await prisma.automation.update({ where: { id: row.id }, data: { definition: { ...campaign, publicReplies: [], dailySendLimit: 5 } } });
    await work(comment());
    expect(sent.splice(0)).toEqual(["private: Want the guide?", "private: Want the guide?"]);
    await expect(replay(waited)).rejects.toMatchObject({ code: "answered_elsewhere" });
    expect(queue.jobs).toEqual([]);
  });

  it("answers every comment again where the campaign is set to do so", async () => {
    await automation({ name: "Guide campaign", definition: { ...campaign, publicReplies: [], trigger: { ...campaign.trigger, replyOncePerUser: false } } });
    const first = comment();
    refuse = () => refusal();
    await work(first);
    refuse = () => undefined;
    await work(comment());
    await replay(first);
    await workReplay();
    expect(sent).toEqual(["private: Want the guide?", "private: Want the guide?"]);
  });

  it("answers a tap on an old button that Linkar let pass", async () => {
    await automation({ name: "Guide campaign", definition: campaign });
    await work(comment());
    const participant = await prisma.automationParticipant.findFirstOrThrow({ where: { workspaceId } });
    await prisma.automationParticipant.update({ where: { id: participant.id }, data: { state: "EXPIRED", finalDeliveryError: "Messaging window expired" } });
    const tap = message("Yes please", { type: "postback.received", interactionPayload: createInteractionPayload({ participantId: participant.id, action: "opt_in" }, secret) });
    // Stored and left at that, as before old buttons were answered.
    await getRepository().recordInboundEvent(inboundEvent(tap, Date.now()));
    expect(sent.splice(0)).toHaveLength(2);
    await replay(tap);
    await workReplay();
    expect(sent).toEqual(["dm: Here it is"]);
    await expect(replay(tap)).rejects.toMatchObject({ code: "already_answered" });
  });

  it("answers a tap on a first message that Meta never confirmed", async () => {
    await automation({ name: "Guide campaign", definition: campaign });
    refuse = (endpoint) => endpoint === "private" ? new MetaApiError("Meta request timed out", 0, false) : undefined;
    await work(comment());
    refuse = () => undefined;
    const participant = await prisma.automationParticipant.findFirstOrThrow({ where: { workspaceId } });
    expect(participant).toMatchObject({ state: "FAILED", openingStatus: "FAILED", igScopedUserId: null });
    const tap = message("Yes please", { type: "postback.received", interactionPayload: createInteractionPayload({ participantId: participant.id, action: "opt_in" }, secret) });
    // Stored and left at that, as before the tap itself counted.
    await getRepository().recordInboundEvent(inboundEvent(tap, Date.now()));
    sent = [];
    await replay(tap);
    await workReplay();
    expect(sent).toEqual(["dm: Here it is"]);
    await expect(replay(tap)).rejects.toMatchObject({ code: "already_answered" });
  });

  it("finishes a tap that a stopped worker left half-way, but not while it may still be running", async () => {
    await automation({ name: "Guide campaign", definition: { ...campaign, publicReplies: [] } });
    await work(comment());
    const participant = await prisma.automationParticipant.findFirstOrThrow({ where: { workspaceId } });
    const tap = message("Yes please", { type: "postback.received", interactionPayload: createInteractionPayload({ participantId: participant.id, action: "opt_in" }, secret) });
    await getRepository().recordInboundEvent(inboundEvent(tap, Date.now()));
    await prisma.automationParticipant.update({ where: { id: participant.id }, data: { state: "OPTED_IN" } });
    const claimed = await prisma.automationExecution.create({ data: { id: randomUUID(), workspaceId, automationId: participant.automationId, externalEventId: tap.id, dedupeKey: `campaign:${participant.id}:direct_delivery:opt_in`, status: "PROCESSING" } });
    await expect(replay(tap)).rejects.toMatchObject({ code: "event_in_progress" });

    await prisma.automationExecution.update({ where: { id: claimed.id }, data: { status: "FAILED", reason: "Interrupted before sending" } });
    expect((await detail(tap)).steps).toEqual([{ automation: "Guide campaign", step: "Message with the link", outcome: "FAILED", reason: "Interrupted before sending" }]);
    sent = [];
    await replay(tap);
    await workReplay();
    expect(sent).toEqual(["dm: Here it is"]);
  });

  it("repeats the message with the link after a tap", async () => {
    await automation({ name: "Guide campaign", definition: campaign });
    await work(comment());
    const participant = await prisma.automationParticipant.findFirstOrThrow({ where: { workspaceId } });
    const tap = message("Yes please", { type: "postback.received", interactionPayload: createInteractionPayload({ participantId: participant.id, action: "opt_in" }, secret) });
    refuse = () => refusal();
    await work(tap);
    expect((await detail(tap)).steps).toEqual([expect.objectContaining({ step: "Message with the link", outcome: "FAILED" })]);
    refuse = () => undefined;
    sent = [];
    await replay(tap);
    await workReplay();
    expect(sent).toEqual(["dm: Here it is"]);
    await expect(replay(tap)).rejects.toMatchObject({ code: "already_answered" });
    expect(await prisma.automationParticipant.findUniqueOrThrow({ where: { id: participant.id } })).toMatchObject({ state: "LINK_SENT", finalDeliveryStatus: "SENT" });
  });

  it("posts only the public reply when the campaign's first message arrived", async () => {
    await automation({ name: "Guide campaign", definition: campaign });
    const event = comment();
    refuse = (endpoint) => endpoint === "public" ? refusal() : undefined;
    await work(event);
    refuse = () => undefined;
    expect(sent.splice(0)).toEqual(["private: Want the guide?"]);
    await replay(event);
    await workReplay();
    expect(sent).toEqual(["public: Check your messages!"]);
    expect(await prisma.automationParticipant.findFirstOrThrow({ where: { workspaceId } })).toMatchObject({ state: "OPENING_SENT", publicReplyStatus: "SENT" });
  });

  it("asks again whether the person follows, when Meta did not say", async () => {
    await automation({ name: "Guide campaign", definition: { ...campaign, followGate: { ...campaign.followGate, required: true } } });
    await work(comment());
    const participant = await prisma.automationParticipant.findFirstOrThrow({ where: { workspaceId } });
    const tap = message("Yes please", { type: "postback.received", interactionPayload: createInteractionPayload({ participantId: participant.id, action: "opt_in" }, secret) });
    followStatus = () => { throw refusal(); };
    await work(tap);
    expect((await detail(tap)).steps).toEqual([expect.objectContaining({ step: "Follower check", outcome: "FAILED", reason: "Follower verification failed" })]);
    sent = [];

    // The person does not follow yet: the campaign asks them to, once.
    followStatus = () => false;
    await replay(tap);
    await workReplay();
    expect(sent.splice(0)).toEqual(["dm: Follow us first"]);
    await expect(replay(tap)).rejects.toMatchObject({ code: "already_answered" });

    // They follow and tap again, and that message is refused.
    const again = message("I follow you", { type: "postback.received", timestamp: Date.now() + 60_000, interactionPayload: createInteractionPayload({ participantId: participant.id, action: "recheck" }, secret) });
    followStatus = () => true;
    refuse = () => refusal();
    await work(again);
    refuse = () => undefined;
    await replay(again);
    await workReplay();
    expect(sent.splice(0)).toEqual(["dm: Here it is"]);

    // The first button is over: a tap on it that was never answered stays so.
    const late = message("Yes please", { type: "postback.received", interactionPayload: tap.interactionPayload });
    await work(late);
    await expect(replay(late)).rejects.toMatchObject({ code: "conversation_over" });
    expect(sent).toEqual([]);
  });

  it("sends the next day what a full day held back, also after the conversation was swept", async () => {
    await automation({ name: "Guide campaign", definition: { ...campaign, dailySendLimit: 1, publicReplies: [] } });
    const first = comment({ recipientId: `person_${randomUUID()}` });
    const event = comment();
    await work(first);
    await work(event);
    expect(sent.splice(0)).toEqual(["private: Want the guide?"]);
    expect((await detail(event)).steps).toEqual([expect.objectContaining({ step: "First message", outcome: "FAILED", reason: "This automation reached its limit for the day" })]);
    const participant = await prisma.automationParticipant.findFirstOrThrow({ where: { workspaceId, sourceCommentId: event.commentId } });
    const yesterday = new Date(Date.now() - 25 * 3_600_000);
    await prisma.$executeRaw`UPDATE "AutomationParticipant" SET "createdAt" = ${yesterday}, "updatedAt" = ${yesterday} WHERE "id" = ${participant.id}`;
    await getRepository().expireStaleParticipants(new Date().toISOString(), "Messaging window expired");
    await prisma.automation.updateMany({ where: { workspaceId }, data: { definition: { ...campaign, dailySendLimit: 5, publicReplies: [] } } });

    await replay(event);
    await workReplay();
    expect(sent).toEqual(["private: Want the guide?"]);
    // Nobody tapped yet, so the customer's numbers must not say so.
    expect(await prisma.automationParticipant.findUniqueOrThrow({ where: { id: participant.id } })).toMatchObject({ state: "OPENING_SENT", finalDeliveryError: null, messagingWindowExpiresAt: null });
    // The button works, although the comment is more than a day old, and they have a day to tap it.
    await getRepository().expireStaleParticipants(new Date().toISOString(), "Messaging window expired");
    expect(await prisma.automationParticipant.findUniqueOrThrow({ where: { id: participant.id } })).toMatchObject({ state: "OPENING_SENT" });
    await work(message("Yes please", { type: "postback.received", interactionPayload: createInteractionPayload({ participantId: participant.id, action: "opt_in" }, secret) }));
    expect(sent.at(-1)).toBe("dm: Here it is");
  });

  it("sends once when the worker takes the same replay twice", async () => {
    await automation();
    const event = comment();
    refuse = () => refusal();
    await work(event);
    refuse = () => undefined;
    await replay(event);
    const [job] = queue.jobs.splice(0) as Array<NormalizedEvent & ReplayedEvent>;
    await work(job);
    await work(job);
    expect(sent).toEqual(["private: Here is the guide"]);
  });

  it("gives an automation its turn that was switched on after the event", async () => {
    const other = await automation({ definition: { ...TEST_DEFINITION, trigger: { ...TEST_DEFINITION.trigger, keywords: ["price"] } } });
    const event = comment();
    await work(event);
    expect(sent).toEqual([]);
    expect(await detail(event)).toMatchObject({ status: "PROCESSED", effects: { reprocess: { lines: ["No automation has answered this event. The ones that are on now get their turn."] } } });
    // The keyword is put right and the comment is replayed.
    await prisma.automation.update({ where: { id: other.id }, data: { definition: TEST_DEFINITION } });
    await replay(event);
    await workReplay();
    expect(sent).toEqual(["private: Here is the guide"]);
  });

  it("does not add a second answer when another automation has answered", async () => {
    await automation({ name: "First", definition: messageFlow("price", ["It costs 499"]) });
    const failed = await automation({ name: "Second", definition: messageFlow("price", ["Order here"]) });
    const event = message("price");
    await work(event);
    // As left behind when both used to answer the same message.
    await prisma.automationExecution.deleteMany({ where: { workspaceId, automationId: failed.id } });
    await prisma.outboundDelivery.deleteMany({ where: { workspaceId, automationId: failed.id } });
    await prisma.automationExecution.create({ data: { id: randomUUID(), workspaceId, automationId: failed.id, externalEventId: event.id, dedupeKey: `${failed.id}:${event.id}`, status: "FAILED", reason: "Session has expired" } });
    await expect(replay(event)).rejects.toMatchObject({ code: "already_answered", publicMessage: expect.stringContaining("“First”") });
  });

  it("says why nothing would happen, instead of done", async () => {
    const row = await automation();
    const event = comment();
    refuse = (endpoint) => endpoint === "private" ? refusal() : undefined;
    await work(event);
    const refusedWith = async (code: string) => { await expect(replay(event)).rejects.toMatchObject({ status: 409, code, publicMessage: expect.any(String) }); };

    await prisma.automation.update({ where: { id: row.id }, data: { status: "PAUSED" } });
    await refusedWith("automation_off");
    await prisma.automation.update({ where: { id: row.id }, data: { status: "ACTIVE" } });
    await prisma.instagramConnection.updateMany({ where: { workspaceId }, data: { status: "EXPIRED" } });
    await refusedWith("account_not_connected");
    await prisma.instagramConnection.updateMany({ where: { workspaceId }, data: { status: "CONNECTED", planLimitedAt: new Date() } });
    await refusedWith("account_over_limit");
    await prisma.instagramConnection.updateMany({ where: { workspaceId }, data: { planLimitedAt: null } });
    const contact = { workspaceId, instagramAccountId: account, igScopedUserId: person };
    await prisma.automationContact.create({ data: { id: `contact_${randomUUID()}`, ...contact, suppressedAt: new Date() } });
    await refusedWith("contact_opted_out");
    await prisma.automationContact.updateMany({ where: contact, data: { suppressedAt: null, automationsPausedUntil: new Date(Date.now() + 3_600_000) } });
    await refusedWith("conversation_paused");
    await prisma.automationContact.updateMany({ where: contact, data: { automationsPausedUntil: null } });
    // Said STOP before the contact was deleted.
    await prisma.messagingOptOut.create({ data: { id: `optout_${randomUUID()}`, ...contact, source: "contact_deleted", optedOutAt: new Date() } });
    await refusedWith("contact_opted_out");
    await prisma.messagingOptOut.deleteMany({ where: contact });
    const { payload } = await stored(event);
    await prisma.webhookEvent.updateMany({ where: { workspaceId }, data: { payload: { ...(payload as object), timestamp: Date.now() - 8 * 24 * 3_600_000 } } });
    await refusedWith("reply_window_closed");
    // Nothing of that counted as a replay.
    expect(await stored(event)).toMatchObject({ adminReprocessCount: 0, version: 1 });
  });

  it("never replays a request to stop, a summary, or an event for the fourth time", async () => {
    const stop = message("STOP");
    await work(stop);
    await prisma.automationContact.updateMany({ where: { workspaceId }, data: { suppressedAt: null } });
    await prisma.messagingOptOut.deleteMany({ where: { workspaceId } });
    await expect(replay(stop)).rejects.toMatchObject({ code: "contact_opted_out" });

    const old = message("price");
    await prisma.webhookEvent.create({ data: { id: `wevent_${randomUUID()}`, workspaceId, providerEventId: old.id, eventType: old.type, payload: { accountId: account, text: "price" } } });
    await expect(replay(old)).rejects.toMatchObject({ code: "webhook_payload_incomplete" });

    const event = comment();
    await work(event);
    await prisma.webhookEvent.updateMany({ where: { workspaceId, providerEventId: event.id }, data: { adminReprocessCount: 3 } });
    await expect(replay(event)).rejects.toMatchObject({ code: "reprocess_limit_reached", publicMessage: "This event was replayed 3 times already." });
    expect((await detail(event)).allowedActions).toEqual([]);
  });

  it("puts everything back when the queue takes nothing", async () => {
    await automation();
    const event = comment();
    refuse = () => refusal();
    await work(event);
    const before = await stored(event);
    queue.down = true;
    await expect(replay(event)).rejects.toMatchObject({ status: 503, code: "retry_queue_unavailable" });
    expect(await stored(event)).toMatchObject({ adminReprocessCount: 0, processedAt: before.processedAt, version: before.version + 2 });
  });

  it("repeats a refused reply under a Facebook comment", async () => {
    const pageId = `page_${randomUUID()}`;
    await prisma.facebookPageConnection.create({ data: { id: randomUUID(), workspaceId, pageId, pageName: "Acme", accessTokenEncrypted: sealSecret("TOKEN", key), status: "CONNECTED" } });
    await createTestAutomation(prisma, workspaceId, { provider: "FACEBOOK", facebookPageId: pageId, });
    const event: FacebookNormalizedEvent = { id: `fb_${randomUUID()}`, pageId, postId: "post_1", commentId: `c_${randomUUID()}`, text: "guide", senderId: person, senderName: "Asha", timestamp: Date.now() };
    const workFacebook = (job: FacebookNormalizedEvent & ReplayedEvent) => {
      const { linkarReplay, ...plain } = job;
      return runEventJob({ id: plain.id, linkarReplay }, getRepository(), (onEventStored) => processNormalizedFacebookEvent(plain, getRepository(), {
        client: { postCommentReply: async (_connection: unknown, _id: string, text: string) => ({ id: answer("page", text) }) } as never, tokenEncryptionKey: key, onEventStored,
      }));
    };
    refuse = () => new FacebookApiError("Permissions error", 403, true, false);
    await workFacebook(event);
    expect(await detail(event)).toMatchObject({ status: "PROCESSED", steps: [{ outcome: "FAILED" }] });
    refuse = () => undefined;
    await replay(event);
    for (const job of queue.jobs.splice(0)) await workFacebook(job as FacebookNormalizedEvent & ReplayedEvent);
    expect(sent).toEqual(["page: Here is the guide"]);
  });
});
