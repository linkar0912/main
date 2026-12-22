import { LoginRateLimitStore } from "@/src/lib/auth/rate-limit";
import { getServerEnv } from "@/src/lib/env";

/**
 * What one MCP key may do. People never get near these; a loop does. Changes
 * have a limit of their own, so a loop is stopped early and somebody can look
 * at what it did. Both count from the full minute or hour.
 */
export const KEY_LIMITS = {
  requests: { max: 120, windowMs: 60_000 },
  changes: { max: 200, windowMs: 3_600_000 },
} as const;
export type KeyLimit = keyof typeof KEY_LIMITS;

const stores: Partial<Record<KeyLimit, LoginRateLimitStore>> = {};

/** Counts one use. When the key is over its limit: the time it may go on. */
export async function countKeyUse(keyId: string, limit: KeyLimit, now = Date.now()): Promise<{ over: false } | { over: true; retryAt: number }> {
  const { max, windowMs } = KEY_LIMITS[limit];
  const store = stores[limit] ??= new LoginRateLimitStore(getServerEnv().redisUrl, max, windowMs, `admin-mcp-${limit}`);
  const window = Math.floor(now / windowMs);
  return await store.consume(`${keyId}:${window}`) ? { over: false } : { over: true, retryAt: (window + 1) * windowMs };
}
