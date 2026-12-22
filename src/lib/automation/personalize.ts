import { MAX_DM_TEXT_LENGTH } from "./broadcast-opt-out";
import { renderTemplate } from "./send-limits";

/**
 * A message with its placeholders filled in. A long name that would push it
 * over `maxLength` becomes "there", so a message that fits as written always
 * goes out.
 */
export function personalize(
  text: string,
  vars: Record<string, string | undefined>,
  maxLength = MAX_DM_TEXT_LENGTH,
): string {
  const filled = renderTemplate(text, vars);
  return filled.length > maxLength ? renderTemplate(text, { ...vars, username: "there" }) : filled;
}
