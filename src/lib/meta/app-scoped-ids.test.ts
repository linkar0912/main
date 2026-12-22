import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "../memory-repository";
import { sealSecret } from "../security/secrets";
import { fillAppScopedIds } from "./app-scoped-ids";

const key = randomBytes(32).toString("hex");

describe("fillAppScopedIds", () => {
  it("asks Meta once for each connected account that has only one id, and carries on past a failure", async () => {
    const repository = createMemoryRepository();
    const connect = (igUserId: string, rest: object = {}) => repository.upsertConnection({
      workspaceId: "ws_1", igUserId, username: igUserId, accessTokenEncrypted: sealSecret(`token-${igUserId}`, key), status: "CONNECTED", ...rest,
    });
    await connect("ig_broken");
    await connect("ig_old");
    await connect("ig_known", { appScopedUserId: "app_known" });
    await connect("ig_expired", { status: "EXPIRED" });
    const readProfile = vi.fn(async ({ igUserId, accessToken }: { igUserId: string; accessToken: string }) => {
      if (igUserId === "ig_broken") throw new Error("Meta request timed out");
      expect(accessToken).toBe(`token-${igUserId}`);
      return { id: igUserId, appScopedId: `app_${igUserId}` };
    });

    expect(await fillAppScopedIds(repository, key, readProfile)).toEqual({ filled: 1, failed: 1 });

    expect(await repository.findMetaAccounts("INSTAGRAM", "app_ig_old")).toEqual([{ accountId: "ig_old", connected: true }]);
    expect(await repository.findMetaAccounts("INSTAGRAM", "app_known")).toEqual([{ accountId: "ig_known", connected: true }]);
    readProfile.mockClear();
    await fillAppScopedIds(repository, key, readProfile);
    expect(readProfile).toHaveBeenCalledTimes(1);
  });

  it("never stores an id that belongs to another account", async () => {
    const repository = createMemoryRepository();
    await repository.upsertConnection({ workspaceId: "ws_1", igUserId: "ig_1", username: "one", accessTokenEncrypted: sealSecret("token", key), status: "CONNECTED" });
    expect(await fillAppScopedIds(repository, key, async () => ({ id: "ig_2", appScopedId: "app_2" }))).toEqual({ filled: 0, failed: 1 });
    expect(await repository.findMetaAccounts("INSTAGRAM", "app_2")).toEqual([]);
  });
});
