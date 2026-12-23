import { clientAddress } from "@/src/lib/auth/client-address";
import { LoginRateLimitStore, networkRateLimitKey } from "@/src/lib/auth/rate-limit";
import { getServerEnv } from "@/src/lib/env";

/** Deletion status lookups per network per ten minutes: plenty for people sharing one address. */
export const STATUS_CHECKS_PER_WINDOW = 60;
const STATUS_WINDOW_MS = 10 * 60 * 1_000;

let limiter: LoginRateLimitStore | undefined;

/**
 * The status page is public and reads the database on every visit, so each
 * network gets a generous but finite number of lookups. A visitor whose
 * address is unknown is never refused: all of them would share one budget.
 */
export async function consumeDeletionStatusCheck(headers: Headers): Promise<boolean> {
  const env = getServerEnv();
  const key = networkRateLimitKey(env.authSessionSecret, "deletion-status", clientAddress({ headers }, env.trustedProxyHops));
  if (!key) return true;
  limiter ??= new LoginRateLimitStore(env.redisUrl, STATUS_CHECKS_PER_WINDOW, STATUS_WINDOW_MS, "deletion-status");
  return limiter.consume(key);
}
