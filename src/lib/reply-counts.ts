import { LEAD_RETRY_SPAN_MS } from "./automation/lead-retry";
import { ACCOUNT_OVER_LIMIT } from "./entitlements/error";
import { MONTHLY_LIMIT_ERROR } from "./home-attention";
import type { OutboundDeliveryRecord } from "./repository";

/**
 * What the numbers on Home, Insights, an automation's own pages and the CSV
 * count, all read from the delivery records:
 * - a reply is a message an automation sent to someone who wrote or commented.
 *   Broadcasts, sequences and messages a teammate typed are not replies;
 * - people are counted once, however many replies they got;
 * - a link click is a person who opened the link a campaign sent them.
 */
export const REPLY_KINDS: readonly string[] = ["CLASSIC_ACTION", "EMAIL_CAPTURE", "CAMPAIGN_ACTION", "FLOW_FOLLOWUP"];

export type ReplyCount = { sent: number; people: number };
export type ReplyCounts = {
  /** One entry for each day asked for. */
  days: ReplyCount[];
  /** The newer and the older half of those days, with each person counted once. */
  recent: ReplyCount;
  before: ReplyCount;
};
export type ReplyOutcome = {
  automationId: string;
  sent: number;
  failed: number;
  /** Left out because Instagram's 24 hours were over. */
  tooLate: number;
  /** Left out because it was no longer wanted: they replied or opted out, or the automation changed. */
  notNeeded: number;
};

/**
 * Sends that were never tried but still need the owner. Every other message
 * left out on purpose (SUPPRESSED) was simply no longer wanted.
 */
export const BLOCKED_SEND_REASONS = [MONTHLY_LIMIT_ERROR, ACCOUNT_OVER_LIMIT, "Meta delivery is disabled"];
/** How the reason starts while Meta has limited the account (accountSendHeldReason). */
export const ACCOUNT_LIMITED_PREFIX = "Not sent. ";

/** Why a message that did not go out was left out on purpose; null when something went wrong. */
export function skipReason(record: Pick<OutboundDeliveryRecord, "state" | "resultCode" | "lastError">): "tooLate" | "notNeeded" | null {
  if (record.state !== "FAILED") return null;
  if (record.resultCode === "WINDOW_CLOSED") return "tooLate";
  const reason = record.resultCode === "SUPPRESSED" ? record.lastError : undefined;
  if (!reason || BLOCKED_SEND_REASONS.includes(reason) || reason.startsWith(ACCOUNT_LIMITED_PREFIX)) return null;
  return "notNeeded";
}

/** The longest pause between two tries of the same message. A lead has its own (automation/lead-retry.ts). */
export const RETRY_GAP_MS = 20 * 60_000;

/** True while the queue is still going to try this message again. */
export function isRetryComing(record: Pick<OutboundDeliveryRecord, "state" | "retryable" | "kind" | "createdAt" | "updatedAt">, now = Date.now()): boolean {
  // A message a teammate typed is sent again only when they press the button.
  if (record.state !== "FAILED" || !record.retryable || record.kind === "MANUAL_INBOX") return false;
  if (record.kind === "LEAD_EMAIL" || record.kind === "LEAD_WEBHOOK") return now - Date.parse(record.createdAt) < LEAD_RETRY_SPAN_MS;
  return now - Date.parse(record.updatedAt) < RETRY_GAP_MS;
}
