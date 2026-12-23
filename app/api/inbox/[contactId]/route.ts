import { NextResponse } from "next/server";
import { z } from "zod";
import { describeContactPause, type ContactPause } from "@/src/lib/automation/contact-pause";
import { MANUAL_REPLY_PAUSE_MS, MANUAL_REPLY_REASON } from "@/src/lib/automation/manual-reply";
import { executeOutboundDelivery, type DeliveryExecutionResult } from "@/src/lib/automation/outbound-delivery";
import { getValidatedSession } from "@/src/lib/auth/session";
import { getServerEnv } from "@/src/lib/env";
import { EntitlementError, getEntitlementService } from "@/src/lib/entitlements/service";
import { entitlementErrorResponse } from "@/src/lib/entitlements/http";
import { createId } from "@/src/lib/id";
import { logger } from "@/src/lib/logger";
import { tellNewOwner } from "@/src/lib/contact-assignment";
import { decodeInboxCursor, encodeInboxCursor } from "@/src/lib/inbox-cursor";
import { buildConversation } from "@/src/lib/inbox";
import { answerableAfterOptOut, hasWrittenSinceOptOut, presentInboxContact, RECENT_EVENTS } from "@/src/lib/inbox-contact";
import { manualReplyKey, replyProblem, type ReplyOutcome } from "@/src/lib/inbox-reply";
import { isWithinMessagingWindow } from "@/src/lib/messaging-window";
import { MetaApiError, MetaClient } from "@/src/lib/meta/client";
import { tooLong } from "@/src/lib/meta/message-limits";
import type { MetaMessage } from "@/src/lib/meta/types";
import { cachedInstagramUsername } from "@/src/lib/meta/username-resolver";
import { getRepository } from "@/src/lib/repository-provider";
import { unsealSecret } from "@/src/lib/security/secrets";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";
const getQuerySchema = z.object({ cursor: z.string().min(1).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }).strict();
const patchSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("mark_read") }).strict(),
  z.object({ action: z.literal("assignment_seen") }).strict(),
  z.object({ action: z.literal("set_status"), status: z.enum(["OPEN", "CLOSED"]) }).strict(),
  z.object({ action: z.literal("set_favorite"), favorite: z.boolean() }).strict(),
  z.object({ action: z.literal("set_reminder"), reminderAt: z.iso.datetime({ offset: true }).nullable() }).strict(),
  z.object({
    action: z.literal("set_assignment"),
    assigneeUserId: z.string().trim().min(1).max(128).nullable(),
    /** The owner on screen when the new one was picked. */
    from: z.string().max(128).nullable().optional(),
  }).strict(),
]);
type Context = { params: Promise<{ contactId: string }> };

// The merged conversation is ordered (at DESC, id DESC). At one timestamp
// every `wevent_` id sorts above every `delivery_` id, so a page boundary on
// a delivery row has already shown all inbound rows of that millisecond, and
// a boundary on an inbound row has shown none of that millisecond's
// deliveries. The repositories apply an id tie-break only when the cursor id
// carries their own prefix, so the other table gets one of two sentinels:
//   "~"        - no tie-break: keep every row at the boundary timestamp.
//   "wevent_"  - a bare prefix sorts below every real wevent id, so the
//                tie-break drops every inbound row at the boundary timestamp.
const INCLUDE_BOUNDARY_ROWS = "~";
const EXCLUDE_INBOUND_BOUNDARY_ROWS = "wevent_";

function scopedMessageCursors(cursor: string): { outbound: string; inbound: string } {
  try {
    const decoded = decodeInboxCursor(cursor, "messages");
    if (decoded.id.startsWith("delivery_")) {
      return {
        outbound: cursor,
        inbound: encodeInboxCursor({ kind: "messages", at: decoded.at, id: EXCLUDE_INBOUND_BOUNDARY_ROWS }),
      };
    }
    if (decoded.id.startsWith("wevent_")) {
      return {
        outbound: encodeInboxCursor({ kind: "messages", at: decoded.at, id: INCLUDE_BOUNDARY_ROWS }),
        inbound: cursor,
      };
    }
  } catch {
    // Let the repositories surface the canonical invalid_cursor error.
  }
  return { outbound: cursor, inbound: cursor };
}

type MessagePosition = { at: string; id: string };

