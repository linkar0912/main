import { randomBytes } from "node:crypto";
import type { User } from "@supabase/supabase-js";
import { openProof, proofCookieOptions, sealProof } from "@/src/lib/auth/signed-proof";

/**
 * Proof that the password on a new account was typed in this browser, so that
 * someone who signs up and opens the confirmation link here need not choose
 * one again.
 *
 * Supabase keeps the first password when an unconfirmed address signs up a
 * second time, and answers the same way both times. So the sign-up that made
 * the account has to be told apart from a repeated one: each sign-up sends an
 * id of its own along, and only the first one's is kept.
 */
export const SIGNUP_PROOF_COOKIE = "linkar_signup_proof";
/** No confirmation link works longer than a day. */
export const SIGNUP_PROOF_TTL_SECONDS = 24 * 60 * 60;
export const SIGNUP_ID_METADATA_KEY = "signup_id";
const PURPOSE = "signup-proof";
/** Between making an account and sending its first confirmation email. */
const SAME_SIGNUP_MS = 60_000;

export function newSignupId(): string {
  return randomBytes(16).toString("base64url");
}

/** Whether the sign-up that sent `signupId` made this account, and so set its password. */
export function signupMadeAccount(user: User | null | undefined, signupId: string): boolean {
  if (!user?.identities?.length || user.user_metadata?.[SIGNUP_ID_METADATA_KEY] !== signupId) return false;
  // An older account without a password (from a Google or Facebook sign-in that
  // was never confirmed) takes over the new id, but not the password.
  const sent = Date.parse(user.confirmation_sent_at ?? "");
  const created = Date.parse(user.created_at);
  return Number.isFinite(sent) && Number.isFinite(created) && Math.abs(sent - created) <= SAME_SIGNUP_MS;
}

export function createSignupProof(userId: string, secret: string, now = new Date()): string {
  return sealProof(PURPOSE, { sub: userId }, SIGNUP_PROOF_TTL_SECONDS, secret, now);
}

/** Whether this browser holds the proof for `userId`. */
export function hasSignupProof(value: string | undefined | null, userId: string, secret: string, now = new Date()): boolean {
  return openProof(PURPOSE, value, secret, now)?.sub === userId;
}

export function signupProofCookieOptions(appUrl: string) {
  return proofCookieOptions(appUrl, SIGNUP_PROOF_TTL_SECONDS, "/api/auth");
}
