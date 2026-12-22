import { randomBytes } from "node:crypto";
import { authUnavailable } from "@/src/lib/auth/auth-unavailable";
import { logger } from "@/src/lib/logger";

export const MIN_PASSWORD_LENGTH = 12;
/** What Supabase Auth can store. An accented letter or an emoji takes more than one byte. */
export const MAX_PASSWORD_BYTES = 72;

export type PasswordProblem = "password" | "long";

/** Why a new password cannot be used, as the `error` of the page that asked for it; null when it can. */
export function passwordProblem(password: string): PasswordProblem | null {
  if (password.length < MIN_PASSWORD_LENGTH) return "password";
  return Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES ? "long" : null;
}

/** Why Supabase did not save a new password, as the `error` of the page that asked for it. */
export function passwordNotSaved(error: { status?: number; code?: string }): "same" | "weak" | "code" | "unavailable" | "failed" {
  if (error.code === "same_password") return "same";
  if (error.code === "weak_password") return "weak";
  if (error.code === "insufficient_aal") return "code";
  logger.warn("Supabase did not save a new password", { status: error.status, code: error.code ?? "unknown" });
  return authUnavailable(error) ? "unavailable" : "failed";
}

/** A password nobody knows, for an account whose owner is about to choose one. It has every kind of character a project can ask for. */
export function unknownPassword(): string {
  return `aA1!${randomBytes(36).toString("base64url")}`;
}