/** Conversation order, newest first. Negative = `left` comes first. */
function newestFirst(left: MessagePosition, right: MessagePosition): number {
  return right.at.localeCompare(left.at) || right.id.localeCompare(left.id);
}

export async function GET(request: Request, context: Context) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const parsed = getQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) return NextResponse.json({ error: "Invalid conversation query" }, { status: 400 });
  const { contactId } = await context.params;
  const repository = getRepository();
  const contact = await repository.getContactById(session.workspaceId, contactId);
  if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404 });

  try {
    const pageSize = parsed.data.limit + 1;
    const scoped = parsed.data.cursor ? scopedMessageCursors(parsed.data.cursor) : undefined;
    const [deliveries, events, own, participant] = await Promise.all([
      repository.listOutboundDeliveriesForRecipientPage(session.workspaceId, contact.instagramAccountId, contact.igScopedUserId, { limit: pageSize, ...(scoped ? { cursor: scoped.outbound } : {}) }),
      repository.listInboundEventsForRecipient(session.workspaceId, contact.instagramAccountId, contact.igScopedUserId, { limit: pageSize, ...(scoped ? { cursor: scoped.inbound } : {}) }),
      repository.listInboxContacts(session.workspaceId, { contactId, limit: 1, sort: "newest", now: new Date().toISOString() }),
      repository.findPausedParticipant(session.workspaceId, contact.instagramAccountId, contact.igScopedUserId),
    ]);
    const apiVersion = getServerEnv().metaApiVersion;
    const answerable = await answerableAfterOptOut(repository, own.rows);
    const newest = buildConversation(contact, deliveries.records, events.records).sort(newestFirst);
    // A source that still has more rows is only fully known down to its last
    // fetched row. Anything older could be missing that source's rows, so it
    // waits for the next page - otherwise rows dropped by buildConversation
    // (no text, other identity) could let the page reach past that boundary
    // and skip messages. The newest such boundary is where knowledge ends.
    const lastDelivery = deliveries.nextCursor ? deliveries.records.at(-1) : undefined;
    const lastEvent = events.nextCursor ? events.records.at(-1) : undefined;
    const boundary = [
      ...(lastDelivery ? [{ at: lastDelivery.createdAt, id: lastDelivery.id }] : []),
      ...(lastEvent ? [{ at: lastEvent.receivedAt, id: lastEvent.id }] : []),
    ].sort(newestFirst)[0];
    const known = boundary ? newest.filter((message) => newestFirst(message, boundary) <= 0) : newest;
    const visibleNewest = known.slice(0, parsed.data.limit);
    // Resume after the last shown message when the page filled up; otherwise
    // after the boundary, so a page whose rows were all dropped still hands
    // back a cursor instead of ending the conversation early.
    const resumeAt = known.length > parsed.data.limit ? visibleNewest.at(-1) : boundary;
    return NextResponse.json({ data: {
      // The same row as in the list, for a chat opened by a link or by search.
      contact: own.rows.map((row) => presentInboxContact(row, {
        username: row.record.instagramUsername ?? cachedInstagramUsername(row.record, apiVersion), apiVersion, answerable, participant,
      }))[0],
      messages: visibleNewest.reverse(),
      ...(resumeAt ? { nextCursor: encodeInboxCursor({ kind: "messages", at: resumeAt.at, id: resumeAt.id }) } : {}),
    } });
  } catch (error) {
    const invalidCursor = error instanceof Error && error.message === "invalid_cursor";
    return NextResponse.json({ error: invalidCursor ? "Invalid cursor" : "Could not load conversation" }, { status: invalidCursor ? 400 : 500 });
  }
}

