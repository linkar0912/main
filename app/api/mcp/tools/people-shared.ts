import { z } from "zod";

import * as membersRoute from "@/app/api/team/members/route";
import { conversationGroupOf } from "@/src/components/inbox/conversation-groups";
import type { InboxContact } from "@/src/components/inbox/types";
import type { McpToolResult } from "@/src/lib/admin/mcp/protocol";
import type { RouteResult } from "@/src/lib/mcp/call-route";
import { MESSAGING_WINDOW_MS } from "@/src/lib/messaging-window";

import { fromRoute, isRecord, refuse, type Fields, type ToolContext } from "../tool";

/** What the inbox and the contacts tools say in the same way. */

export const STAGES = ["new", "engaged", "qualified", "customer"] as const;

export const contactIdField = z.string().trim().min(1).max(128).describe("The person's contactId, from list_conversations or list_contacts.");
export const cursorField = z.string().min(1).optional().describe("For the next page: the cursor of the last answer, with the same filters again.");
export const assignToField = z.string().trim().min(1).max(320).optional().describe("The teammate who takes over: their email address, \"me\" for the user, or \"nobody\". A teammate is told about it.");

/** What a route puts under `data`. */
export function dataOf(result: RouteResult): Fields {
  return isRecord(result.body) && isRecord(result.body.data) ? result.body.data : {};
}

export function recordsOf(value: unknown): Fields[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** Without the fields that hold nothing. `false` and 0 say something and stay. */
export function withoutEmpty(fields: Fields): Fields {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0)));
}

/** A code of the app's as Claude reads and writes it: "CUSTOMER" is "customer". */
export function lower(value: unknown): string | undefined {
  return typeof value === "string" && value ? value.toLowerCase() : undefined;
}

/** A time as the routes take it, or null for one that names no time zone or no time at all. */
export function toIso(value: string): string | null {
  const at = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value.trim()) ? Date.parse(value.trim()) : Number.NaN;
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

/** A teammate's email address by id. Undefined when there is no id. */
export type NameOf = (userId: unknown) => string | undefined;

export function nameIn(team: readonly Fields[], { key }: ToolContext): NameOf {
  return (userId) => {
    if (typeof userId !== "string" || !userId) return undefined;
    if (userId === key.userId) return key.email;
    const email = team.find((member) => member.userId === userId)?.email;
    return typeof email === "string" ? email : "former_member";
  };
}

/** The same, asking for the team only when one of these ids is a teammate's. */
export async function nameOfThese(userIds: unknown[], context: ToolContext): Promise<NameOf> {
  if (!userIds.some((id) => typeof id === "string" && id && id !== context.key.userId)) return nameIn([], context);
  const result = await context.call(membersRoute.GET, { method: "GET", route: "/api/team/members" });
  // The rest of the answer is worth having without the names.
  return result.ok ? nameIn(recordsOf(isRecord(result.body) ? result.body.data : []), context) : (userId) => userId ? "teammate" : undefined;
}

/** Whom `assignTo` means, as the routes want it: an id, or null for nobody. */
export async function findTeammate(assignTo: string, { key, call }: ToolContext): Promise<{ userId: string | null } | { refusal: McpToolResult }> {
  const wanted = assignTo.trim().toLowerCase();
  if (wanted === "nobody") return { userId: null };
  if (wanted === "me" || wanted === key.email.toLowerCase()) return { userId: key.userId };
  const result = await call(membersRoute.GET, { method: "GET", route: "/api/team/members" });
  if (!result.ok) return { refusal: fromRoute(result) };
  const team = recordsOf(isRecord(result.body) ? result.body.data : []);
  const found = team.find((member) => lower(member.email) === wanted);
  if (typeof found?.userId === "string") return { userId: found.userId };
  return { refusal: refuse("unknown_teammate", "Nobody in this workspace has that email address, so nothing was changed. Use one of these teammates, \"me\" or \"nobody\".", { teammates: team.map((member) => member.email) }) };
}

/** Why automations are silent for a person, and until when. */
export function pauseRow(pause: unknown, nameOf: NameOf): Fields | undefined {
  if (!isRecord(pause)) return undefined;
  return withoutEmpty({
    because: pause.kind === "manual_reply" ? "reply_by_hand" : "handed_over",
    until: pause.until ?? "someone_resumes",
    since: pause.since,
    by: nameOf(pause.byUserId),
    reason: pause.reason,
  });
}

/** Whether a reply can go out to them now. */
export function replyRow(row: Fields): Fields {
  const wroteAt = typeof row.lastMessageAt === "string" ? Date.parse(row.lastMessageAt) : Number.NaN;
  return {
    canReply: row.canMessage === true,
    ...(row.canMessage === true
      ? Number.isNaN(wroteAt) ? {} : { replyUntil: new Date(wroteAt + MESSAGING_WINDOW_MS).toISOString() }
      : { cannotReplyBecause: row.optedOut ? "opted_out" : "no_message_from_them_in_24_hours" }),
    ...(row.optedOut ? { optedOut: true } : {}),
  };
}

/** One conversation as the inbox shows it, without what only a screen needs. */
export function conversationRow(row: Fields, nameOf: NameOf, { severalAccounts = false } = {}): Fields {
  return withoutEmpty({
    contactId: row.id,
    username: row.username,
    ...(severalAccounts ? { instagramAccountId: row.accountId } : {}),
    theirLastMessage: row.preview,
    theirLastMessageAt: row.lastMessageAt,
    waitingForAnswer: conversationGroupOf(row as InboxContact) === "waiting",
    unread: row.unread === true,
    status: row.inboxStatus === "CLOSED" ? "closed" : "open",
    ...replyRow(row),
    owner: nameOf(row.assigneeUserId),
    stage: lower(row.leadStatus),
    tags: row.tags,
    ...(row.favorite ? { starred: true } : {}),
    remindAt: row.reminderAt,
    automationsPaused: pauseRow(row.pause, nameOf),
  });
}
