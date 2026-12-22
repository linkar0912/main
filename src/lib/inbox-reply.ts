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

const REPLY_KEY = "manual-inbox:";

export function manualReplyKey(workspaceId: string, contactId: string, clientKey: string): string {
  return `${REPLY_KEY}${workspaceId}:${contactId}:${clientKey}`;
}

/**
 * The key the browser gave a reply, so its own bubble and the stored message
 * are known to be one. A reply typed in the Instagram app has none.
 */
export function clientKeyOf({ deliveryKey }: Pick<OutboundDeliveryRecord, "deliveryKey">): string | undefined {
  return deliveryKey.startsWith(REPLY_KEY) ? deliveryKey.split(":").at(-1) : undefined;
}