export async function PATCH(request: Request, context: Context) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const parsed = patchSchema.safeParse(await readJson(request).catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid inbox operation" }, { status: 400 });
  const { contactId } = await context.params;
  const repository = getRepository();
  const contact = await repository.getContactById(session.workspaceId, contactId);
  if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
  if (parsed.data.action === "assignment_seen") {
    await repository.markAssignmentNoticeSeen(session.workspaceId, contactId, session.userId, new Date().toISOString());
    return NextResponse.json({ data: { seen: true } });
  }
  if (parsed.data.action === "set_assignment") {
    const { assigneeUserId, from } = parsed.data;
    const members = await repository.listMembers(session.workspaceId);
    if (assigneeUserId && !members.some((member) => member.userId === assigneeUserId)) return NextResponse.json({ error: "Assignee is not a workspace member" }, { status: 400 });
    const assigned = await repository.updateContactProfile(
      session.workspaceId, contactId, { assigneeUserId }, from === undefined ? undefined : { assigneeUserId: from },
    );
    if (!assigned) {
      const current = await repository.getContactById(session.workspaceId, contactId);
      if (!current) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
      const owner = members.find((member) => member.userId && member.userId === current.assigneeUserId)?.email;
      return NextResponse.json({
        error: `Someone else changed the owner meanwhile. ${owner ? `This chat is with ${owner} now.` : "This chat has no owner now."}`,
        data: { contact: current },
      }, { status: 409 });
    }
    if (assigned.assigneeUserId !== contact.assigneeUserId) {
      await tellNewOwner(repository, { contact: assigned, by: { userId: session.userId, email: session.email }, members, at: new Date() });
    }
    return NextResponse.json({ data: { contact: assigned } });
  }
  if (parsed.data.action === "set_reminder" && parsed.data.reminderAt
    && Date.parse(parsed.data.reminderAt) > Date.now() + 365 * 24 * 60 * 60 * 1_000) {
    return NextResponse.json({ error: "Reminder must be within one year" }, { status: 400 });
  }
  const patch = parsed.data.action === "mark_read" ? { action: "mark_read" as const, readAt: new Date().toISOString() } : parsed.data;
  const updated = await repository.updateInboxState(session.workspaceId, contactId, patch);
  return updated ? NextResponse.json({ data: { contact: updated } }) : NextResponse.json({ error: "Contact not found" }, { status: 404 });
}

/** A 4xx means "not sent" by itself; `outcome` says it where the status does not. */
function replyFailed(error: string, status: number, outcome?: ReplyOutcome) {
  return NextResponse.json({ error, ...(outcome ? { outcome } : {}) }, { status });
}

/**
 * Meta's own "no" says the reply was not sent. A broken answer (5xx, or a
 * timeout) says nothing, so the ledger must not count it as refused.
 */
function doubtBrokenAnswers(error: unknown): unknown {
  return error instanceof MetaApiError && (error.status >= 500 || error.status === 408)
    ? new MetaApiError(error.message, error.status, false, false, error.code, error.subcode, error.usage)
    : error;
}

