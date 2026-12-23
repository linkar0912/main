import { createHash } from "node:crypto";
import { z } from "zod";

import * as broadcastRoute from "@/app/api/broadcasts/[id]/route";
import * as audienceRoute from "@/app/api/broadcasts/audience/route";
import * as broadcastsRoute from "@/app/api/broadcasts/route";
import * as instagramRoute from "@/app/api/meta/connection/route";
import * as bootstrapRoute from "@/app/api/workspace/bootstrap/route";
import * as messagingRoute from "@/app/api/workspace/messaging/route";
import { broadcastBlocked, broadcastFacts, countPeople } from "@/src/components/broadcast-check";
import type { McpToolResult } from "@/src/lib/admin/mcp/protocol";
import { fullBroadcastText, withBroadcastOptOutLine, withoutBroadcastOptOutLine } from "@/src/lib/automation/broadcast-opt-out";
import type { BroadcastPreview } from "@/src/lib/automation/broadcast-start";
import { LINKAR_LINE, withLinkarLine, withoutLinkarLine } from "@/src/lib/automation/linkar-line";
import { personalize } from "@/src/lib/automation/personalize";
import { refusalFor, refusalMessage, type WorkspaceLimits } from "@/src/lib/entitlements/refusal";
import { formatDateParts } from "@/src/lib/format-date";
import type { RouteResult } from "@/src/lib/mcp/call-route";
import { tooLong } from "@/src/lib/meta/message-limits";
import type { BroadcastRecord } from "@/src/lib/repository";
import { timeZoneLabel, workspaceTimeZone } from "@/src/lib/workspace-day";

import { answer, askFirst, CONFIRM, defineTool, fromRoute, isRecord, refuse, type Fields, type ToolContext } from "../tool";
import { dataOf, refuseWith, rowsOf } from "./sending-shared";

type Call = ToolContext["call"];

const DAY_MS = 24 * 60 * 60 * 1_000;
/** The most the list gives at once: years of broadcasts, on every plan. */
const WHOLE_LIST = 1_000;

const IsoTime = z.string().datetime({ offset: true });
const startAtField = z.string().trim()
  .refine((value) => IsoTime.safeParse(value).success, "Give a date, a time with seconds and its offset, such as 2026-12-24T10:00:00+05:30.")
  .optional()
  .describe("When it starts, as a date and time with its offset, such as 2026-12-24T10:00:00+05:30. check_broadcast_audience says which time zone the workspace uses. Leave it out to start now.");
const sendToField = z.enum(["all_contacts", "captured_email"])
  .describe("all_contacts: everyone who messaged the business in the 24 hours before it starts. captured_email: only those of them who gave an email address.");
const broadcastIdField = z.string().trim().min(1).max(128);

/** Writes a time on the workspace's clock: "Thursday, 24 December 2026 at 10:00 am (India Standard Time)". */
type Clock = { timeZone: string; words(at: string | Date): string };

