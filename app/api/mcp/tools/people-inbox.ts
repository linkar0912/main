import { createHash } from "node:crypto";
import { z } from "zod";

import * as handoffRoute from "@/app/api/contacts/[id]/handoff/route";
import * as conversationRoute from "@/app/api/inbox/[contactId]/route";
import * as inboxRoute from "@/app/api/inbox/route";
import type { McpToolResult } from "@/src/lib/admin/mcp/protocol";
import { toReadableApiError } from "@/src/lib/api-error-message";
import type { RouteResult } from "@/src/lib/mcp/call-route";

import { answer, defineTool, fromRoute, isRecord, refuse, type Fields } from "../tool";
import { assignToField, contactIdField, conversationRow, cursorField, dataOf, findTeammate, lower, nameIn, nameOfThese, pauseRow, recordsOf, toIso, withoutEmpty } from "./people-shared";

const CONVERSATION = "/api/inbox/[contactId]";
const HANDOFF = "/api/contacts/[id]/handoff";

const listConversations = defineTool({
  name: "list_conversations",
  title: "Conversations",
  description: "The Instagram inbox of this workspace: the people who wrote a direct message, the newest first. For each one: their last message, whether they still wait for an answer, until when a reply is possible, the teammate who owns the conversation, and whether automations are paused for them. read_conversation gives a whole conversation.",
  access: "read",
  openWorld: true,
  input: {
    search: z.string().trim().max(120).optional().describe("Part of a username, an email address, a tag or their last message."),
    status: z.enum(["open", "closed"]).optional().describe("Leave out for both."),
    unread: z.boolean().optional().describe("true for conversations with something unread, false for the others."),
    assigned: z.enum(["me", "nobody"]).optional().describe("me: conversations the user owns. nobody: those without an owner."),
    starred: z.boolean().optional().describe("true for starred conversations, false for the others."),
    tag: z.string().trim().min(1).max(24).optional().describe("Only people with this tag."),
    reminder: z.enum(["due", "scheduled"]).optional().describe("due: its reminder time has come. scheduled: it is still to come."),
    instagramAccountId: z.string().trim().min(1).max(64).optional().describe("Only conversations with this Instagram account, from whoami."),
    sort: z.enum(["newest", "oldest", "unread"]).optional().describe("newest unless given; unread puts unread conversations first."),
    limit: z.number().int().min(1).max(50).optional().describe("How many at a time, 20 unless given."),
    cursor: cursorField,
  },
  async run({ search, assigned, starred, tag, instagramAccountId, limit = 20, ...same }, context) {
    const result = await context.call(inboxRoute.GET, {
      method: "GET", route: "/api/inbox",
      query: {
        ...same, limit, query: search, favorite: starred, label: tag, account: instagramAccountId, enrich: 1,
        assignment: assigned && (assigned === "me" ? "mine" : "unassigned"),
      },
    });
    return fromRoute(result, () => {
      const { contacts, members, accounts, nextCursor } = dataOf(result);
      const severalAccounts = recordsOf(accounts).length > 1;
      const nameOf = nameIn(recordsOf(members), context);
      return {
        ...(severalAccounts ? { instagramAccounts: recordsOf(accounts).map(({ id, username }) => ({ instagramAccountId: id, username })) } : {}),
        conversations: recordsOf(contacts).map((row) => conversationRow(row, nameOf, { severalAccounts })),
        ...(nextCursor ? { cursor: nextCursor } : {}),
      };
    });
  },
});

type Message = { id: string; direction: string; text: string; at: string; status: string; error?: string; automatic?: boolean; attachment?: { type?: string } };

const messagesIn = (data: Fields) => recordsOf(data.messages) as Message[];

/** `from`: the person, one of Linkar's automatic messages, or a teammate (here or in the Instagram app). */
function messageRow({ id, direction, text, at, status, error, automatic, attachment }: Message): Fields {
  return withoutEmpty({
    messageId: id,
    from: direction === "inbound" ? "them" : automatic ? "automation" : "team",
    text,
    at,
    attachment: attachment?.type,
    ...(direction === "inbound" || status === "sent" ? {} : { status: status === "unknown" ? "may_have_arrived" : status, problem: error }),
  });
}

