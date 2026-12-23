import { createHash } from "node:crypto";
import { messageAttachment } from "../meta/webhooks";
import type { AutomationRepository, OutboundDeliveryRecord } from "../repository";
import { withoutBroadcastOptOutLine } from "./broadcast-opt-out";
import { withoutLinkarLine } from "./linkar-line";
import { storableText } from "../storable";

/**
 * How long automations stay silent for someone after a teammate replies to
 * them by hand. Long enough to cover a real conversation; "Resume automations"
 * in the inbox ends it early.
 */
export const MANUAL_REPLY_PAUSE_MS = 12 * 60 * 60 * 1_000;
/** How far back an echo is compared against automated sends. */
const MATCH_WINDOW_MS = 15 * 60 * 1_000;
export const MANUAL_REPLY_REASON = "manual_reply";
const RECENT_TEXT_WINDOW_MS = 5 * 60 * 1_000;
/** How many of the latest messages to someone a reply is compared with. */
const RECENT_SENDS = 20;
/** Meta's clock may differ a little from Linkar's. */
const CLOCK_SLACK_MS = 10_000;
/** A send Instagram never answered for may still have gone out until its request gave up. */
const UNANSWERED_MS = 30_000;
/** Marks a reply typed in the Instagram app among those sent from Linkar's inbox. */
const TYPED_IN_APP = "instagram_app";

/** Every text string a delivery payload would put in a message, whatever its shape. */
function payloadTexts(value: unknown, depth = 0): string[] {
  if (depth > 4 || !value || typeof value !== "object") return [];
  const texts: string[] = [];
  for (const [key, entry] of Object.entries(value as JsonRecord)) {
    if ((key === "text" || key === "caption") && typeof entry === "string") texts.push(entry.trim());
    else if (entry && typeof entry === "object") texts.push(...payloadTexts(entry, depth + 1));
  }
  return texts;
}

/** A message the connected account sent, as echoed back by Meta. */
export type ManualReplyEcho = {
  messageId: string;
  accountId: string;
  /** The person the account wrote to. */
  recipientId: string;
  timestamp: number;
  /** When the webhook reached Linkar, the time a conversation is ordered by. */
  receivedAt?: number;
  /** Message text, when the echo carries one. */
  text?: string;
  /** A message with buttons: only software sends those, the Instagram app cannot. */
  hasButtons?: true;
  attachmentType?: string;
  attachmentUrl?: string;
};

export type ManualReplyOutcome =
  /** An automation sent it - nothing to do. */
  | "automated"
  /** A person on the team sent it - automations for this contact are paused. */
  | "paused"
  /** An automated send to this account is still settling; decide again shortly. */
  | "undecided"
  /** It is in the conversation, and nothing is paused: it came from Linkar's inbox, or the last attempt could not tell. */
  | "kept"
  | "ignored";

type JsonRecord = Record<string, unknown>;
const asRecord = (value: unknown): JsonRecord | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

/**
 * Pulls the account's own outgoing messages out of an Instagram webhook.
 * Meta echoes every message the account sends - from Linkar's automations,
 * from the Linkar inbox, and from the Instagram app - on the `messages` field.
 */
export function normalizeManualReplyEchoes(payload: unknown): ManualReplyEcho[] {
  const entries = asRecord(payload)?.entry;
  if (!Array.isArray(entries)) return [];
  const echoes: ManualReplyEcho[] = [];
  for (const entryValue of entries) {
    const entry = asRecord(entryValue);
    const accountId = asString(entry?.id);
    if (!entry || !accountId || !Array.isArray(entry.messaging)) continue;
    for (const itemValue of entry.messaging) {
      const item = asRecord(itemValue);
      const message = asRecord(item?.message);
      if (!item || !message || message.is_echo !== true || message.is_deleted === true) continue;
      const senderId = asString(asRecord(item.sender)?.id);
      const recipientId = asString(asRecord(item.recipient)?.id);
      const messageId = asString(message.mid);
      if (senderId !== accountId || !recipientId || recipientId === accountId || !messageId) continue;
      const text = asString(message.text);
      echoes.push({
        messageId,
        accountId,
        recipientId,
        timestamp: typeof item.timestamp === "number" ? item.timestamp : Date.now(),
        ...(text ? { text } : {}),
        ...messageAttachment(message),
        ...(isButtonMessage(message) ? { hasButtons: true as const } : {}),
      });
    }
  }
  return echoes;
}

/** Whether a message is a template with buttons. A product shared from the account's shop is a template as well, and people do share those. */
function isButtonMessage(message: JsonRecord): boolean {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  return attachments.some((value) => {
    const attachment = asRecord(value);
    return attachment?.type === "template" && !asRecord(attachment.payload)?.product;
  });
}

/** Whether a reply sent from Linkar's inbox is the echoed one, for when their ids do not say so. */
function isSameReply(delivery: OutboundDeliveryRecord, echo: ManualReplyEcho): boolean {
  if (delivery.payload.source === TYPED_IN_APP || !["SENT", "CLAIMED", "UNKNOWN"].includes(delivery.state)) return false;
  const text = typeof delivery.payload.text === "string" ? delivery.payload.text.trim() : "";
  const createdAt = Date.parse(delivery.createdAt);
  const sentBy = delivery.sentAt ? Date.parse(delivery.sentAt) : createdAt + UNANSWERED_MS;
  return text !== "" && text === echo.text?.trim()
    && echo.timestamp >= createdAt - CLOCK_SLACK_MS && echo.timestamp <= sentBy + CLOCK_SLACK_MS;
}

