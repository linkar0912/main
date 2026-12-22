import { clientAddress } from "@/src/lib/auth/client-address";
import { LoginRateLimitStore, networkRateLimitKey } from "@/src/lib/auth/rate-limit";
import type { ServerEnv } from "@/src/lib/env";

/**
 * How often one visitor may make Linkar ask Supabase Auth for something. For
 * Supabase every visitor is this server, and it allows all of them together
 * 30 at once and then one every 2 seconds ("sign-in": passwords, Google and
 * Facebook, session refreshes) or every 10 seconds ("email-link"), and by
 * default 30 emails an hour. One visitor gets half of that, or two thirds of
 * the emails, so there is always some left for everyone else.
 */
const LIMITS = {
  "sign-in": { attempts: 15, windowMs: 60_000 },
  "email-link": { attempts: 15, windowMs: 10 * 60_000 },
  /** Confirmation and password emails, whichever page asked for them. */
  email: { attempts: 20, windowMs: 60 * 60_000 },
} as const;

const limiters = new Map<keyof typeof LIMITS, LoginRateLimitStore>();

/** Counts one request, and says whether this visitor is still within the limit. Someone whose address is unknown always is. */
export async function visitorMayAsk(
  kind: keyof typeof LIMITS,
  request: Request,
  env: Pick<ServerEnv, "authSessionSecret" | "redisUrl" | "trustedProxyHops">,
): Promise<boolean> {
  const key = networkRateLimitKey(env.authSessionSecret, kind, clientAddress(request, env.trustedProxyHops));
  if (!key) return true;
  let limiter = limiters.get(kind);
  if (!limiter) {
    limiter = new LoginRateLimitStore(env.redisUrl, LIMITS[kind].attempts, LIMITS[kind].windowMs, `visitor-${kind}`);
    limiters.set(kind, limiter);
  }
  return limiter.consume(key);
}
