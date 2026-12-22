/** What Next hands a page for one query value: a list when the address repeats it. */
export type QueryValue = string | string[] | undefined;

/** A query value as text: the first one when it is repeated, "" when it is missing. */
export function queryText(value: QueryValue): string {
  return (Array.isArray(value) ? value[0] : value) ?? "";
}

/** The message for a code in the address, or "" for one that Linkar never sends. */
export function messageFor(messages: Readonly<Record<string, string>>, code: string): string {
  return Object.hasOwn(messages, code) ? messages[code] : "";
}

/** Why a password could not be saved, for every page that asks for a new one. */
export const PASSWORD_ERRORS: Readonly<Record<string, string>> = {
  password: "Choose a password with at least 12 characters.",
  long: "That password is too long. Use 72 characters or fewer; accented letters and emoji count more than once.",
  weak: "That password is too easy to guess. Choose a longer or less common one.",
};
