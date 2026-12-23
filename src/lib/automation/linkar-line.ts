import { tooLong, type TextKind } from "../meta/message-limits";
import type { MetaTemplateButton } from "../meta/types";

/** What stays of the line above its button. */
export const LINKAR_QUESTION = "Need automation like this?";

/** The link of the line, as a button. */
export const LINKAR_BUTTON = { type: "web_url", title: "Visit linkar.in", url: "https://linkar.in" } as const satisfies MetaTemplateButton;

/**
 * The line every automatic direct message ends with, unless the plan is without
 * it (./linkar-line-switch). Not public replies, what a person types in the
 * inbox, or the answers to STOP and START.
 *
 * In a plain message people can tap the address. In one with buttons they can
 * tap only those, so there it goes out as a button (withLinkarButton).
 */
export const LINKAR_LINE = `${LINKAR_QUESTION} Visit ${LINKAR_BUTTON.url}`;

/** The line as people read it, for the pages that talk about it. */
export const LINKAR_LINE_IN_WORDS = `${LINKAR_QUESTION} ${LINKAR_BUTTON.title}`;

/** The last of these is the first version of the line, which messages stored on 23 December 2026 still have. */
const ENDINGS = [LINKAR_LINE, LINKAR_QUESTION, "Powered by Linkar · linkar.in"];
const endingOf = (text: string) => ENDINGS.find((ending) => text.endsWith(ending));

/** Instagram takes three buttons in one message. */
const MAX_BUTTONS = 3;

/**
 * The text with the line under it, once. A text with no room left for it goes
 * out as it is: past Instagram's limit the whole message would be refused.
 */
export function withLinkarLine(text: string, kind: TextKind = "message"): string {
  const body = text.trim();
  if (!body || endingOf(body)) return text;
  const full = `${body}\n\n${LINKAR_LINE}`;
  return tooLong(full, kind) ? text : full;
}

/** The text without the line, trimmed, to compare a message with what was written. */
export function withoutLinkarLine(text: string): string {
  const trimmed = text.trim();
  const ending = endingOf(trimmed);
  return ending ? trimmed.slice(0, -ending.length).trim() : trimmed;
}

/**
 * A message with buttons whose text ends with the line, with the address as its
 * last button instead. Null when there is no line, or no room for a button.
 */
export function withLinkarButton(text: string, buttons: MetaTemplateButton[]): { text: string; buttons: MetaTemplateButton[] } | null {
  const body = text.trimEnd();
  if (!body.endsWith(LINKAR_LINE) || buttons.length >= MAX_BUTTONS) return null;
  return { text: `${body.slice(0, -LINKAR_LINE.length)}${LINKAR_QUESTION}`, buttons: [...buttons, LINKAR_BUTTON] };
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
