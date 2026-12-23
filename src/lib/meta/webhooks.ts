import { createHash } from "node:crypto";
import type { NormalizedEvent } from "../automation/types";
import type { UnsentMessage } from "../repository";

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null ? (value as JsonRecord) : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function payloadValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

/**
 * Meta sends `entry.time` and comment `created_time` in Unix seconds for
 * changes-based webhooks, while messaging `timestamp` is already in
 * milliseconds. Everything downstream (private-reply window, quiet hours,
 * campaign messaging windows) works in milliseconds, so normalize every
 * timestamp here. Idempotent for values that are already milliseconds.
 */
function unixTimestampMs(value: unknown, fallback: number): number {
  const timestamp = numberValue(value, fallback);
  return timestamp < 10_000_000_000 ? timestamp * 1_000 : timestamp;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const object = record(value);
  if (object) {
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function messagingEventId(accountId: string, timestamp: number, item: JsonRecord): string {
  return createHash("sha256")
    .update(`${accountId}\0${timestamp}\0${stableJson(item)}`)
    .digest("base64url");
}

function interactionEventId(
  accountId: string,
  kind: "optin" | "referral",
  recipientId: string,
  timestamp: number,
  interactionPayload: string | undefined,
): string {
  return createHash("sha256")
    .update(`${accountId}\0${kind}\0${recipientId}\0${timestamp}\0${interactionPayload ?? ""}`)
    .digest("base64url");
}

/**
 * Story mentions arrive inside the regular `messages` webhook as a message attachment
 * of type `story_mention` (payload.story carries the story media id/URL). Returns the
 * attachment record when the message is a story mention.
 */
function storyMentionAttachment(message: JsonRecord): JsonRecord | null {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  for (const attachmentValue of attachments) {
    const attachment = record(attachmentValue);
    if (attachment && stringValue(attachment.type) === "story_mention") return attachment;
  }
  return null;
}

/**
 * DMs without text (photos, reels, voice notes, stickers, hearts) are still
 * messages. Keep the first attachment's kind and link so the inbox can show
 * what was sent instead of an empty bubble. Automations keep matching on
 * `text` alone.
 */
export function messageAttachment(message: JsonRecord): { attachmentType: string; attachmentUrl?: string } | undefined {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  const first = record(attachments[0]);
  const type = stringValue(first?.type) ?? (message.is_unsupported === true ? "unsupported" : undefined);
  if (!type) return undefined;
  const url = stringValue(record(first?.payload)?.url);
  return { attachmentType: type.slice(0, 40), ...(url && /^https:\/\//.test(url) ? { attachmentUrl: url.slice(0, 2000) } : {}) };
}

/**
 * Somebody new has no chat to open yet, so Meta says where they came from (a
 * referral link, an ad) inside their first message or tap. A product from the
 * account's shop arrives in the same place and is no referral.
 */
function carriedReferral(message: JsonRecord): { referral?: string } {
  const details = record(message.referral);
  const referral = stringValue(details?.ref) ?? stringValue(details?.ad_id);
  return referral ? { referral } : {};
}

/** Messages taken back in Instagram, by the person or by the account itself. */
export function normalizeUnsentMessages(payload: unknown): UnsentMessage[] {
  const entries = record(payload)?.entry;
  return (Array.isArray(entries) ? entries : []).flatMap((entryValue) => {
    const entry = record(entryValue);
    const accountId = stringValue(entry?.id);
    const messaging = Array.isArray(entry?.messaging) ? entry.messaging : [];
    return messaging.flatMap((itemValue) => {
      const item = record(itemValue);
      const message = record(item?.message);
      const messageId = stringValue(message?.mid);
      const senderId = stringValue(record(item?.sender)?.id);
      const byAccount = senderId === accountId;
      const personId = byAccount ? stringValue(record(item?.recipient)?.id) : senderId;
      if (message?.is_deleted !== true || !accountId || !messageId || !personId || personId === accountId) return [];
      return [{ messageId, accountId, personId, byAccount, timestamp: unixTimestampMs(item?.timestamp, Date.now()) }];
    });
  });
}

export function normalizeWebhook(payload: unknown): NormalizedEvent[] {
  const root = record(payload);
  const entries = Array.isArray(root?.entry) ? root.entry : [];
  const events: NormalizedEvent[] = [];

  for (const entryValue of entries) {
    const entry = record(entryValue);
    if (!entry) continue;
    const accountId = stringValue(entry.id);
    if (!accountId) continue;
    const entryTime = unixTimestampMs(entry.time, Date.now());

    const changes = [
      ...(Array.isArray(entry.changes) ? entry.changes : []),
      ...(entry.field === "comments" || entry.field === "live_comments"
        ? [{ field: entry.field, value: entry.value }]
        : []),
    ];
    for (const changeValue of changes) {
      const change = record(changeValue);
      if (!change || (change.field !== "comments" && change.field !== "live_comments")) continue;
      const value = record(change.value);
      if (!value) continue;
      const commentId = stringValue(value.id);
      if (!commentId) continue;
      const media = record(value.media);
      const mediaId = stringValue(media?.id) ?? stringValue(value.media_id);
      // On an ad for a post that is the ad's own id; people pick the post.
      const promotedPostId = stringValue(media?.original_media_id);
      const from = record(value.from);
      // Skip comments authored by the connected business account itself. v2 posts a
      // *public* comment reply (unlike v1's private-only reply), so if Meta ever
      // delivers a webhook for the business's own reply and its text happens to match
      // a campaign keyword, treating it as inbound would create a self-triggering loop
      // of public replies. Mirrors the sender/recipient echo-skip used for messaging below.
      if (stringValue(from?.id) === accountId) continue;
      events.push({
        id: commentId,
        accountId,
        type: "comment.created",
        text: stringValue(value.text) ?? "",
        commentId,
        mediaId: promotedPostId ?? mediaId,
        ...(promotedPostId && mediaId && mediaId !== promotedPostId ? { adMediaId: mediaId } : {}),
        recipientId: stringValue(from?.id),
        ...(stringValue(from?.username) ? { senderUsername: stringValue(from?.username) } : {}),
        timestamp: unixTimestampMs(value.created_time, entryTime),
      });
    }

    const messaging = Array.isArray(entry.messaging) ? entry.messaging : [];
    for (const messagingValue of messaging) {
      const item = record(messagingValue);
      if (!item) continue;
      const sender = record(item.sender);
      const recipient = record(item.recipient);
      const message = record(item.message);
      const postback = record(item.postback);
      const optin = record(item.optin);
      const referral = record(item.referral);
      const timestamp = unixTimestampMs(item.timestamp, entryTime);
      const recipientId = stringValue(sender?.id);
      const professionalAccountIsRecipient = stringValue(recipient?.id) === accountId;
      const senderIsExternal = recipientId !== accountId;
      const inbound = recipientId && professionalAccountIsRecipient && senderIsExternal;

      if (
        message &&
        inbound &&
        message.is_echo !== true &&
        message.is_self !== true &&
        message.is_deleted !== true &&
        // A notice of Meta's own Business Agent; nobody wrote it.
        message.admin_text === undefined
      ) {
        const messageId = stringValue(message.mid) ?? messagingEventId(accountId, timestamp, item);
        const storyAttachment = storyMentionAttachment(message);
        if (storyAttachment) {
          // A story mention is its own trigger type - emit it instead of a plain
          // message so story-mention flows own the reply and default responders
          // do not double-fire on the same notification.
          const payload = record(storyAttachment.payload);
          const story = record(payload?.story);
          events.push({
            id: messageId,
            accountId,
            type: "story_mention.received",
            text: stringValue(message.text) ?? "",
            ...(story?.id ? { mediaId: stringValue(story.id) } : {}),
            recipientId,
            timestamp,
          });
          continue;
        }
        const quickReply = record(message.quick_reply);
        const interactionPayload = payloadValue(quickReply?.payload);
        // A reply to one of the account's Stories arrives as an ordinary DM with
        // `reply_to.story`; it stays a message (inbox, keyword flows) and carries
        // the story id so story-reply flows can pick it up.
        const storyId = stringValue(record(record(message.reply_to)?.story)?.id);
        events.push({
          id: messageId,
          accountId,
          type: interactionPayload !== undefined ? "quick_reply.received" : "message.received",
          text: stringValue(message.text) ?? "",
          ...(interactionPayload !== undefined ? { interactionPayload } : {}),
          ...(storyId ? { storyId } : {}),
          ...messageAttachment(message),
          ...carriedReferral(message),
          recipientId,
          timestamp,
        });
      } else if (postback && inbound) {
        const interactionPayload = payloadValue(postback.payload);
        events.push({
          id: stringValue(postback.mid) ?? messagingEventId(accountId, timestamp, item),
          accountId,
          type: "postback.received",
          text: stringValue(postback.title) ?? stringValue(postback.payload) ?? "",
          ...(interactionPayload !== undefined ? { interactionPayload } : {}),
          ...carriedReferral(postback),
          recipientId,
          timestamp,
        });
      } else if (optin && inbound) {
        const interactionPayload = payloadValue(optin.ref);
        events.push({
          id: interactionEventId(accountId, "optin", recipientId, timestamp, interactionPayload),
          accountId,
          type: "optin.received",
          text: interactionPayload ?? "",
          ...(interactionPayload !== undefined ? { interactionPayload } : {}),
          recipientId,
          timestamp,
        });
      } else if (referral && inbound) {
        const interactionPayload = payloadValue(referral.ref);
        events.push({
          id: interactionEventId(accountId, "referral", recipientId, timestamp, interactionPayload),
          accountId,
          type: "referral.received",
          text: interactionPayload ?? "",
          ...(interactionPayload !== undefined ? { interactionPayload } : {}),
          recipientId,
          timestamp,
        });
      }
    }
  }

  return events;
}
