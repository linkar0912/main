import { randomBytes } from "node:crypto";

export const MIN_PASSWORD_LENGTH = 12;
/** What Supabase Auth can store. An accented letter or an emoji takes more than one byte. */
export const MAX_PASSWORD_BYTES = 72;

export type PasswordProblem = "password" | "long";

/** Why a new password cannot be used, as the `error` of the page that asked for it; null when it can. */
export function passwordProblem(password: string): PasswordProblem | null {
  if (password.length < MIN_PASSWORD_LENGTH) return "password";
  return Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES ? "long" : null;
}

/** A password nobody knows, for an account whose owner is about to choose one. It has every kind of character a project can ask for. */
export function unknownPassword(): string {
  return `aA1!${randomBytes(36).toString("base64url")}`;
}