const readConversation = defineTool({
  name: "read_conversation",
  title: "Read a conversation",
  description: "The direct messages with one person, the oldest first: theirs, the automatic ones and the team's. Also what list_conversations says about them. Reading it here does not mark it as read in Linkar.",
  access: "read",
  input: {
    contactId: contactIdField,
    limit: z.number().int().min(1).max(50).optional().describe("How many messages at a time, the latest 20 unless given."),
    cursor: z.string().min(1).optional().describe("For the messages before these: the cursor of the last answer."),
  },
  async run({ contactId, limit = 20, cursor }, context) {
    const result = await context.call(conversationRoute.GET, { method: "GET", route: CONVERSATION, params: { contactId }, query: { limit, cursor } });
    if (!result.ok) return fromRoute(result);
    const data = dataOf(result);
    const row = isRecord(data.contact) ? data.contact : { id: contactId };
    const nameOf = await nameOfThese([row.assigneeUserId, isRecord(row.pause) ? row.pause.byUserId : undefined], context);
    return answer({
      ...(row.unread ? { message: "This conversation is still marked as unread in Linkar. update_conversation can mark it as read." } : {}),
      conversation: conversationRow(row, nameOf),
      messages: messagesIn(data).map(messageRow),
      ...(data.nextCursor ? { cursor: data.nextCursor } : {}),
    });
  },
});

/** The same words within this time are taken for the same reply, even when the person wrote in between. */
const SAME_REPLY_MS = 10 * 60_000;
/** The most a conversation gives at once. */
const LOOK_BACK = 100;

const words = (text: string) => text.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
/** What a teammate sent, or may have sent. One that Instagram refused reached nobody. */
const fromTeam = (message: Message) => message.direction === "outbound" && !message.automatic && message.status !== "failed";

/** The team's latest reply in these words, when the person has not written since or it is only minutes old. */
function alreadySaid(messages: Message[], text: string): Message | undefined {
  const theirLast = messages.findLastIndex((message) => message.direction === "inbound");
  return messages.findLast((message, index) => fromTeam(message) && words(message.text) === words(text)
    && (index > theirLast || Date.now() - Date.parse(message.at) < SAME_REPLY_MS));
}

/**
 * One key for one reply: these words after this message of the team's. Two
 * calls at the same moment get the same key, also when the person writes
 * between them, and the send ledger lets a key go out once.
 */
const replyKey = (text: string, after: string) => createHash("sha256").update(JSON.stringify([text, after])).digest("base64url");

const REPEAT = "To send the same words once more on purpose, ask the user and then call again with repeatOf set to that messageId.";

function notAgain({ id, at, status }: Pick<Message, "id" | "at" | "status">): McpToolResult {
  const message = status === "sending"
    ? "Nothing was sent now: these words are on their way already. Read the conversation again in a minute to see whether they arrived."
    : status === "unknown"
      ? `Nothing was sent now: these words went out at ${at}, and Instagram did not confirm it, so they may have arrived. The user can check the chat in the Instagram app. ${REPEAT}`
      : `Nothing was sent now: these words already went out at ${at}. ${REPEAT}`;
  return answer({ sent: false, message, alreadySent: { messageId: id, at, status: status === "unknown" ? "may_have_arrived" : status } });
}

/** `sent` is said with every failure: "no" and "perhaps" are not the same to the user. */
function notSent(result: RouteResult): McpToolResult {
  const body = isRecord(result.body) ? result.body : {};
  const sent = body.outcome === "unconfirmed" ? "may_have_arrived" : body.outcome === "sending" ? "on_its_way" : false;
  return fromRoute({ ...result, body: { ...body, sent } });
}

