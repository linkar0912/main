import { openProof, proofCookieOptions, sealProof } from "@/src/lib/auth/signed-proof";

/**
 * Proof that this browser just opened a link sent to the account's address.
 *
 * /api/auth/reset-password used to accept any signed-in session, so a stolen
 * or unattended session could silently change the password and lock the owner
 * out. /auth/confirm now sets this short-lived cookie, bound to the user id;
 * the reset endpoint requires it. `setup` marks someone who has just confirmed
 * a new account and chooses its password, instead of resetting one.
 */
export const RECOVERY_PROOF_COOKIE = "linkar_recovery_proof";
export const RECOVERY_PROOF_TTL_SECONDS = 15 * 60;
const PURPOSE = "recovery-proof";

export type RecoveryProof = { userId: string; setup: boolean };

export function createRecoveryProof(userId: string, secret: string, now = new Date(), options: { setup?: boolean } = {}): string {
  return sealProof(PURPOSE, { sub: userId, ...(options.setup ? { setup: true } : {}) }, RECOVERY_PROOF_TTL_SECONDS, secret, now);
}

/** Whom the proof was issued to and why, or null if invalid/expired. */
export function readRecoveryProof(value: string | undefined | null, secret: string, now = new Date()): RecoveryProof | null {
  const claims = openProof(PURPOSE, value, secret, now);
  return typeof claims?.sub === "string" && claims.sub ? { userId: claims.sub, setup: claims.setup === true } : null;
}

export function recoveryProofCookieOptions(appUrl: string) {
  return proofCookieOptions(appUrl, RECOVERY_PROOF_TTL_SECONDS);
}