export async function POST(request: Request, context: Context) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { contactId } = await context.params;
  const body = await readJson(request).catch(() => null);
  const text = typeof (body as { text?: unknown } | null)?.text === "string" ? (body as { text: string }).text.trim() : "";
  if (!text) return NextResponse.json({ error: "Message text is required" }, { status: 400 });
  const problem = tooLong(text);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  const env = getServerEnv();
  if (!env.metaTokenEncryptionKey) return NextResponse.json({ error: "Instagram messaging is not configured" }, { status: 503 });
  const repository = getRepository();
  const rawIdempotencyKey = request.headers.get("idempotency-key")?.trim();
  const knownKey = rawIdempotencyKey && /^[a-zA-Z0-9_-]{1,100}$/.test(rawIdempotencyKey) ? rawIdempotencyKey : undefined;
  const deliveryKey = manualReplyKey(session.workspaceId, contactId, knownKey ?? createId("reply"));
  // The contact lookup and the connection list are independent; the window
  // check needs the contact's ids. Running the reads side by side keeps the
  // pre-send validation to two round trips instead of four.
  const [contact, connections, earlier] = await Promise.all([
    repository.getContactById(session.workspaceId, contactId),
    repository.listConnections(session.workspaceId),
    knownKey ? repository.getOutboundDelivery(deliveryKey) : null,
  ]);
  if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404 });

  let result: DeliveryExecutionResult;
  if (earlier?.state === "SENT") {
    result = { status: "SENT", reused: true, deliveryId: earlier.id };
  } else if (earlier?.state === "UNKNOWN") {
    result = { status: "UNKNOWN", error: earlier.lastError ?? "", reused: true };
  } else if (earlier?.state === "CLAIMED") {
    result = { status: "BUSY" };
  } else {
    // Nothing went out under this key yet, so today's rules decide.
    const inbound = await repository.listInboundEventsForRecipient(
      session.workspaceId, contact.instagramAccountId, contact.igScopedUserId, { limit: contact.suppressedAt ? RECENT_EVENTS : 1 },
    );
    if (contact.suppressedAt && !await hasWrittenSinceOptOut(contact, inbound.records)) {
      return replyFailed("This person opted out of messages. You can reply once they write to you again.", 409);
    }
    if (!isWithinMessagingWindow(inbound.records[0]?.receivedAt)) return replyFailed("The 24-hour Instagram reply window has closed", 409);

    const connection = connections.find((candidate) => candidate.igUserId === contact.instagramAccountId && candidate.status === "CONNECTED");
    if (!connection) return replyFailed("The Instagram account is not connected", 409);
    let accessToken: string;
    try {
      accessToken = unsealSecret(connection.accessTokenEncrypted, env.metaTokenEncryptionKey);
    } catch {
      return replyFailed("The Instagram account has to be connected again in Settings", 409);
    }

    if (earlier?.state === "FAILED") await repository.reopenRefusedReply(deliveryKey, new Date().toISOString());
    const client = new MetaClient({ apiVersion: env.metaApiVersion });
    result = await executeOutboundDelivery({
      deliveryKey, workspaceId: session.workspaceId, kind: "MANUAL_INBOX", recipientId: contact.igScopedUserId,
      instagramAccountId: contact.instagramAccountId, payload: { type: "text" as const, text }, claimLeaseMs: 30_000, repository,
    }, async (message) => {
      try {
        return await client.sendDirectMessage({ igUserId: connection.igUserId, accessToken }, contact.igScopedUserId, message as MetaMessage);
      } catch (error) {
        throw doubtBrokenAnswers(error);
      }
    });
  }

  if (result.status === "BUSY") return replyFailed("This message is still being sent. It shows here once Instagram has answered.", 409, "sending");
  if (result.status === "FAILED" && result.reason === "QUOTA_REJECTED") {
    const limit = await getEntitlementService().getMonthlyDeliveryLimit(session.workspaceId);
    return entitlementErrorResponse(new EntitlementError("limit_reached", "deliveries", undefined, limit ?? undefined))!;
  }
  if (result.status === "FAILED" && result.reason === "ACCOUNT_PAUSED") {
    // Linkar held it without calling Instagram, because Meta has limited the
    // account. The reason is Linkar's own sentence, with how long is left.
    return replyFailed(result.error, 409);
  }
  if (result.status === "FAILED" || result.status === "UNKNOWN") {
    // Provider text can be localized, carry ids, or describe our token setup;
    // keep it in the logs (and the delivery ledger) and give people a sentence.
    logger.warn("Manual inbox reply was not delivered", {
      workspaceId: session.workspaceId,
      contactId: contact.id,
      status: result.status,
      error: result.error,
    });
    return replyFailed(replyProblem(result.status, result.error), 502, result.status === "UNKNOWN" ? "unconfirmed" : "refused");
  }
  const sentAt = earlier?.sentAt ?? new Date().toISOString();
  // A teammate is talking to this person now; keep automations out of the
  // conversation until the pause ends or someone resumes them.
  const automationsPausedUntil = new Date(Date.parse(sentAt) + MANUAL_REPLY_PAUSE_MS).toISOString();
  const standing = describeContactPause(contact, null, Date.parse(sentAt));
  // A handoff lasts until someone resumes; a reply does not shorten it.
  const pause: ContactPause = standing && !standing.until
    ? standing
    : { kind: "manual_reply", until: automationsPausedUntil, since: sentAt, byUserId: session.userId };
  await Promise.all([
    repository.pauseContactAutomations(
      session.workspaceId, contact.instagramAccountId, contact.igScopedUserId, automationsPausedUntil, MANUAL_REPLY_REASON,
      { userId: session.userId, atIso: sentAt },
    ).catch(() => false),
    // Replying re-opens a closed conversation, server-side, so every
    // teammate's inbox agrees on its status.
    contact.inboxStatus === "OPEN"
      ? Promise.resolve(null)
      : repository.updateInboxState(session.workspaceId, contact.id, { action: "set_status", status: "OPEN" }).catch(() => null),
  ]);
  // The id must be the OutboundDelivery id: that is what GET returns for this
  // message, so the optimistic bubble and the refetched one dedupe.
  return NextResponse.json({ data: {
    message: { id: result.deliveryId ?? deliveryKey, direction: "outbound", text, at: sentAt, status: "sent" },
    automationsPausedUntil,
    pause,
    inboxStatus: "OPEN",
  } }, { status: 201 });
}