const replyToConversation = defineTool({
  name: "reply_to_conversation",
  title: "Reply to a person",
  description: "Sends one direct message to a person on Instagram, from the account they wrote to. It goes out at once and cannot be taken back: send only what the user asked for or agreed to. Possible until 24 hours after the person's last message (canReply, replyUntil). The same words do not go out twice: when the team already sent them, nothing is sent and the answer says when. Afterwards automations stay silent for this person for 12 hours, and a closed conversation is open again.",
  access: "write",
  destructive: true,
  openWorld: true,
  input: {
    contactId: contactIdField,
    text: z.string().trim().min(1).describe("The message, exactly as the person will read it. Plain text: Instagram shows no formatting."),
    repeatOf: z.string().trim().min(1).max(128).optional().describe("Only to send the same words again on purpose: the messageId under alreadySent in the answer that held them back."),
  },
  async run({ contactId, text, repeatOf }, { call }) {
    const before = await call(conversationRoute.GET, { method: "GET", route: CONVERSATION, params: { contactId }, query: { limit: LOOK_BACK } });
    if (!before.ok) return notSent(before);
    const messages = messagesIn(dataOf(before));
    const said = alreadySaid(messages, text);
    if (said && (said.id !== repeatOf || said.status === "sending")) return notAgain(said);

    const askedAt = Date.now();
    const result = await call(conversationRoute.POST, {
      method: "POST", route: CONVERSATION, params: { contactId }, body: { text },
      headers: { "idempotency-key": replyKey(text, repeatOf ?? messages.findLast(fromTeam)?.id ?? "") },
    });
    if (!result.ok) return notSent(result);
    const data = dataOf(result);
    const sent = (isRecord(data.message) ? data.message : {}) as Partial<Message>;
    // The route answers a key it knows with the message of the first time.
    if (sent.id && sent.at && Date.parse(sent.at) < askedAt) return notAgain({ id: sent.id, at: sent.at, status: "sent" });

    const contact = dataOf(before).contact;
    const row = isRecord(contact) ? contact : {};
    const pause = isRecord(data.pause) ? data.pause : {};
    return answer(withoutEmpty({
      sent: true,
      message: [
        "Sent.",
        pause.until ? `Automations stay silent for this person until ${pause.until}.` : "Automations stay paused for this person until someone resumes them.",
        ...(row.inboxStatus === "CLOSED" ? ["The conversation was closed and is open again."] : []),
      ].join(" "),
      messageId: sent.id,
      at: sent.at,
      contactId,
      username: row.username,
    }));
  },
});

const updateConversation = defineTool({
  name: "update_conversation",
  title: "Sort a conversation",
  description: "Changes how a conversation stands in the inbox of this workspace: read, open or closed, starred, a reminder, and the teammate who owns it. The person notices nothing. Give at least one change.",
  access: "write",
  input: {
    contactId: contactIdField,
    markRead: z.literal(true).optional().describe("true marks it as read, for the whole team."),
    status: z.enum(["open", "closed"]).optional().describe("closed when it is dealt with; it opens again when the person writes."),
    starred: z.boolean().optional().describe("Star it, or take the star away."),
    remindAt: z.string().nullable().optional().describe("When Linkar shows a reminder, with a time zone, such as 2026-12-24T10:00:00+05:30. At most a year ahead. null takes the reminder away."),
    assignTo: assignToField,
  },
  async run({ contactId, markRead, status, starred, remindAt, assignTo }, context) {
    const reminderAt = typeof remindAt === "string" ? toIso(remindAt) : remindAt;
    if (typeof remindAt === "string" && !reminderAt) return refuse("invalid_time", "remindAt needs a date, a time and a time zone, such as 2026-12-24T10:00:00+05:30. Nothing was changed.");
    const teammate = assignTo === undefined ? undefined : await findTeammate(assignTo, context);
    if (teammate && "refusal" in teammate) return teammate.refusal;

    const changes: { name: string; body: Fields; now: Fields }[] = [
      ...(markRead ? [{ name: "markRead", body: { action: "mark_read" }, now: { unread: false } }] : []),
      ...(status ? [{ name: "status", body: { action: "set_status", status: status.toUpperCase() }, now: { status } }] : []),
      ...(starred === undefined ? [] : [{ name: "starred", body: { action: "set_favorite", favorite: starred }, now: { starred } }]),
      ...(reminderAt === undefined ? [] : [{ name: "remindAt", body: { action: "set_reminder", reminderAt }, now: { remindAt: reminderAt } }]),
      ...(teammate ? [{ name: "assignTo", body: { action: "set_assignment", assigneeUserId: teammate.userId }, now: { owner: teammate.userId === null ? null : teammate.userId === context.key.userId ? context.key.email : lower(assignTo) } }] : []),
    ];
    if (changes.length === 0) return refuse("nothing_to_change", "Say what to change: markRead, status, starred, remindAt or assignTo.");

    // Each one changes a field of its own.
    const results = await Promise.all(changes.map(({ body }) => context.call(conversationRoute.PATCH, { method: "PATCH", route: CONVERSATION, params: { contactId }, body })));
    const done = changes.filter((_change, index) => results[index].ok);
    const failed = results.find((result) => !result.ok);
    if (failed) {
      const reason = toReadableApiError(failed.body, "Linkar could not do this.");
      return fromRoute({ ok: false, status: failed.status, body: {
        error: "not_changed",
        message: done.length ? `Only a part was changed, see done. The rest was not: ${reason}` : `Nothing was changed: ${reason}`,
        done: done.map(({ name }) => name),
        notDone: changes.filter((change) => !done.includes(change)).map(({ name }) => name),
      } });
    }
    const contact = dataOf(results[0]).contact;
    return answer({
      contactId,
      ...withoutEmpty({ username: isRecord(contact) ? contact.instagramUsername : undefined }),
      changed: Object.assign({}, ...changes.map(({ now }) => now)),
    });
  },
});

