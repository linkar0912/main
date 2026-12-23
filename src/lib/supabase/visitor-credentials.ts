// This module must not import next/headers, so proxy.ts can use it as well as
// route handlers.
import { isIP } from "node:net";
import type { ServerEnv } from "@/src/lib/env";

/**
 * The API key and headers for a Supabase client that acts for one visitor
 * (clientAddress). Supabase limits sign-ins, session refreshes and email links
 * per calling address, which for every visitor is this server's. It counts the
 * visitor instead when a secret key names their address and "Enable IP address
 * forwarding" is on (Supabase dashboard, Authentication > Rate Limits):
 * https://supabase.com/docs/guides/auth/rate-limits/ip-forwarding
 *
 * Supabase does not ask for a captcha on calls with a secret key, so one that
 * is switched on there has to be checked by Linkar.
 */
export function visitorCredentials(
  env: Pick<ServerEnv, "supabasePublishableKey" | "supabaseIpForwardingKey">,
  visitor: string,
): { key: string; headers: Record<string, string> } {
  if (!env.supabaseIpForwardingKey || !isIP(visitor)) return { key: env.supabasePublishableKey, headers: {} };
  return { key: env.supabaseIpForwardingKey, headers: { "sb-forwarded-for": visitor } };
}