function clockOf(messaging: RouteResult): Clock {
  const saved = messaging.ok && isRecord(messaging.body) ? messaging.body.timezone : null;
  const timeZone = workspaceTimeZone(typeof saved === "string" ? saved : null);
  const parts = { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit", timeZone } as const;
  return { timeZone, words: (at) => `${formatDateParts(at, parts)} (${timeZoneLabel(timeZone)})` };
}

const askClock = (call: Call) => call(messagingRoute.GET, { method: "GET", route: "/api/workspace/messaging" });
const askList = (call: Call) => call(broadcastsRoute.GET, { method: "GET", route: "/api/broadcasts", query: { limit: WHOLE_LIST } });

// ---------------------------------------------------------------- the text

/**
 * The message as people get it, made in the same steps as the runner takes
 * (src/lib/automation/broadcast-runner.ts). The Postgres test sends one through
 * the real runner and compares the two.
 */
function asItGoesOut(text: string, withLine: boolean, username = "{username}"): string {
  const filled = personalize(text, { username }, (candidate) => tooLong(fullBroadcastText(candidate)));
  const complete = withBroadcastOptOutLine(filled);
  return withLine ? withLinkarLine(complete) : complete;
}

/** The same message, whether or not Linkar's own lines were typed under it. */
const bare = (text: string) => withoutBroadcastOptOutLine(withoutLinkarLine(text));

/** An Instagram name has 1 to 30 letters. */
const NAME_LENGTHS = Array.from({ length: 30 }, (_, index) => index + 1);

/** What the text does not show by itself. */
function textNotes(text: string, withLine: boolean): { lines: string[]; warnings: string[] } {
  const placeholders = new Set(text.match(/\{\w+\}/g));
  const named = placeholders.delete("{username}");
  // With one name the text is longer than with another, or has "there" in its place.
  const withIt = named ? NAME_LENGTHS.filter((length) => asItGoesOut(text, withLine, "a".repeat(length)).endsWith(LINKAR_LINE)).length : 0;
  return {
    lines: named ? [
      "{username} becomes each person's Instagram name, or the word there when Linkar does not know it or the message has no room for it.",
      ...(withIt > 0 && withIt < NAME_LENGTHS.length ? [`“${LINKAR_LINE}” stands under it only where the person's name leaves room for it.`] : []),
    ] : [],
    warnings: placeholders.size > 0
      ? [`People would read ${[...placeholders].map((one) => `“${one}”`).join(" and ")} exactly like that: a broadcast only fills in {username}.`]
      : [],
  };
}

// ------------------------------------------------------ before it is sent

/** What is wrong with the input itself. */
function refuseInput({ text, startAt }: { text?: string; startAt?: string }): McpToolResult | null {
  // The route starts a broadcast at once when its time has passed.
  if (startAt && Date.parse(startAt) <= Date.now()) {
    return refuse("start_has_passed", "That time has already passed, so nothing was sent: Linkar would start the broadcast at once. Give a time in the future, or leave startAt out to start it now.");
  }
  const problem = text === undefined ? null : tooLong(fullBroadcastText(text));
  return problem ? refuse("too_long", `${problem} The line about replying STOP counts too.`) : null;
}

type Account = { instagramAccountId: unknown; username: unknown; people: number };

/** "“@shop”", or "“@shop” (40 people) and “@studio” (24 people)". */
function accountWords(accounts: Account[]): string {
  const name = ({ username, instagramAccountId }: Account) => (username ? `“@${username}”` : `the Instagram account ${instagramAccountId}`);
  if (accounts.length === 0) return "every connected Instagram account";
  if (accounts.length === 1) return name(accounts[0]);
  const words = accounts.map((account) => `${name(account)} (${countPeople(account.people)})`);
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** What Linkar knows about a broadcast before it is sent, in the words of the app's own check. */
async function lookAhead({ sendTo, startAt }: { sendTo: string; startAt?: string }, call: Call) {
  const [audience, workspace, connections, messaging] = await Promise.all([
    call(audienceRoute.GET, { method: "GET", route: "/api/broadcasts/audience", query: { segment: sendTo, startAt } }),
    call(bootstrapRoute.GET, { method: "GET", route: "/api/workspace/bootstrap" }),
    call(instagramRoute.GET, { method: "GET", route: "/api/meta/connection" }),
    askClock(call),
  ]);
  if (!audience.ok) return { refusal: fromRoute(audience) };
  if (!workspace.ok) return { refusal: fromRoute(workspace) };
  const limits = dataOf(workspace).limits as WorkspaceLimits & { linkarLineEnabled?: boolean };
  const notInPlan = refusalFor(limits, "broadcasts");
  if (notInPlan) return { refusal: refuse(notInPlan.error, refusalMessage(notInPlan)) };

  const check = dataOf(audience) as BroadcastPreview;
  const clock = clockOf(messaging);
  const now = new Date();
  const known = rowsOf(connections);
  const connected = known.filter(({ status, planLimited }) => status === "CONNECTED" && !planLimited).map(({ igUserId }) => igUserId);
  const peopleOf = new Map<unknown, number>(check.accounts.map((one) => [one.instagramAccountId, one.people]));
  // A later start chooses its people then, from every account connected by then.
  const accounts: Account[] = (check.startsLater && connections.ok ? connected : [...peopleOf.keys()]).map((id) => ({
    instagramAccountId: id,
    username: known.find(({ igUserId }) => igUserId === id)?.username ?? null,
    people: peopleOf.get(id) ?? 0,
  }));
  const blocked = connections.ok && connected.length === 0
    ? "No connected Instagram account can send right now, so nobody would get it. The user can see why in Linkar: Settings, Connections."
    : broadcastBlocked(check, now);
  return {
    check,
    clock,
    accounts,
    blocked,
    /** Only an explicit false takes the line away. */
    withLine: limits.linkarLineEnabled !== false,
    ...broadcastFacts(check, startAt ? new Date(startAt) : null, now, clock.words),
    fields: {
      sendTo,
      startsLater: check.startsLater,
      startsAt: check.startsAt,
      timeZone: clock.timeZone,
      people: check.willMessage,
      accounts,
      broadcastsLeft: check.broadcastsLeft,
      messagesLeft: check.messagesLeft,
    },
  };
}

// ----------------------------------------------------------- never twice

/**
 * The rule of the Broadcasts screen: only "everyone was skipped" proves that
 * nobody got it. `failed` also counts messages that may have arrived.
 */
function reachedNobody(row: BroadcastRecord): boolean {
  return (row.status === "COMPLETED" || row.status === "CANCELLED") && row.sent === 0 && row.failed === 0 && row.skipped >= row.total;
}

/** Still to come, on its way, or perhaps with somebody since yesterday. */
function countsAsSent(row: BroadcastRecord): boolean {
  if (row.status === "PENDING" || row.status === "RUNNING") return true;
  const last = Math.max(...[row.createdAt, row.startsAt, row.completedAt].map((at) => (at ? Date.parse(at) : 0)));
  return !reachedNobody(row) && Date.now() - last < DAY_MS;
}

function earlierOnes(text: string, list: RouteResult): { newest?: BroadcastRecord; sent?: BroadcastRecord } {
  const same = (rowsOf(list) as BroadcastRecord[]).filter((row) => bare(row.text) === bare(text));
  return { newest: same[0], sent: same.find(countsAsSent) };
}

function alreadySent(row: BroadcastRecord, { words }: Clock): McpToolResult {
  const at = words(row.startsAt ?? row.createdAt);
  const state = row.status === "PENDING" ? `is already scheduled to send this message on ${at}`
    : row.status === "RUNNING" ? `is sending this message to ${countPeople(row.total)} right now`
    : row.sent > 0 ? `already sent this message to ${countPeople(row.sent)} on ${at}`
    : `tried to send this message on ${at}, and people may have got it`;
  return refuseWith("already_sent", [
    `The broadcast “${row.name}” ${state}, so nothing was sent now.`,
    row.status === "PENDING" && "To change when it starts or who gets it, cancel that one first with cancel_broadcast.",
    `Sending it again can reach the same people twice. Only if the user wants exactly that, send this call again with repeatOf: ${row.id}.`,
  ].filter(Boolean).join(" "), { broadcast: broadcastRow(row) });
}

/**
 * The route gives the same key the same broadcast, so calls that arrive
 * together make one. The key changes only with the message or once the list
 * holds a newer broadcast with it, and `earlierOnes` has let that one pass by then.
 */
function sendKey(text: string, newest: BroadcastRecord | undefined): string {
  return createHash("sha256").update(JSON.stringify([bare(text), newest?.id ?? null])).digest("hex");
}

// ------------------------------------------------------------- the answers

/** The words of the Broadcasts screen. */
const STATUS_WORDS: Record<BroadcastRecord["status"], string> = { PENDING: "Scheduled", RUNNING: "Sending", COMPLETED: "Sent", CANCELLED: "Cancelled" };
const NOT_USED = "No broadcast of the month was used.";

function broadcastRow(row: BroadcastRecord): Fields {
  const why = row.status === "PENDING" ? "Its people are chosen when it starts."
    : row.closedReason === "no_messages_left" ? "There were no messages left that month when it was due, so it did not go out."
    : row.closedReason === "missed_start" ? `Linkar could not send ${row.sent > 0 ? "the rest" : "it"} in time${row.sent > 0 ? "" : ", so it did not go out"}.`
    : row.status === "COMPLETED" && row.total === 0 ? "Nobody had messaged the business in the 24 hours before, so there was no one to send it to."
    : null;
  const lines = [why, row.usageReleasedAt ? NOT_USED : null].filter(Boolean);
  return {
    broadcastId: row.id,
    name: row.name,
    status: STATUS_WORDS[row.status] ?? row.status,
    text: row.text,
    sendTo: row.segment,
    startsAt: row.startsAt ?? row.createdAt,
    ...(row.status === "PENDING" ? {} : { people: row.total, sent: row.sent, failed: row.failed, skipped: row.skipped }),
    ...(row.completedAt ? { endedAt: row.completedAt } : {}),
    ...(lines.length > 0 ? { lines } : {}),
  };
}

const FOLLOW_UP = "list_broadcasts shows how far it got, and cancel_broadcast stops what has not gone out yet.";

/** What became of the call that sends it. */
function sendAnswer(result: RouteResult, { words }: Clock): McpToolResult {
  const { data, audience, queued: _nobody, ...rest } = isRecord(result.body) ? result.body : {};
  const row = isRecord(data) ? data as BroadcastRecord : null;
  if (!result.ok) {
    // 502: part of its people reached the queue. After every other failure nobody was messaged.
    return result.status === 502 && row
      ? refuseWith("partly_sent", "The broadcast is going out, but Linkar could not send it to everyone it was meant for. Do not send it again: the others would get it twice.", { broadcast: broadcastRow(row) })
      : fromRoute({ ...result, body: rest });
  }
  if (!row) return refuse("unclear", "Linkar did not say whether the broadcast started. Look at list_broadcasts before doing anything else.");

  const broadcast = broadcastRow(row);
  if (rest.replayed) {
    return reachedNobody(row)
      ? refuseWith("reached_nobody", "An earlier try of this broadcast reached nobody, so nothing went out. Send the same call again to try once more.", { broadcast })
      : answer({ done: true, message: `An earlier call already ${row.status === "PENDING" ? "scheduled" : "started"} this broadcast, so it was not sent a second time.`, next: FOLLOW_UP, broadcast });
  }
  if (row.status === "PENDING") {
    return answer({ done: true, message: `Scheduled for ${words(row.startsAt ?? row.createdAt)}. Its people are chosen then.`, next: "Until it starts, cancel_broadcast stops it before anybody gets it.", broadcast });
  }
  const { eligible, queued, truncated, outOfMessages } = audience as { eligible: number; queued: number; truncated: boolean; outOfMessages?: boolean };
  if (queued === 0) {
    return refuseWith("nobody_to_send_to", `Nobody in this group messaged the business in the last 24 hours, so there was no one to send it to. ${NOT_USED}`, { broadcast });
  }
  const started = outOfMessages ? `${queued.toLocaleString()} of ${countPeople(eligible)}, as many as the messages left this month allow`
    : truncated ? `the ${queued.toLocaleString()} who wrote most recently, of ${countPeople(eligible)}. The others do not get it`
    : countPeople(queued);
  return answer({ done: true, message: `The broadcast started for ${started}.`, next: FOLLOW_UP, broadcast });
}

// --------------------------------------------------------------- the tools

const checkAudience = defineTool({
  name: "check_broadcast_audience",
  title: "Check who a broadcast reaches",
  description: "How many people a broadcast would reach now or at a later time, from which connected Instagram accounts, what is left of the month's broadcasts and messages, and what is in the way. Instagram allows messages only to people who wrote in the last 24 hours. Sends nothing. For owners and admins.",
  access: "read",
  input: { sendTo: sendToField, startAt: startAtField },
  async run(input, { call }) {
    const problem = refuseInput(input);
    if (problem) return problem;
    const look = await lookAhead(input, call);
    if (look.refusal) return look.refusal;
    return answer({
      possible: !look.blocked,
      ...(look.blocked ? { lines: [look.blocked] } : { lines: look.facts, warnings: look.warnings }),
      ...look.fields,
    });
  },
});

const listBroadcasts = defineTool({
  name: "list_broadcasts",
  title: "Broadcasts",
  description: "The workspace's broadcasts, newest first: message, status (Scheduled, Sending, Sent or Cancelled), when each one starts or started, and how many people it was meant for, reached, failed for or skipped. Skipped people opted out, had not written for 24 hours, or were talking to a teammate.",
  access: "read",
  input: { limit: z.number().int().min(1).max(100).optional().describe("How many, 20 when left out.") },
  async run({ limit = 20 }, { call }) {
    return fromRoute(await call(broadcastsRoute.GET, { method: "GET", route: "/api/broadcasts", query: { limit } }), (body) => {
      // The route gives at least 20.
      const rows = (Array.isArray(body.data) ? body.data : []) as BroadcastRecord[];
      return { broadcasts: rows.slice(0, limit).map(broadcastRow), hasMore: body.hasMore === true || rows.length > limit };
    });
  },
});

const createBroadcast = defineTool({
  name: "create_broadcast",
  title: "Send a broadcast",
  description: "Sends one message to everyone who wrote to the business in the last 24 hours, 500 people at most, now or at a later time. It goes to the people of every connected Instagram account, each from the account they wrote to; one account alone cannot be chosen. The first call sends nothing and says who would get it, from which account, the exact text and the start: show all of that to the user, and confirm only after they agreed. A message that already went out in the last 24 hours, or is still scheduled, is not sent again unless repeatOf names that broadcast. For owners and admins, on plans with broadcasts.",
  access: "write",
  destructive: true,
  openWorld: true,
  input: {
    name: z.string().trim().min(1).max(120).describe("A name for the list of broadcasts in Linkar. The people who get the message do not see it."),
    text: z.string().trim().min(1).describe("The message. {username} becomes each person's Instagram name; nothing else is filled in. Linkar adds a line about replying STOP, unless the text already says so."),
    sendTo: sendToField,
    startAt: startAtField,
    repeatOf: broadcastIdField.optional().describe("Only to send the same message once more on purpose: the broadcastId that the answer already_sent named."),
    ...CONFIRM,
  },
  async run(input, { call }) {
    const problem = refuseInput(input);
    if (problem) return problem;

    if (input.confirm) {
      const [list, messaging] = await Promise.all([askList(call), askClock(call)]);
      if (!list.ok) return fromRoute(list);
      const { newest, sent } = earlierOnes(input.text, list);
      if (sent && sent.id !== input.repeatOf) return alreadySent(sent, clockOf(messaging));
      return sendAnswer(await call(broadcastsRoute.POST, {
        method: "POST",
        route: "/api/broadcasts",
        headers: { "idempotency-key": sendKey(input.text, newest) },
        body: { name: input.name, text: input.text, segment: input.sendTo, ...(input.startAt ? { scheduleStart: input.startAt } : {}) },
      }), clockOf(messaging));
    }

    const [look, list] = await Promise.all([lookAhead(input, call), askList(call)]);
    if (look.refusal) return look.refusal;
    if (!list.ok) return fromRoute(list);
    const { sent } = earlierOnes(input.text, list);
    if (sent && sent.id !== input.repeatOf) return alreadySent(sent, look.clock);
    if (look.blocked) return refuseWith("not_possible_now", look.blocked, look.fields);

    const { check, clock, accounts, withLine, fields } = look;
    const notes = textNotes(input.text, withLine);
    const people = countPeople(check.willMessage);
    const what = check.startsLater
      ? `This would schedule the message in textAsSent for ${clock.words(check.startsAt)}. Its people are chosen then, from ${accountWords(accounts)}: right now that would be ${people}.`
      : `This would send the message in textAsSent to ${people} right now, from ${accountWords(accounts)}.`;
    return askFirst(`${what} Each of them gets exactly that text, and a message that went out cannot be taken back.`, {
      textAsSent: asItGoesOut(input.text, withLine),
      ...fields,
      lines: [...look.facts, ...notes.lines],
      warnings: [
        ...(sent ? [`The broadcast “${sent.name}” (${STATUS_WORDS[sent.status].toLowerCase()}) has the same message, so people can get it twice.`] : []),
        ...notes.warnings,
        ...look.warnings,
      ],
    });
  },
});

const cancelBroadcast = defineTool({
  name: "cancel_broadcast",
  title: "Stop a broadcast",
  description: "Stops a broadcast that is scheduled or still going out, at once. Messages that already went out stay where they are, and the answer says whether anybody got it. It cannot be started again; create_broadcast makes a new one. For owners and admins.",
  access: "write",
  destructive: true,
  input: { broadcastId: broadcastIdField.describe("The broadcast's id, from list_broadcasts or create_broadcast.") },
  async run({ broadcastId }, { call }) {
    const result = await call(broadcastRoute.PATCH, { method: "PATCH", route: "/api/broadcasts/[id]", params: { id: broadcastId }, body: { status: "CANCELLED" } });
    const row = dataOf(result) as BroadcastRecord;
    if (result.status === 409) return refuseWith("already_ended", "This broadcast had already ended, so there was nothing to stop.", { broadcast: broadcastRow(row) });
    if (!result.ok) return fromRoute(result);
    const underWay = Math.max(0, row.total - row.sent - row.failed - row.skipped);
    const message = reachedNobody(row) ? "Stopped before anybody got it." : [
      "Stopped. Nobody else gets it.",
      row.sent > 0 && `${countPeople(row.sent)} already got it.`,
      underWay > 0 && `For ${countPeople(underWay)} it was being sent at that moment, so it can still arrive.`,
      row.failed > 0 && `For ${countPeople(row.failed)} sending failed or was never confirmed, so some of them may have got it.`,
    ].filter(Boolean).join(" ");
    return answer({ done: true, message, broadcast: broadcastRow(row) });
  },
});

export const BROADCAST_TOOLS = [checkAudience, listBroadcasts, createBroadcast, cancelBroadcast];