const pauseAutomations = defineTool({
  name: "pause_automations_for_contact",
  title: "Pause automations for a person",
  description: "Hands a person over to the team: no automation, sequence or broadcast reaches them until someone resumes it, so a teammate can take the conversation. The reason is added to the notes of the contact. Use it when somebody needs a human answer. resume_automations_for_contact ends it.",
  access: "write",
  destructive: true,
  input: {
    contactId: contactIdField,
    reason: z.string().trim().min(1).max(500).describe("Why, in the user's words. The team reads it."),
    assignTo: assignToField,
  },
  async run({ contactId, reason, assignTo }, context) {
    const teammate = assignTo === undefined ? undefined : await findTeammate(assignTo, context);
    if (teammate && "refusal" in teammate) return teammate.refusal;
    const result = await context.call(handoffRoute.POST, {
      method: "POST", route: HANDOFF, params: { id: contactId },
      body: { reason, ...(teammate ? { assigneeUserId: teammate.userId } : {}) },
    });
    if (!result.ok) return fromRoute(result);
    const { contact, pause, noteAdded, told } = dataOf(result);
    const record = isRecord(contact) ? contact : {};
    const nameOf = await nameOfThese([record.assigneeUserId, isRecord(pause) ? pause.byUserId : undefined], context);
    return answer(withoutEmpty({
      message: `Automations are paused for this person until someone resumes them. ${noteAdded ? "The reason is in the notes of the contact." : "The notes of the contact are full, so the reason was not added there."}`,
      contactId,
      username: record.instagramUsername,
      automationsPaused: pauseRow(pause, nameOf),
      owner: nameOf(record.assigneeUserId),
      toldTeammate: told,
    }));
  },
});

const resumeAutomations = defineTool({
  name: "resume_automations_for_contact",
  title: "Resume automations for a person",
  description: "Lets automations, sequences and broadcasts reach a person again, after a handover to the team or a reply by hand paused them.",
  access: "write",
  input: { contactId: contactIdField },
  async run({ contactId }, { call }) {
    const result = await call(handoffRoute.DELETE, { method: "DELETE", route: HANDOFF, params: { id: contactId } });
    return fromRoute(result, () => {
      const { resumedCount, contactResumed } = dataOf(result);
      const resumed = contactResumed === true || Number(resumedCount) > 0;
      return { contactId, resumed, message: resumed ? "Automations answer this person again." : "Automations were not paused for this person, so nothing changed." };
    });
  },
});

export const INBOX_TOOLS = [listConversations, readConversation, replyToConversation, updateConversation, pauseAutomations, resumeAutomations];
