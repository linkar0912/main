import { describeContactPause } from "./automation/contact-pause";
import { presentInboxText } from "./inbox";
import { isWithinMessagingWindow } from "./messaging-window";
import { hasCachedInstagramAvatar } from "./meta/username-resolver";
import type { AutomationContactRecord, AutomationParticipantRecord, AutomationRepository, InboxContactRow, WebhookEventRecord } from "./repository";

/** Events that are something the person wrote or tapped in the chat, unlike a mention in their story. */
const WRITTEN_EVENT_TYPES = new Set(["message.received", "quick_reply.received", "postback.received"]);
/** Enough to look past a few story mentions. */
export const RECENT_EVENTS = 5;

/** The words that mean STOP live with the engine: a lot to load, so only when somebody has opted out. */
const loadOptOutWords = () => import("./automation/runner").then(({ isOptOutCommand }) => isOptOutCommand);

/**
 * After a STOP a teammate may answer by hand once the person has written
 * again, and their latest message is not another STOP. `events` are newest first.
 */
export async function hasWrittenSinceOptOut(contact: Pick<AutomationContactRecord, "suppressedAt">, events: WebhookEventRecord[]): Promise<boolean> {
  const latest = events.find((event) => WRITTEN_EVENT_TYPES.has(event.eventType));
  if (!contact.suppressedAt || !latest) return false;
  // Meta's own time: messages can arrive here in another order than they were written.
  const { timestamp, text } = latest.payload;
  const writtenAt = typeof timestamp === "number" ? timestamp : Date.parse(latest.receivedAt);
  if (!(writtenAt > Date.parse(contact.suppressedAt))) return false;
  return typeof text !== "string" || !(await loadOptOutWords())(text);
}

/** The opted-out people on a page whom a teammate may answer now. */
export async function answerableAfterOptOut(repository: AutomationRepository, rows: InboxContactRow[]): Promise<Set<string>> {
  const optedOut = rows.filter(({ record, latestInboundAt }) => record.suppressedAt && isWithinMessagingWindow(latestInboundAt));
  if (optedOut.length === 0) return new Set();
  const isOptOut = await loadOptOutWords();
  const answers = await Promise.all(optedOut.filter(({ preview }) => !isOptOut(preview)).map(async ({ record }) => {
    const { records } = await repository.listInboundEventsForRecipient(
      record.workspaceId, record.instagramAccountId, record.igScopedUserId, { limit: RECENT_EVENTS },
    );
    return await hasWrittenSinceOptOut(record, records) ? [record.id] : [];
  }));
  return new Set(answers.flat());
}

/** One person as the inbox screen shows them, in the list and beside their conversation. */
export function presentInboxContact(
  { record, preview, latestInboundAt, unread, lastMessageDirection }: InboxContactRow,
  options: {
    username?: string;
    apiVersion: string;
    answerable: ReadonlySet<string>;
    participant?: Pick<AutomationParticipantRecord, "pausedAt" | "pausedReason" | "pausedByUserId"> | null;
  },
) {
  const now = Date.now();
  const pause = describeContactPause(record, options.participant, now);
  return {
    id: record.id,
    username: options.username,
    avatarUrl: hasCachedInstagramAvatar(record, options.apiVersion) ? `/api/contacts/${record.id}/avatar` : "",
    preview: presentInboxText(preview),
    lastMessageAt: latestInboundAt ?? record.lastSeenAt,
    canMessage: isWithinMessagingWindow(latestInboundAt, now) && (!record.suppressedAt || options.answerable.has(record.id)),
    ...(record.suppressedAt ? { optedOut: true } : {}),
    unread,
    // Who spoke last, so a read but unanswered conversation stays in
    // "Waiting on you" after a reload.
    ...(lastMessageDirection ? { lastMessageDirection: lastMessageDirection === "INBOUND" ? "inbound" as const : "outbound" as const } : {}),
    leadStatus: record.leadStatus,
    tags: record.tags,
    inboxStatus: record.inboxStatus,
    favorite: record.inboxFavorite,
    reminderAt: record.inboxReminderAt,
    assigneeUserId: record.assigneeUserId,
    /** Which of the workspace's Instagram accounts they write to. */
    accountId: record.instagramAccountId,
    ...(pause ? { pause } : {}),
    // For tabs opened before `pause` existed.
    ...(record.automationsPausedUntil && Date.parse(record.automationsPausedUntil) > now
      ? { automationsPausedUntil: record.automationsPausedUntil }
      : {}),
  };
}
