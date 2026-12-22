import { isAuthRetryableFetchError } from "@supabase/supabase-js";

/**
 * Supabase Auth did not get to the question: it did not answer, is failing, or
 * limits this server, whose address every visitor shares. That says nothing
 * about the person, their password or their link, so they can try again.
 */
export function authUnavailable(error: { status?: number; code?: string } | null | undefined): boolean {
  if (!error) return false;
  return isAuthRetryableFetchError(error) || error.status === 429 || (error.status ?? 0) >= 500 || error.code === "over_request_rate_limit";
}
