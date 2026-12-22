import { tooLong } from "../meta/message-limits";

/**
 * The plain opt-out line Linkar adds to the end of every broadcast DM.
 * Replying with the keyword is an opt-out command (isOptOutCommand in
 * runner.ts), so the person is suppressed before any other logic runs.
 *
 * This module imports only the length rules, on purpose: the manual-reply
 * echo check loads it to recognise Linkar's own broadcasts without pulling in
 * the broadcast runner's dependencies.
 */
export const BROADCAST_OPT_OUT_LINE = "Reply STOP to stop these messages.";

/**
 * Text that already tells people how to opt out with STOP: "Reply STOP",
 * "text us STOP", "respond with 'stop'", a quoted "STOP", or "STOP to
 * unsubscribe". A bare STOP is not enough, because caps-heavy promotional copy
 * such as "NON-STOP SALE" or "DON'T STOP SHOPPING" uses it as an ordinary word.
 */
const STOP_INSTRUCTIONS = [
  /\b(?:reply|respond|send|text|type|message|dm)\s+(?:(?:with|us)\s+)?["'“‘]?stop\b/i,
  /["'“‘]stop["'”’]/i,
  /(?<![\w-])stop\s+to\s+(?:stop|unsubscribe|opt[\s-]?out|end|cancel|quit)\b/i,
];

function mentionsStopInstruction(text: string): boolean {
  return STOP_INSTRUCTIONS.some((pattern) => pattern.test(text));
}

/** The text as it should go out: with the opt-out line, unless it already tells people about STOP. */
export function fullBroadcastText(text: string): string {
  const body = text.trimEnd();
  return mentionsStopInstruction(body) ? text : `${body}\n\n${BROADCAST_OPT_OUT_LINE}`;
}

/**
 * Appends the opt-out line once. Text that already tells people about STOP is
 * left alone, and so is text with no room left for it: pushing it past
 * Instagram's limit would make Meta reject the whole message. New broadcasts
 * are refused at that length; one saved before that can still be waiting.
 */
export function withBroadcastOptOutLine(text: string): string {
  const full = fullBroadcastText(text);
  return tooLong(full) ? text : full;
}

/**
 * The message text with a trailing opt-out line taken off, so a broadcast as
 * Meta echoes it can be compared with the text Linkar stored for it. Text
 * without the line comes back trimmed and otherwise unchanged.
 */
export function withoutBroadcastOptOutLine(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.endsWith(BROADCAST_OPT_OUT_LINE)) return trimmed;
  return trimmed.slice(0, -BROADCAST_OPT_OUT_LINE.length).trim();
}
