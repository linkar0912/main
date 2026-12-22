import type { User } from "@supabase/supabase-js";
import { logger } from "@/src/lib/logger";
import { createSupabaseAdminClient } from "@/src/lib/supabase/admin";
import type { createSupabaseServerClient } from "@/src/lib/supabase/server";

/**
 * Saves a new password with the secret key, for an account whose current
 * password nobody knows. Supabase then ends every session, so the person is
 * signed in again with it. Returns whether both worked.
 */
export async function replacePassword(
  supabase: Pick<Awaited<ReturnType<typeof createSupabaseServerClient>>, "auth">,
  user: Pick<User, "id" | "email">,
  password: string,
): Promise<boolean> {
  const { error } = await createSupabaseAdminClient().auth.admin.updateUserById(user.id, { password });
  if (error) {
    logger.error("The secret key could not replace a password", { userId: user.id, status: error.status, code: error.code });
    return false;
  }
  const { error: signInError } = await supabase.auth.signInWithPassword({ email: user.email ?? "", password });
  return !signInError;
}