/**
 * Adds a reply typed in the Instagram app to the conversation ("added"). One
 * sent from Linkar's inbox is there already, and the inbox has paused the
 * automations ("known"); if Instagram never answered for it, this is the proof
 * that it went out ("added"). "sending" while that one is still on its way.
 */
async function keepInConversation(workspaceId: string, echo: ManualReplyEcho, repository: AutomationRepository): Promise<"added" | "known" | "sending"> {
  const replies = (await repository.listOutboundDeliveriesForRecipient(workspaceId, echo.accountId, echo.recipientId, RECENT_SENDS))
    .filter((delivery) => delivery.kind === "MANUAL_INBOX");
  const stored = replies.find((delivery) => delivery.providerMessageId === echo.messageId);
  if (stored) return stored.payload.source === TYPED_IN_APP ? "added" : "known";
  const fromLinkar = replies.find((delivery) => isSameReply(delivery, echo));
  if (fromLinkar && fromLinkar.state !== "UNKNOWN") return fromLinkar.state === "SENT" ? "known" : "sending";
  await repository.recordSentMessage({
    deliveryKey: fromLinkar?.deliveryKey
      ?? `instagram-app:${createHash("sha256").update(`${workspaceId}\0${echo.accountId}\0${echo.messageId}`).digest("base64url")}`,
    workspaceId,
    kind: "MANUAL_INBOX",
    instagramAccountId: echo.accountId,
    recipientId: echo.recipientId,
    payload: {
      type: "text",
      source: TYPED_IN_APP,
      ...(echo.text ? { text: storableText(echo.text) } : { attachmentType: "unsupported" }),
      ...(echo.attachmentType ? { attachmentType: echo.attachmentType } : {}),
      ...(echo.attachmentUrl ? { attachmentUrl: echo.attachmentUrl } : {}),
    },
    providerMessageId: echo.messageId,
    sentAt: new Date(echo.receivedAt ?? echo.timestamp).toISOString(),
  });
  return "added";
}

/**
 * Tells a teammate's hand-written reply apart from Linkar's own automated
 * sends. When a human took over, their reply joins the conversation and
 * automations pause for that person - so the bot never talks over a real
 * conversation.
 */
export async function processManualReplyEcho(
  echo: ManualReplyEcho,
  repository: AutomationRepository,
  { finalAttempt = false }: { finalAttempt?: boolean } = {},
): Promise<ManualReplyOutcome> {
  // Its text may be missing, and then nothing else tells it from a reply by hand.
  if (echo.hasButtons) return "automated";
  const workspaceId = await repository.findConversationWorkspace(echo.accountId);
  if (!workspaceId) return "ignored";
  const since = new Date(echo.timestamp - MATCH_WINDOW_MS).toISOString();

  const [ledgerMatch, executionMatch] = await Promise.all([
    repository.hasAutomatedOutboundMessage(workspaceId, echo.messageId),
    repository.hasExecutionWithProviderMessage(workspaceId, echo.messageId, since),
  ]);
  if (ledgerMatch || executionMatch) return "automated";

  // Belt and braces: an automated message sent moments ago with exactly this
  // text is ours even if Meta's echo id doesn't line up with the id its send
  // API returned. Wrongly pausing the bot costs far more than missing a pause.
  if (echo.text) {
    const recentSince = new Date(echo.timestamp - RECENT_TEXT_WINDOW_MS).toISOString();
    const payloads = await repository.listRecentAutomatedDeliveryPayloads(workspaceId, echo.accountId, recentSince, 100);
    const echoText = echo.text.trim();
    // Compared without the lines Linkar adds as well: a message stored by an
    // earlier version went out with one that its stored text does not have.
    const withoutLines = (text: string) => withoutBroadcastOptOutLine(withoutLinkarLine(text));
    const echoWithoutLines = withoutLines(echoText);
    const matchesEcho = (text: string) => text === echoText || (echoWithoutLines !== "" && withoutLines(text) === echoWithoutLines);
    if (payloads.some((payload) => payloadTexts(payload).some(matchesEcho))) return "automated";
  }

  // Someone who never wrote to the account has no conversation in Linkar.
  if (!await repository.getContact(workspaceId, echo.accountId, echo.recipientId)) return "ignored";

  // Meta can echo an automated send before its message id is recorded. While
  // any automated send from this account is still settling, don't guess.
  const inFlightSince = new Date(echo.timestamp - 2 * 60 * 1_000).toISOString();
  const settling = await repository.hasInFlightAutomatedDelivery(workspaceId, echo.accountId, inFlightSince);
  if (settling && !finalAttempt) return "undecided";

  const kept = await keepInConversation(workspaceId, echo, repository);
  if (kept === "sending" && !finalAttempt) return "undecided";
  // Its sender may have pressed "Resume automations" by now, and that counts.
  if (settling || kept === "known") return "kept";

  const paused = await repository.pauseContactAutomations(
    workspaceId,
    echo.accountId,
    echo.recipientId,
    new Date(echo.timestamp + MANUAL_REPLY_PAUSE_MS).toISOString(),
    MANUAL_REPLY_REASON,
  );
  return paused ? "paused" : "ignored";
}

/** Whether automations should stay silent for this contact at `atMs`. */
export function contactAutomationsPaused(
  contact: { automationsPausedUntil?: string } | null | undefined,
  atMs: number,
): boolean {
  const until = contact?.automationsPausedUntil ? Date.parse(contact.automationsPausedUntil) : Number.NaN;
  return Number.isFinite(until) && until > atMs;
}
