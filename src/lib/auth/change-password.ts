import { authUnavailable } from "@/src/lib/auth/auth-unavailable";
import { passwordNotSaved } from "@/src/lib/auth/password-rules";
import { proveSecondStep } from "@/src/lib/auth/second-step";
import type { createSupabaseServerClient } from "@/src/lib/supabase/server";

export type PasswordChangeError = "current" | ReturnType<typeof passwordNotSaved>;

/**
 * Changes the password of an account whose owner typed the current one, and
 * the authenticator code when it has one. Supabase has no "is this the
 * password?", so `supabase` signs in with it, and that new session makes the
 * change: Supabase then ends every other session of the account. Returns what
 * was wrong, or null once the password is saved.
 */
export async function changePassword(
  supabase: Pick<Awaited<ReturnType<typeof createSupabaseServerClient>>, "auth">,
  input: { email: string; currentPassword: string; newPassword: string; code: string },
): Promise<PasswordChangeError | null> {
  const { error } = await supabase.auth.signInWithPassword({ email: input.email, password: input.currentPassword });
  if (error) return authUnavailable(error) ? "unavailable" : "current";

  let problem: PasswordChangeError | null = null;
  const secondStep = await proveSecondStep(supabase, input.code);
  if (secondStep !== "proven") problem = secondStep;
  else {
    const { error: updateError } = await supabase.auth.updateUser({ password: input.newPassword, current_password: input.currentPassword });
    if (updateError) problem = passwordNotSaved(updateError);
  }
  if (problem) await supabase.auth.signOut({ scope: "local" });
  return problem;
}
