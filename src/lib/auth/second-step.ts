import { authUnavailable } from "@/src/lib/auth/auth-unavailable";
import { logger } from "@/src/lib/logger";
import type { createSupabaseServerClient } from "@/src/lib/supabase/server";

type SupabaseAuth = Pick<Awaited<ReturnType<typeof createSupabaseServerClient>>, "auth">;
type Factor = { id: string; status: string; factor_type: string };

/** The authenticator an account signs in with, or null for one without. */
export function verifiedAuthenticator(user: { factors?: readonly Factor[] } | null | undefined): Factor | null {
  return user?.factors?.find((factor) => factor.status === "verified" && factor.factor_type === "totp") ?? null;
}

/**
 * Supabase changes the password of an account with an authenticator only in a
 * session that gave its code (`aal` "aal2", which the session keeps). "code"
 * when the code is missing or wrong.
 */
export async function proveSecondStep(supabase: SupabaseAuth, code: string, aal?: unknown): Promise<"proven" | "code" | "unavailable"> {
  if (aal === "aal2") return "proven";
  const { data, error } = await supabase.auth.getUser();
  if (error) return authUnavailable(error) ? "unavailable" : "code";
  const authenticator = verifiedAuthenticator(data.user);
  if (!authenticator) return "proven";
  const digits = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(digits)) return "code";
  const { error: codeError } = await supabase.auth.mfa.challengeAndVerify({ factorId: authenticator.id, code: digits });
  if (!codeError) return "proven";
  logger.warn("An authenticator code was refused", { status: codeError.status, code: codeError.code });
  return authUnavailable(codeError) ? "unavailable" : "code";
}
