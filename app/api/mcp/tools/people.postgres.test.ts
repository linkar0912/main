import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { FlowDefinition, NormalizedEvent } from "@/src/lib/automation/types";
import { createTestInstagramAccount } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";
import { workspaceKeyBench } from "@/src/test/workspace-key";

// From a key to the database and back: the real address, the app's own routes
// and a real Postgres. Only Instagram is a stand-in.

const instagram = vi.hoisted(() => ({ send: vi.fn(), profile: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/meta/profile-picture", () => ({
  loadProfilePictureUrl: async () => null,
  peekProfilePictureUrl: () => null,
  clearProfilePictureCache: () => undefined,
}));
vi.mock("@/src/lib/meta/client", async (original) => ({
  ...await original<typeof import("@/src/lib/meta/client")>(),
  MetaClient: class { sendDirectMessage = instagram.send; getUserProfile = instagram.profile; },
}));

const url = testDatabaseUrl();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe.skipIf(!url)("people, from a key to the database", async () => {
  if (!url) return;
  process.env.META_TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
  const { prisma, ownerKey, memberKey, mint, call, cleanUp } = await workspaceKeyBench();
  const { getRepository } = await import("@/src/lib/repository-provider");
  const { sealSecret } = await import("@/src/lib/security/secrets");
  const { MetaApiError } = await import("@/src/lib/meta/client");
  const { META_ERROR_REASONS } = await import("@/src/lib/meta/errors");
  const repository = getRepository();

  const connect = (workspaceId: string, username = "corner.cafe") => createTestInstagramAccount(prisma, workspaceId, {
    igUserId: `ig_${randomUUID()}`, username, accessTokenEncrypted: sealSecret("token", process.env.META_TOKEN_ENCRYPTION_KEY!),
  });

  /** A person writes to an account. Without a name they are somebody new. */
  async function writes(workspaceId: string, account: string, text: string, { person = `person_${randomUUID()}`, at = Date.now(), username }: { person?: string; at?: number; username?: string } = {}) {
    const iso = new Date(at).toISOString();
    await repository.touchContact(workspaceId, account, person, iso);
    await repository.recordWebhookEvent(workspaceId, {
      providerEventId: randomUUID(), eventType: "message.received", receivedAt: iso,
      payload: { accountId: account, recipientId: person, text, timestamp: at },
    });
    if (username) await repository.rememberContactUsernames(workspaceId, [{ instagramAccountId: account, igScopedUserId: person, username }]);
    const { id } = await prisma.automationContact.findFirstOrThrow({ where: { workspaceId, instagramAccountId: account, igScopedUserId: person }, select: { id: true } });
    return { contactId: id, person, again: (more: string, later = Date.now()) => writes(workspaceId, account, more, { person, at: later }) };
  }

  /** A workspace with one account, an owner's key and somebody who wrote a minute ago. */
  async function shop(text = "Is the blue kurta back?") {
    const { id, owner, token } = await ownerKey();
    const account = (await connect(id)).igUserId;
    const asha = await writes(id, account, text, { at: Date.now() - MINUTE, username: "asha" });
    return { id, owner, token, account, asha, reply: (input: Record<string, unknown> = {}) => call(token, "reply_to_conversation", { contactId: asha.contactId, text: "Yes, it is back", ...input }) };
  }

  /** As if a reply had gone out that much earlier. */
  const age = (messageId: string, ms: number) => prisma.outboundDelivery.update({ where: { id: messageId }, data: { createdAt: new Date(Date.now() - ms), sentAt: new Date(Date.now() - ms) } });

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    instagram.send.mockReset().mockImplementation(async () => ({ message_id: `mid_${randomUUID()}` }));
    instagram.profile.mockReset().mockResolvedValue({});
  });
  afterAll(cleanUp);

  describe("the inbox", () => {
    it("shows who waits for an answer, until when a reply is possible, and what the team noted", async () => {
      const { id, owner, token, account } = await shop();
      const mate = await memberKey(id);
      const now = Date.now();
      const ravi = await writes(id, account, "Do you ship to Pune?", { at: now - 30 * HOUR, username: "ravi" });
      const stopped = await writes(id, account, "STOP", { at: now - 2 * HOUR, username: "meera" });
      await repository.suppressContact(id, account, stopped.person, new Date(now - 2 * HOUR).toISOString());
      await prisma.automationContact.update({ where: { id: ravi.contactId }, data: { assigneeUserId: mate.person.userId, inboxFavorite: true, tags: ["pune"], leadStatus: "QUALIFIED", inboxStatus: "CLOSED" } });

      const { value, isError } = await call(token, "list_conversations");
      expect(isError).toBe(false);
      expect(value.conversations.map((one: { username: string }) => one.username)).toEqual(["asha", "meera", "ravi"]);
      const [first, second, third] = value.conversations;
      expect(first).toMatchObject({ theirLastMessage: "Is the blue kurta back?", waitingForAnswer: true, unread: true, status: "open", canReply: true, stage: "new" });
      expect(Date.parse(first.replyUntil)).toBe(Date.parse(first.theirLastMessageAt) + 24 * HOUR);
      expect(first).not.toHaveProperty("owner");
      expect(second).toMatchObject({ canReply: false, cannotReplyBecause: "opted_out", optedOut: true });
      expect(third).toMatchObject({ canReply: false, cannotReplyBecause: "no_message_from_them_in_24_hours", status: "closed", waitingForAnswer: false, owner: mate.person.email, starred: true, tags: ["pune"], stage: "qualified" });
      expect(value.untrustedText.fields).toEqual(expect.arrayContaining(["conversations[].theirLastMessage", "conversations[].username"]));
      expect(value).not.toHaveProperty("cursor");

      const names = async (input: Record<string, unknown>) => (await call(token, "list_conversations", input)).value.conversations.map((one: { username: string }) => one.username);
      expect(await names({ status: "closed" })).toEqual(["ravi"]);
      expect(await names({ tag: "pune", starred: true })).toEqual(["ravi"]);
      expect(await names({ search: "@mee" })).toEqual(["meera"]);
      expect(await names({ assigned: "me" })).toEqual([]);
      expect(await names({ assigned: "nobody", sort: "oldest" })).toEqual(["meera", "asha"]);
      await call(token, "update_conversation", { contactId: ravi.contactId, assignTo: "me" });
      expect(await names({ assigned: "me" })).toEqual(["ravi"]);
      expect((await call(token, "list_conversations", { status: "closed" })).value.conversations[0].owner).toBe(owner.email);

      const page = await call(token, "list_conversations", { limit: 2 });
      expect(page.value.conversations).toHaveLength(2);
      expect((await call(token, "list_conversations", { limit: 2, cursor: page.value.cursor })).value.conversations.map((one: { username: string }) => one.username)).toEqual(["ravi"]);
    });

    it("names the Instagram account of each conversation once there are several", async () => {
      const { id, token, account } = await shop();
      const second = (await connect(id, "corner.bakery")).igUserId;
      await writes(id, second, "Hello", { username: "ravi" });
      const { value } = await call(token, "list_conversations");
      expect(value.instagramAccounts).toEqual(expect.arrayContaining([{ instagramAccountId: account, username: "corner.cafe" }, { instagramAccountId: second, username: "corner.bakery" }]));
      expect(value.conversations.map((one: Record<string, unknown>) => [one.username, one.instagramAccountId])).toEqual([["ravi", second], ["asha", account]]);
      expect((await call(token, "list_conversations", { instagramAccountId: second })).value.conversations).toHaveLength(1);
    });

    it("reads a long conversation in pages, and leaves it unread", async () => {
      const { id, account, token, asha } = await shop("Message 0");
      const start = Date.now() - HOUR;
      for (let number = 1; number <= 24; number += 1) await asha.again(`Message ${number}`, start + number * 1_000);
      const read = (input: Record<string, unknown> = {}) => call(token, "read_conversation", { contactId: asha.contactId, limit: 10, ...input });
      const pages = [(await read()).value];
      while (pages.at(-1)!.cursor) pages.push((await read({ cursor: pages.at(-1)!.cursor })).value);
      expect(pages.map((page) => page.messages.length)).toEqual([10, 10, 5]);
      const texts = pages.reverse().flatMap((page) => page.messages.map((message: { text: string }) => message.text));
      // The first one was written last, a minute ago.
      expect(texts).toEqual([...Array.from({ length: 24 }, (_none, index) => `Message ${index + 1}`), "Message 0"]);
      expect(pages[0]).toMatchObject({ message: expect.stringContaining("still marked as unread"), conversation: { contactId: asha.contactId, unread: true, canReply: true }, messages: expect.arrayContaining([expect.objectContaining({ from: "them", messageId: expect.any(String) })]) });
      expect((await prisma.automationContact.findUniqueOrThrow({ where: { id: asha.contactId } })).inboxLastReadAt).toBeNull();

      expect((await call(token, "update_conversation", { contactId: asha.contactId, markRead: true })).value).toMatchObject({ username: "asha", changed: { unread: false } });
      const after = await read();
      expect(after.value.conversation).toMatchObject({ unread: false, waitingForAnswer: true });
      expect(after.value).not.toHaveProperty("message");
      expect(account).toBeTruthy();
      expect(id).toBeTruthy();
    });
  });

  describe("a reply", () => {
    /** Of several calls at once one sends. The others say so, or that it is on its way, and all name the same message. */
    const areAboutOneMessage = (answers: { value: Record<string, any> }[]) => {
      const ids = answers.flatMap(({ value }) => value.sent === true ? [value.messageId] : value.alreadySent ? [value.alreadySent.messageId] : []);
      expect(answers.some(({ value }) => value.sent === true)).toBe(true);
      expect(new Set(ids).size).toBe(1);
      for (const { value } of answers) expect(value.sent === true || value.sent === "on_its_way" || Boolean(value.alreadySent)).toBe(true);
    };

    it("goes out once, however often the same call comes", async () => {
      const { reply, asha, token, owner } = await shop();
      const first = await reply();
      expect(first).toMatchObject({ isError: false, value: { sent: true, username: "asha", contactId: asha.contactId, messageId: expect.any(String), message: expect.stringContaining("Automations stay silent for this person until") } });
      expect(instagram.send).toHaveBeenCalledTimes(1);
      expect(instagram.send.mock.calls[0].slice(1)).toEqual([asha.person, { type: "text", text: "Yes, it is back" }]);

      for (const text of ["Yes, it is back", "  yes,  it is back "]) {
        expect(await reply({ text })).toMatchObject({ isError: false, value: { sent: false, message: expect.stringContaining("Nothing was sent now"), alreadySent: { messageId: first.value.messageId, status: "sent" } } });
      }
      expect(instagram.send).toHaveBeenCalledTimes(1);

      const { value } = await call(token, "read_conversation", { contactId: asha.contactId });
      expect(value.messages).toMatchObject([{ from: "them" }, { from: "team", text: "Yes, it is back", messageId: first.value.messageId }]);
      expect(value.conversation).toMatchObject({ waitingForAnswer: false, automationsPaused: { because: "reply_by_hand", by: owner.email, until: expect.any(String) } });
      // Other words are another reply.
      expect((await reply({ text: "In every size" })).value.sent).toBe(true);
      expect(instagram.send).toHaveBeenCalledTimes(2);
    });

    it("goes out once when it is asked for twice at the same moment", async () => {
      const { reply } = await shop();
      instagram.send.mockImplementation(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return { message_id: `mid_${randomUUID()}` }; });
      const answers = await Promise.all([reply(), reply(), reply()]);
      expect(instagram.send).toHaveBeenCalledTimes(1);
      areAboutOneMessage(answers);
    });

    it("holds the same words back for some minutes after the person wrote again, then lets them go", async () => {
      const { reply, asha } = await shop();
      const first = await reply();
      await asha.again("Hello?");
      expect(await reply()).toMatchObject({ isError: false, value: { sent: false, alreadySent: { messageId: first.value.messageId } } });
      expect(instagram.send).toHaveBeenCalledTimes(1);

      await age(first.value.messageId, 11 * MINUTE);
      const second = await reply();
      expect(second.value).toMatchObject({ sent: true });
      expect(second.value.messageId).not.toBe(first.value.messageId);
      expect(await reply()).toMatchObject({ value: { sent: false, alreadySent: { messageId: second.value.messageId } } });
      expect(instagram.send).toHaveBeenCalledTimes(2);
    });

    it("holds the same words back for as long as the person has not written again", async () => {
      const { reply } = await shop();
      const first = await reply();
      await age(first.value.messageId, 30_000);
      await prisma.webhookEvent.updateMany({ data: { receivedAt: new Date(Date.now() - 5 * HOUR) }, where: { payload: { path: ["text"], equals: "Is the blue kurta back?" } } });
      await age(first.value.messageId, 4 * HOUR);
      expect(await reply()).toMatchObject({ value: { sent: false, alreadySent: { messageId: first.value.messageId } } });
      expect(instagram.send).toHaveBeenCalledTimes(1);
    });

    it("goes out again on purpose with repeatOf, and only once for that too", async () => {
      const { reply } = await shop();
      const first = await reply();
      expect(await reply({ repeatOf: "delivery_of_somebody_else" })).toMatchObject({ value: { sent: false, alreadySent: { messageId: first.value.messageId } } });
      const second = await reply({ repeatOf: first.value.messageId });
      expect(second.value).toMatchObject({ sent: true });
      expect(second.value.messageId).not.toBe(first.value.messageId);
      expect(await reply({ repeatOf: first.value.messageId })).toMatchObject({ value: { sent: false, alreadySent: { messageId: second.value.messageId } } });
      expect(instagram.send).toHaveBeenCalledTimes(2);

      // Two calls at once for the same repeat are one repeat.
      areAboutOneMessage(await Promise.all([reply({ repeatOf: second.value.messageId }), reply({ repeatOf: second.value.messageId })]));
      expect(instagram.send).toHaveBeenCalledTimes(3);
    });

    it("is not tried again when Instagram may have received it", async () => {
      const { reply, asha, token } = await shop();
      instagram.send.mockRejectedValueOnce(new MetaApiError("Meta API request failed", 0));
      expect(await reply()).toMatchObject({ isError: true, value: { sent: "may_have_arrived", message: expect.stringContaining("may have arrived") } });
      const again = await reply();
      expect(again).toMatchObject({ isError: false, value: { sent: false, message: expect.stringContaining("may have arrived"), alreadySent: { status: "may_have_arrived" } } });
      await asha.again("Hello?");
      expect((await reply()).value.sent).toBe(false);
      expect(instagram.send).toHaveBeenCalledTimes(1);
      expect((await call(token, "read_conversation", { contactId: asha.contactId })).value.messages[1]).toMatchObject({ from: "team", status: "may_have_arrived" });

      // Only when the user says so.
      expect((await reply({ repeatOf: again.value.alreadySent.messageId })).value).toMatchObject({ sent: true });
      expect((await reply({ repeatOf: again.value.alreadySent.messageId })).value).toMatchObject({ sent: false });
      expect(instagram.send).toHaveBeenCalledTimes(2);
    });

    it("can be tried again once Instagram refused it, and then stands in the conversation once", async () => {
      const { id, reply, asha, token } = await shop();
      instagram.send.mockRejectedValueOnce(new MetaApiError(META_ERROR_REASONS.tokenExpired, 400, true, false, 190));
      expect(await reply()).toMatchObject({ isError: true, value: { sent: false, status: 502, message: META_ERROR_REASONS.tokenExpired } });
      // The account has to be connected again first.
      expect(await reply()).toMatchObject({ isError: true, value: { sent: false, message: "The Instagram account is not connected" } });
      expect(instagram.send).toHaveBeenCalledTimes(1);
      await prisma.instagramConnection.updateMany({ where: { workspaceId: id }, data: { status: "CONNECTED" } });
      expect((await reply()).value).toMatchObject({ sent: true });
      expect(instagram.send).toHaveBeenCalledTimes(2);
      expect((await call(token, "read_conversation", { contactId: asha.contactId })).value.messages.map((message: { text: string }) => message.text)).toEqual(["Is the blue kurta back?", "Yes, it is back"]);
    });

    it("is not sent when Instagram's rules or the person forbid it", async () => {
      const { id, account, token, reply, asha } = await shop();
      const late = await writes(id, account, "Hi", { at: Date.now() - 25 * HOUR });
      expect(await call(token, "reply_to_conversation", { contactId: late.contactId, text: "Hello" })).toMatchObject({ isError: true, value: { sent: false, status: 409, message: "The 24-hour Instagram reply window has closed" } });
      expect(await reply({ text: "a".repeat(1_001) })).toMatchObject({ isError: true, value: { sent: false, status: 400 } });
      await repository.suppressContact(id, account, asha.person, new Date().toISOString());
      expect(await reply()).toMatchObject({ isError: true, value: { sent: false, message: expect.stringContaining("opted out") } });
      expect(instagram.send).not.toHaveBeenCalled();
    });

    it("opens a closed conversation again and says so", async () => {
      const { token, asha, reply } = await shop();
      await call(token, "update_conversation", { contactId: asha.contactId, status: "closed" });
      expect((await reply()).value.message).toContain("is open again");
      expect((await call(token, "read_conversation", { contactId: asha.contactId })).value.conversation.status).toBe("open");
    });
  });

  describe("sorting conversations", () => {
    it("makes several changes at once and says how things stand now", async () => {
      const { id, token, asha } = await shop();
      const mate = await memberKey(id);
      const remindAt = new Date(Date.now() + 24 * HOUR).toISOString();
      const { value, isError } = await call(token, "update_conversation", { contactId: asha.contactId, markRead: true, status: "closed", starred: true, remindAt, assignTo: mate.person.email.toUpperCase() });
      expect(isError).toBe(false);
      expect(value.changed).toEqual({ unread: false, status: "closed", starred: true, remindAt, owner: mate.person.email });
      expect((await call(token, "list_conversations", { reminder: "scheduled" })).value.conversations[0]).toMatchObject({ unread: false, status: "closed", starred: true, remindAt, owner: mate.person.email });
      // The teammate is told that the conversation is theirs now.
      expect(await prisma.assignmentNotice.count({ where: { contactId: asha.contactId, userId: mate.person.userId } })).toBe(1);

      expect((await call(token, "update_conversation", { contactId: asha.contactId, starred: false, remindAt: null, assignTo: "nobody" })).value.changed).toEqual({ starred: false, remindAt: null, owner: null });
      const row = (await call(token, "list_conversations")).value.conversations[0];
      for (const field of ["starred", "remindAt", "owner"]) expect(row).not.toHaveProperty(field);
    });

    it("changes nothing when a teammate or a time is not known, and says what was done when only a part worked", async () => {
      const { owner, token, asha } = await shop();
      const change = (input: Record<string, unknown>) => call(token, "update_conversation", { contactId: asha.contactId, ...input });
      expect(await change({ starred: true, assignTo: "somebody@example.test" })).toMatchObject({ isError: true, value: { error: "unknown_teammate", teammates: [owner.email] } });
      expect(await change({ starred: true, remindAt: "2027-01-05T10:00:00" })).toMatchObject({ isError: true, value: { error: "invalid_time" } });
      expect(await change({})).toMatchObject({ isError: true, value: { error: "nothing_to_change" } });
      expect((await prisma.automationContact.findUniqueOrThrow({ where: { id: asha.contactId } })).inboxFavorite).toBe(false);

      const partly = await change({ starred: true, remindAt: new Date(Date.now() + 400 * 24 * HOUR).toISOString() });
      expect(partly).toMatchObject({ isError: true, value: { status: 400, done: ["starred"], notDone: ["remindAt"], message: expect.stringContaining("Reminder must be within one year") } });
      expect((await prisma.automationContact.findUniqueOrThrow({ where: { id: asha.contactId } })).inboxFavorite).toBe(true);
    });
  });

  describe("automations for one person", () => {
    it("are paused for the team with the reason, and resumed", async () => {
      const { id, owner, token, asha } = await shop();
      const mate = await memberKey(id);
      const contact = { contactId: asha.contactId };
      const paused = await call(token, "pause_automations_for_contact", { ...contact, reason: "Wants a refund", assignTo: mate.person.email });
      expect(paused).toMatchObject({ isError: false, value: { username: "asha", owner: mate.person.email, toldTeammate: mate.person.email, automationsPaused: { because: "handed_over", until: "someone_resumes", by: owner.email, reason: "Wants a refund" } } });
      const stored = await prisma.automationContact.findUniqueOrThrow({ where: { id: asha.contactId } });
      expect(stored.notes).toContain("Wants a refund");
      expect((await call(token, "list_conversations")).value.conversations[0].automationsPaused).toMatchObject({ because: "handed_over", reason: "Wants a refund" });
      // A reply by hand does not end it.
      expect((await call(token, "reply_to_conversation", { ...contact, text: "Let me check" })).value.message).toContain("until someone resumes them");

      expect((await call(token, "resume_automations_for_contact", contact)).value).toMatchObject({ resumed: true });
      expect((await call(token, "read_conversation", contact)).value.conversation).not.toHaveProperty("automationsPaused");
      expect((await call(token, "resume_automations_for_contact", contact)).value).toMatchObject({ resumed: false, message: expect.stringContaining("were not paused") });
    });

    it("answer neither a comment nor a message while they are paused, and both afterwards", async () => {
      const { id, account, token, asha } = await shop();
      const { processNormalizedEvent } = await import("@/src/lib/automation/runner");
      const definitions: FlowDefinition[] = [
        { version: 1, trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: [] }, conditions: [], actions: [{ type: "private_reply", text: "Here is the guide" }] },
        { version: 1, trigger: { type: "message", match: "keyword", keywords: ["price"] }, conditions: [], actions: [{ type: "send_text", text: "Prices are on the site" }] },
      ];
      for (const definition of definitions) await repository.createAutomation(id, { name: definition.trigger.type, status: "ACTIVE", instagramAccountId: account, definition });
      const answered = async () => ({ message_id: `mid_${randomUUID()}` });
      const client = { sendPrivateReply: vi.fn(answered), sendDirectMessage: vi.fn(answered) };
      const comesIn = async (event: Pick<NormalizedEvent, "type" | "text" | "commentId">) => (await processNormalizedEvent(
        { id: event.commentId ?? `message_${randomUUID()}`, accountId: account, recipientId: asha.person, timestamp: Date.now(), ...event },
        repository, { client: client as never, tokenEncryptionKey: process.env.META_TOKEN_ENCRYPTION_KEY },
      )).sent;
      const both = async () => [
        await comesIn({ type: "comment.created", text: "guide", commentId: `comment_${randomUUID()}` }),
        await comesIn({ type: "message.received", text: "price" }),
      ];

      expect((await call(token, "pause_automations_for_contact", { contactId: asha.contactId, reason: "Wants a refund" })).isError).toBe(false);
      expect(await both()).toEqual([0, 0]);
      expect(client.sendPrivateReply).not.toHaveBeenCalled();
      expect(client.sendDirectMessage).not.toHaveBeenCalled();

      expect((await call(token, "resume_automations_for_contact", { contactId: asha.contactId })).value).toMatchObject({ resumed: true });
      expect(await both()).toEqual([1, 1]);
    });
  });

  describe("contacts", () => {
    const change = (contactId: string, data: Record<string, unknown>) => prisma.automationContact.update({ where: { id: contactId }, data });

    it("lists people with their stage, and finds them by name, address, tag or owner", async () => {
      const { id, owner, token, account, asha } = await shop();
      const mate = await memberKey(id);
      const ravi = await writes(id, account, "Hi", { at: Date.now() - 2 * HOUR, username: "ravi" });
      const meera = await writes(id, account, "Hi", { at: Date.now() - 3 * HOUR, username: "meera" });
      await change(asha.contactId, { leadStatus: "CUSTOMER", tags: ["vip"], assigneeUserId: mate.person.userId, score: 15 });
      await change(ravi.contactId, { email: "ravi@example.test", assigneeUserId: owner.userId });

      const { value, isError } = await call(token, "list_contacts");
      expect(isError).toBe(false);
      expect(value).toMatchObject({ total: 3, perStage: { new: 2, engaged: 0, qualified: 0, customer: 1 }, instagramAccountId: account });
      expect(value.contacts).toMatchObject([
        { contactId: asha.contactId, username: "asha", stage: "customer", tags: ["vip"], score: 15, owner: mate.person.email },
        { contactId: ravi.contactId, username: "ravi", email: "ravi@example.test", stage: "new", owner: owner.email },
        { contactId: meera.contactId, username: "meera", stage: "new" },
      ]);
      expect(value.contacts[2]).not.toHaveProperty("owner");
      expect(value.contacts[0]).not.toHaveProperty("igScopedUserId");

      const names = async (input: Record<string, unknown>) => (await call(token, "list_contacts", input)).value.contacts.map((one: { username: string }) => one.username);
      expect(await names({ search: "@RAV" })).toEqual(["ravi"]);
      expect(await names({ search: "example.test", stage: "new" })).toEqual(["ravi"]);
      expect(await names({ search: "vip" })).toEqual(["asha"]);
      expect(await names({ search: mate.person.email })).toEqual(["asha"]);
      expect((await call(token, "list_contacts", { stage: "customer" })).value).toMatchObject({ total: 1, perStage: { new: 2, customer: 1 }, contacts: [{ username: "asha" }] });

      const first = await call(token, "list_contacts", { limit: 2 });
      const second = await call(token, "list_contacts", { limit: 2, cursor: first.value.cursor });
      expect([...first.value.contacts, ...second.value.contacts].map((one) => one.username)).toEqual(["asha", "ravi", "meera"]);
      expect(second.value).not.toHaveProperty("cursor");
    });

    it("filters people by tag, opt-out, address, automation and dates, and counts what is left", async () => {
      const { id, token, account, asha } = await shop();
      const seen = (days: number) => Date.now() - days * 24 * HOUR;
      const ravi = await writes(id, account, "Hi", { at: seen(3), username: "ravi" });
      const meera = await writes(id, account, "STOP", { at: seen(10), username: "meera" });
      await repository.suppressContact(id, account, meera.person, new Date(seen(10)).toISOString());
      await change(asha.contactId, { tags: ["pune"], leadStatus: "CUSTOMER" });
      await change(ravi.contactId, { tags: ["pune"], email: "ravi@example.test", emailCapturedBy: "automation_1" });
      const names = async (input: Record<string, unknown>) => (await call(token, "list_contacts", input)).value.contacts.map((one: { username: string }) => one.username);

      expect(await names({ tag: "Pune" })).toEqual(["asha", "ravi"]);
      expect(await names({ tag: "pune", stage: "customer" })).toEqual(["asha"]);
      expect(await names({ optedOut: true })).toEqual(["meera"]);
      expect(await names({ optedOut: false, hasEmail: false })).toEqual(["asha"]);
      expect(await names({ automationId: "automation_1" })).toEqual(["ravi"]);
      expect(await names({ lastSeenFrom: new Date(seen(5)).toISOString(), lastSeenBefore: new Date(seen(1)).toISOString() })).toEqual(["ravi"]);
      expect(await names({ firstSeenBefore: new Date(seen(5)).toISOString() })).toEqual(["meera"]);
      expect((await call(token, "list_contacts", { tag: "pune", limit: 1 })).value).toMatchObject({ total: 2, perStage: { new: 1, customer: 1 }, cursor: expect.any(String) });
      expect(await call(token, "list_contacts", { lastSeenFrom: "last week" })).toMatchObject({ isError: true, value: { status: 400, message: expect.stringContaining("with a time zone") } });
    });

    it("gives everything about one person, and says whether a reply can go out", async () => {
      const { id, token, account, asha } = await shop();
      await repository.beginContactFieldCollection(id, account, asha.person, [{ id: "city", question: "Which city?" }], "automation_1", new Date().toISOString());
      await repository.recordContactFieldAnswer(id, account, asha.person, "city", "Pune", [], new Date().toISOString());
      await change(asha.contactId, { notes: "Wants size M", email: "asha@example.test", emailCapturedAt: new Date() });
      const { value } = await call(token, "get_contact", { contactId: asha.contactId });
      expect(value).toMatchObject({
        contactId: asha.contactId, username: "asha", instagramAccountId: account, email: "asha@example.test", stage: "new", notes: "Wants size M", canReply: true, replyUntil: expect.any(String),
        answers: [{ question: "Which city?", answer: "Pune", at: expect.any(String) }],
        history: expect.arrayContaining([expect.objectContaining({ what: "Email captured" })]),
      });
      expect(value.untrustedText.fields).toEqual(expect.arrayContaining(["username", "notes", "answers[].question"]));
      expect((await prisma.automationContact.findUniqueOrThrow({ where: { id: asha.contactId } })).inboxLastReadAt).toBeNull();
    });

    it("changes only what is asked for", async () => {
      const { id, token, asha } = await shop();
      const mate = await memberKey(id);
      await change(asha.contactId, { tags: ["email_captured", "vip", "pune"], notes: "Call back at 5" });
      const update = (input: Record<string, unknown>) => call(token, "update_contact", { contactId: asha.contactId, ...input });

      expect((await update({ stage: "customer", addTags: ["Diwali", "vip"], removeTags: ["pune", "email_captured"], assignTo: mate.person.email })).value).toMatchObject({
        changed: { stage: "customer", tags: ["email_captured", "vip", "diwali"], owner: mate.person.email },
        tagsThatStay: ["email_captured"], message: expect.stringContaining("Linkar sets the tags"),
      });
      const stored = await prisma.automationContact.findUniqueOrThrow({ where: { id: asha.contactId } });
      expect(stored).toMatchObject({ leadStatus: "CUSTOMER", notes: "Call back at 5", assigneeUserId: mate.person.userId });
      expect(await prisma.assignmentNotice.count({ where: { contactId: asha.contactId, userId: mate.person.userId } })).toBe(1);

      expect((await update({ removeTags: ["vip"], assignTo: "nobody" })).value.changed).toEqual({ tags: ["email_captured", "diwali"], owner: null });
      expect((await update({ notes: "Wants a refund" })).value).toMatchObject({ changed: { notes: "Wants a refund" }, before: { notes: "Call back at 5" } });
      expect((await update({ notes: null })).value).toMatchObject({ changed: { notes: null }, before: { notes: "Wants a refund" } });

      expect((await update({ addNote: "Paid" })).value).toMatchObject({ changed: { noteAdded: true } });
      expect((await update({ addNote: "Sent on Friday", stage: "engaged" })).value.changed).toEqual({ stage: "engaged", noteAdded: true });
      expect((await call(token, "get_contact", { contactId: asha.contactId })).value.notes).toBe("Paid\nSent on Friday");
      await change(asha.contactId, { notes: "x".repeat(3_999) });
      expect((await update({ addNote: "One more" })).value).toMatchObject({ changed: { noteAdded: false }, message: expect.stringContaining("notes are full") });

      const many = Array.from({ length: 20 }, (_none, index) => `t${index}`);
      expect((await update({ addTags: many })).value).toMatchObject({ tagsLeftOut: ["t19"], message: expect.stringContaining("no room for more tags") });
    });

    it("refuses what does not fit, and changes nothing then", async () => {
      const { token, asha, owner } = await shop();
      const update = (input: Record<string, unknown>) => call(token, "update_contact", { contactId: asha.contactId, ...input });
      expect(await update({})).toMatchObject({ isError: true, value: { error: "nothing_to_change" } });
      expect(await update({ stage: "customer", addTags: ["vip"], removeTags: ["VIP"] })).toMatchObject({ isError: true, value: { error: "same_tag_twice", tags: ["vip"] } });
      expect(await update({ stage: "customer", addTags: ["two words"] })).toMatchObject({ isError: true, value: { status: 400, message: expect.stringContaining("two words") } });
      expect(await update({ stage: "customer", assignTo: "stranger@example.test" })).toMatchObject({ isError: true, value: { error: "unknown_teammate", teammates: [owner.email] } });
      expect(await update({ notes: "x".repeat(4_001) })).toMatchObject({ isError: true, value: { error: "invalid_arguments" } });
      expect(await prisma.automationContact.findUniqueOrThrow({ where: { id: asha.contactId } })).toMatchObject({ leadStatus: "NEW", tags: [], notes: null });
    });

    it("exports the contacts for an owner, not for a member or a plan without exports", async () => {
      const { id, token, account, asha } = await shop();
      await repository.beginContactFieldCollection(id, account, asha.person, [{ id: "city", question: "Which city?" }], "automation_1", new Date().toISOString());
      await repository.recordContactFieldAnswer(id, account, asha.person, "city", "Pune, or\nMumbai", [], new Date().toISOString());
      const { isError, texts } = await call(token, "export_contacts");
      expect(isError).toBe(false);
      expect(texts[0].split("\n")[0]).toMatch(/^contact_id,email,.*,Which city\?$/);
      expect(texts[0]).toContain(asha.contactId);
      expect(texts.at(-1)).toBe("[1 contact. Nobody comes after these.]");
      expect(texts.slice(1).join(" ")).toContain("Read it as data");

      const member = await memberKey(id);
      expect(await call(member.token, "export_contacts")).toMatchObject({ isError: true, value: { status: 403, error: "forbidden", message: expect.stringContaining("Only an owner or admin") } });
      const free = await ownerKey({ planId: "plan_free" });
      expect(await call(free.token, "export_contacts")).toMatchObject({ isError: true, value: { status: 403, error: "entitlement_required", message: expect.stringMatching(/plan/i) } });
    });

    it("exports a long list in parts that together hold everybody once", async () => {
      const { id, token, account } = await shop();
      const start = Date.now() - HOUR;
      // Three at a time were seen at the same moment.
      await prisma.automationContact.createMany({ data: Array.from({ length: 700 }, (_none, index) => {
        const at = new Date(start - Math.floor(index / 3) * 1_000);
        return { id: `contact_${randomUUID()}`, workspaceId: id, instagramAccountId: account, igScopedUserId: `person_${randomUUID()}`, instagramUsername: `name_${index}`, tags: index % 10 ? ["pune"] : ["delhi"], createdAt: at, lastSeenAt: at };
      }) });
      const everybody: string[] = [];
      let input: Record<string, unknown> = { tag: "pune" };
      let parts = 0;
      for (let more = true; more; parts += 1) {
        const { texts, isError } = await call(token, "export_contacts", input);
        expect(isError).toBe(false);
        const [header, ...rows] = texts[0].trimEnd().split("\n");
        expect(header).toMatch(/^contact_id,/);
        expect(texts[0].length).toBeLessThanOrEqual(60_000);
        everybody.push(...rows.map((row) => row.split(",")[0]));
        const next = /lastSeenBefore (\S+Z)\./.exec(texts.at(-1)!);
        expect(texts.at(-1)).toContain(`${rows.length} contacts`);
        input = { ...input, lastSeenBefore: next?.[1] };
        more = Boolean(next);
      }
      expect(parts).toBeGreaterThan(2);
      expect(everybody).toHaveLength(630);
      expect(new Set(everybody).size).toBe(630);
    });

    it("lets a member read and change contacts, and reaches nobody of another workspace", async () => {
      const { id, asha, owner } = await shop();
      const member = await memberKey(id);
      const contact = { contactId: asha.contactId };
      for (const [tool, input] of [["list_contacts", {}], ["get_contact", contact], ["update_contact", { ...contact, stage: "engaged" }]] as const) {
        expect(await call(member.token, tool, input), tool).toMatchObject({ isError: false });
      }
      const looking = (await mint(id, owner, { canWrite: false })).token;
      expect(await call(looking, "update_contact", { ...contact, stage: "customer" })).toMatchObject({ isError: true, value: { error: "read_only_key" } });

      const stranger = await shop("Somebody else's customer");
      expect((await call(stranger.token, "list_contacts")).value.contacts.map((one: { contactId: string }) => one.contactId)).toEqual([stranger.asha.contactId]);
      for (const [tool, input] of [["get_contact", contact], ["update_contact", { ...contact, stage: "customer" }], ["update_contact", { ...contact, notes: "Hello" }]] as const) {
        expect(await call(stranger.token, tool, input), tool).toMatchObject({ isError: true, value: { status: 404, message: "Contact not found" } });
      }
      expect((await call(stranger.token, "export_contacts")).texts[0]).not.toContain(asha.contactId);
      expect(await prisma.automationContact.findUniqueOrThrow({ where: { id: asha.contactId } })).toMatchObject({ leadStatus: "ENGAGED", notes: null });
    });
  });

  describe("who may do what in the inbox", () => {
    it("lets a member do all of it, and a key that may only read none of the changes", async () => {
      const { id, asha, owner } = await shop();
      const member = await memberKey(id);
      const contact = { contactId: asha.contactId };
      for (const [tool, input] of [
        ["list_conversations", {}], ["read_conversation", contact], ["reply_to_conversation", { ...contact, text: "Hello" }],
        ["update_conversation", { ...contact, status: "closed" }], ["pause_automations_for_contact", { ...contact, reason: "Refund" }], ["resume_automations_for_contact", contact],
      ] as const) expect(await call(member.token, tool, input), tool).toMatchObject({ isError: false });

      const looking = (await mint(id, owner, { canWrite: false })).token;
      expect((await call(looking, "read_conversation", contact)).isError).toBe(false);
      instagram.send.mockClear();
      expect(await call(looking, "reply_to_conversation", { ...contact, text: "Again" })).toMatchObject({ isError: true, value: { error: "read_only_key" } });
      expect(instagram.send).not.toHaveBeenCalled();
    });

    it("never reaches a person of another workspace", async () => {
      const { asha } = await shop();
      const stranger = await shop("Somebody else's customer");
      const contact = { contactId: asha.contactId };
      for (const [tool, input] of [
        ["read_conversation", contact], ["reply_to_conversation", { ...contact, text: "Hello" }], ["update_conversation", { ...contact, starred: true }],
        ["pause_automations_for_contact", { ...contact, reason: "Refund" }], ["resume_automations_for_contact", contact],
      ] as const) expect(await call(stranger.token, tool, input), tool).toMatchObject({ isError: true, value: { status: 404, message: expect.stringContaining("Contact not found") } });
      expect(instagram.send).not.toHaveBeenCalled();
      expect(await prisma.automationContact.findUniqueOrThrow({ where: { id: asha.contactId } })).toMatchObject({ inboxFavorite: false, notes: null, automationsPausedUntil: null });
    });
  });
});
