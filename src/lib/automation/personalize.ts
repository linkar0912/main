import { tooLong } from "../meta/message-limits";
import { renderTemplate } from "./send-limits";

/**
 * A message with its placeholders filled in. A long name that would make it
 * too long to send becomes "there", so a message that fits as written always
 * goes out.
 */
export function personalize(
  text: string,
  vars: Record<string, string | undefined>,
  isTooLong: (filled: string) => unknown = (filled) => tooLong(filled),
): string {
  const filled = renderTemplate(text, vars);
  if (!isTooLong(filled)) return filled;
  const shorter = renderTemplate(text, { ...vars, username: "there" });
  return isTooLong(shorter) ? filled : shorter;
}

/** The same for a message with a button, where Instagram allows less text. */
export function personalizeAboveButton(text: string, vars: Record<string, string | undefined>): string {
  return personalize(text, vars, (filled) => tooLong(filled, "withButton"));
}
