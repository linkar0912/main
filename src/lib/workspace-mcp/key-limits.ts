import { LoginRateLimitStore } from "@/src/lib/auth/rate-limit";
import { getServerEnv } from "@/src/lib/env";

/**
 * What one workspace key may do. People never get near these; a loop does.
 * Changes have a limit of their own, so a loop is stopped early and somebody
 * can look at what it did. Both count from the full minute or hour.
 */
export const WORKSPACE_KEY_LIMITS = {
  requests: { max: 120, windowMs: 60_000 },
  changes: { max: 300, windowMs: 3_600_000 },
} as const;
export type WorkspaceKeyLimit = keyof typeof WORKSPACE_KEY_LIMITS;

const stores: Partial<Record<WorkspaceKeyLimit, LoginRateLimitStore>> = {};

/** Counts one use. When the key is over its limit: the time it may go on. */
export async function countWorkspaceKeyUse(keyId: string, limit: WorkspaceKeyLimit, now = Date.now()): Promise<{ over: false } | { over: true; retryAt: number }> {
  const { max, windowMs } = WORKSPACE_KEY_LIMITS[limit];
  const store = stores[limit] ??= new LoginRateLimitStore(getServerEnv().redisUrl, max, windowMs, `workspace-mcp-${limit}`);
  const window = Math.floor(now / windowMs);
  return await store.consume(`${keyId}:${window}`) ? { over: false } : { over: true, retryAt: (window + 1) * windowMs };
}
