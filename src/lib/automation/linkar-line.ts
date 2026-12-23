import { tooLong, type TextKind } from "../meta/message-limits";

/**
 * The line every automatic direct message ends with, unless the plan is without
 * it (./linkar-line-switch). Not public replies, what a person types in the
 * inbox, or the answers to STOP and START.
 */
export const LINKAR_LINE = "Powered by Linkar · linkar.in";

/**
 * The text with the line under it, once. A text with no room left for it goes
 * out as it is: past Instagram's limit the whole message would be refused.
 */
export function withLinkarLine(text: string, kind: TextKind = "message"): string {
  const body = text.trim();
  if (!body || body.endsWith(LINKAR_LINE)) return text;
  const full = `${body}\n\n${LINKAR_LINE}`;
  return tooLong(full, kind) ? text : full;
}

/** The text without the line, trimmed, to compare a message with what was written. */
export function withoutLinkarLine(text: string): string {
  const trimmed = text.trim();
  return trimmed.endsWith(LINKAR_LINE) ? trimmed.slice(0, -LINKAR_LINE.length).trim() : trimmed;
}

type Payload = Record<string, unknown>;

/** Above a button (a link goes out as one too) Instagram allows less text. */
function endWithLine<T extends Payload>(message: T): T {
  if (typeof message.text !== "string") return message;
  return { ...message, text: withLinkarLine(message.text, "url" in message || "buttons" in message ? "withButton" : "message") };
}

/**
 * What the send ledger stores for an automatic message. A direct message has a
 * `type`, or stands under `message`; a public comment reply has neither, and
 * a picture has no text.
 */
export function payloadWithLinkarLine<T extends Payload>(payload: T): T {
  const { message } = payload;
  if (message && typeof message === "object") return { ...payload, message: endWithLine(message as Payload) };
  return payload.type ? endWithLine(payload) : payload;
}
