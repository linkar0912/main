import { describe, expect, it, vi } from "vitest";

vi.mock("@/src/lib/env", () => ({ getServerEnv: () => ({ redisUrl: undefined }) }));
const { countKeyUse, KEY_LIMITS } = await import("./key-limits");

describe("countKeyUse", () => {
  it("stops one key at its limit, says when it may go on, and lets other keys work", async () => {
    const now = Date.now();
    const uses = [];
    for (let index = 0; index < KEY_LIMITS.changes.max; index += 1) uses.push(await countKeyUse("mcpkey_loop", "changes", now));
    expect(uses.every((use) => !use.over)).toBe(true);

    const hour = KEY_LIMITS.changes.windowMs;
    expect(await countKeyUse("mcpkey_loop", "changes", now)).toEqual({ over: true, retryAt: (Math.floor(now / hour) + 1) * hour });
    expect(await countKeyUse("mcpkey_other", "changes", now)).toEqual({ over: false });
    expect(await countKeyUse("mcpkey_loop", "requests", now)).toEqual({ over: false });
    expect(await countKeyUse("mcpkey_loop", "changes", now + hour)).toEqual({ over: false });
  });
});
