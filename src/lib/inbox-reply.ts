import { MetaApiError } from "./meta/client";
import { META_ERROR_REASONS, parseAccountPauseReason } from "./meta/errors";
import type { OutboundDeliveryRecord } from "./repository";

/**
 * What became of a reply typed by hand. Only a refused one may be sent again;
 * whatever Meta may have received is never sent twice.
 */
export type ReplyOutcome = "refused" | "unconfirmed" | "sending";

const REPLY_UNCONFIRMED = "Instagram did not confirm this message. It may have arrived, so Linkar won’t send it again. Check the chat in the Instagram app.";
const REPLY_REFUSED = "Instagram did not accept this message. Try again in a moment.";
const KNOWN_REASONS: ReadonlySet<string> = new Set([...Object.values(META_ERROR_REASONS), "Monthly delivery limit reached"]);

/** The sentence under a reply that did not go out. Only wording of Linkar's own is shown. */
export function replyProblem(state: "FAILED" | "UNKNOWN", error: string | undefined): string {
  if (state === "UNKNOWN") return REPLY_UNCONFIRMED;
  if (!error || !(KNOWN_REASONS.has(error) || parseAccountPauseReason(error))) return REPLY_REFUSED;
  // True for automated messages; a reply by hand waits for a person.
  return error.replace(" It will be retried.", " Try again in a few minutes.");
}

/**
 * Meta's own "no" says the reply was not sent. A broken answer (5xx, or a
 * timeout) says nothing, so the ledger must not count it as refused.
 */
export function doubtBrokenAnswers(error: unknown): unknown {
  return error instanceof MetaApiError && (error.status >= 500 || error.status === 408)
    ? new MetaApiError(error.message, error.status, false, false, error.code, error.subcode, error.usage)
    : error;
}

export function manualReplyKey(workspaceId: string, contactId: string, clientKey: string): string {
  return `manual-inbox:${workspaceId}:${contactId}:${clientKey}`;
}

/** The key the browser gave a reply, so its own bubble and the stored message are known to be one. */
export function clientKeyOf(delivery: Pick<OutboundDeliveryRecord, "kind" | "deliveryKey">): string | undefined {
  return delivery.kind === "MANUAL_INBOX" ? delivery.deliveryKey.split(":").at(-1) : undefined;
}
