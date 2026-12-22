import type { RecordInboundEventInput } from "../repository";
import type { NormalizedEvent } from "./types";

/** Events that are a person writing to the account; a comment makes nobody a contact. */
const FROM_A_CONTACT: NormalizedEvent["type"][] = [
  "message.received",
  "quick_reply.received",
  "postback.received",
  "optin.received",
  "referral.received",
  "story_mention.received",
];

/** Postgres takes neither a zero character nor half an emoji in JSON, and a message must not be lost over one. */
export function storableText(text: string): string {
  return text.toWellFormed().replaceAll("\u0000", "");
}

/** What is kept of an event: the inbox shows it, and a replay from the console starts from it. */
export function inboundEvent(event: NormalizedEvent, receivedAt: number): RecordInboundEventInput {
  const details = {
    accountId: event.accountId,
    storyId: event.storyId,
    interactionPayload: event.interactionPayload,
    recipientId: event.recipientId,
    senderUsername: event.senderUsername,
    mediaId: event.mediaId,
    adMediaId: event.adMediaId,
    commentId: event.commentId,
    referral: event.referral,
    attachmentType: event.attachmentType,
    attachmentUrl: event.attachmentUrl,
  };
  return {
    instagramAccountId: event.accountId,
    providerEventId: event.id,
    eventType: event.type,
    receivedAt: new Date(receivedAt).toISOString(),
    payload: {
      ...Object.fromEntries(Object.entries(details).flatMap(([name, value]) => value ? [[name, storableText(value)]] : [])),
      text: storableText(event.text ?? ""),
      replayVersion: 1,
      timestamp: event.timestamp,
    },
    ...(event.recipientId && FROM_A_CONTACT.includes(event.type)
      ? { contact: { igScopedUserId: event.recipientId, seenAt: new Date(event.timestamp).toISOString() } }
      : {}),
  };
}
