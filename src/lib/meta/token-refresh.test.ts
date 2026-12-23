import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "../memory-repository";
import { sealSecret, unsealSecret } from "../security/secrets";
import { refreshExpiringInstagramTokens } from "./token-refresh";
import { MetaOAuthError } from "./oauth";

describe("Instagram token refresh", () => {
  it("refreshes a connected token that expires within thirty days", async () => {
    const key = randomBytes(32).toString("hex");
    const repository = createMemoryRepository();
    await repository.upsertConnection({
      workspaceId: "workspace_a",
      igUserId: "ig_123",
      username: "creator",
      accessTokenEncrypted: sealSecret("old-token", key),
      tokenExpiresAt: "2026-09-01T00:00:00.000Z",
      status: "CONNECTED",
    });
    const refresher = vi.fn().mockResolvedValue({ accessToken: "new-token", expiresIn: 5_184_000 });

    await expect(refreshExpiringInstagramTokens(
      repository,
      key,
      refresher,
      new Date("2026-08-20T00:00:00.000Z"),
    )).resolves.toEqual({ refreshed: 1, failed: 0 });

    const [connection] = await repository.listConnections("workspace_a");
    expect(unsealSecret(connection.accessTokenEncrypted, key)).toBe("new-token");
    expect(connection.tokenExpiresAt).toBe("2026-10-19T00:00:00.000Z");
    expect(refresher).toHaveBeenCalledWith("old-token");
  });

  it("marks an already expired connection for reauthorization when refresh fails", async () => {
    const key = randomBytes(32).toString("hex");
    const repository = createMemoryRepository();
    await repository.upsertConnection({
      workspaceId: "workspace_a", igUserId: "ig_expired", username: "creator",
      accessTokenEncrypted: sealSecret("expired-token", key), tokenExpiresAt: "2026-08-19T00:00:00.000Z", status: "CONNECTED",
    });
    await expect(refreshExpiringInstagramTokens(repository, key, vi.fn().mockRejectedValue(new Error("invalid token")), new Date("2026-08-20T00:00:00.000Z")))
      .resolves.toEqual({ refreshed: 0, failed: 1 });
    expect((await repository.listConnections("workspace_a"))[0]?.status).toBe("EXPIRED");
  });

  it("marks a connection expired immediately after a terminal Meta token error", async () => {
    const key = randomBytes(32).toString("hex");
    const repository = createMemoryRepository();
    await repository.upsertConnection({
      workspaceId: "workspace_a", igUserId: "ig_revoked", username: "creator",
      accessTokenEncrypted: sealSecret("revoked-token", key), tokenExpiresAt: "2026-09-01T00:00:00.000Z", status: "CONNECTED",
    });
    await refreshExpiringInstagramTokens(repository, key, vi.fn().mockRejectedValue(new MetaOAuthError("invalid token", 400, 190)), new Date("2026-08-20T00:00:00.000Z"));
    expect((await repository.listConnections("workspace_a"))[0]?.status).toBe("EXPIRED");
  });

  describe("when something happens to the account during the run", () => {
    const key = randomBytes(32).toString("hex");
    const now = new Date("2026-08-20T00:00:00.000Z");
    const connect = (repository: ReturnType<typeof createMemoryRepository>, igUserId: string, token: string, tokenExpiresAt: string) => repository.upsertConnection({
      workspaceId: "workspace_a", igUserId, username: "creator", accessTokenEncrypted: sealSecret(token, key), tokenExpiresAt, status: "CONNECTED",
    });

    it.each([
      ["refuses the old access", () => Promise.reject(new MetaOAuthError("invalid token", 400, 190))],
      ["still renews the old access", () => Promise.resolve({ accessToken: "old-token-renewed", expiresIn: 5_184_000 })],
    ])("leaves an account alone that was connected again, also when Meta %s", async (_name, answer) => {
      const repository = createMemoryRepository();
      await connect(repository, "ig_1", "old-token", "2026-08-25T00:00:00.000Z");
      await refreshExpiringInstagramTokens(repository, key, async () => {
        await connect(repository, "ig_1", "new-token", "2026-10-19T00:00:00.000Z");
        return answer();
      }, now);
      const [connection] = await repository.listConnections("workspace_a");
      expect([connection.status, unsealSecret(connection.accessTokenEncrypted, key)]).toEqual(["CONNECTED", "new-token"]);
    });

    it("goes on with the others when one is disconnected", async () => {
      const repository = createMemoryRepository();
      const gone = await connect(repository, "ig_gone", "dead-token", "2026-08-21T00:00:00.000Z");
      await connect(repository, "ig_fine", "fine-token", "2026-08-25T00:00:00.000Z");
      await refreshExpiringInstagramTokens(repository, key, async (token) => {
        if (token !== "dead-token") return { accessToken: `${token}-renewed`, expiresIn: 5_184_000 };
        await repository.deleteConnection("workspace_a", gone.id);
        throw new MetaOAuthError("invalid token", 400, 190);
      }, now);
      const connections = await repository.listConnections("workspace_a");
      expect(connections.map((connection) => unsealSecret(connection.accessTokenEncrypted, key))).toEqual(["fine-token-renewed"]);
    });
  });

  it("keeps a still-valid connection when Meta rejects the refresh for another reason", async () => {
    const key = randomBytes(32).toString("hex");
    const repository = createMemoryRepository();
    await repository.upsertConnection({
      workspaceId: "workspace_a", igUserId: "ig_young", username: "creator",
      accessTokenEncrypted: sealSecret("young-token", key), tokenExpiresAt: "2026-09-01T00:00:00.000Z", status: "CONNECTED",
    });
    await expect(refreshExpiringInstagramTokens(repository, key, vi.fn().mockRejectedValue(new MetaOAuthError("token too young", 400, 100)), new Date("2026-08-20T00:00:00.000Z")))
      .resolves.toEqual({ refreshed: 0, failed: 1 });
    expect((await repository.listConnections("workspace_a"))[0]?.status).toBe("CONNECTED");
  });

  it("refreshes connections whose expiry was never recorded", async () => {
    const key = randomBytes(32).toString("hex");
    const repository = createMemoryRepository();
    await repository.upsertConnection({
      workspaceId: "workspace_a", igUserId: "ig_unknown", username: "creator",
      accessTokenEncrypted: sealSecret("unknown-expiry", key), status: "CONNECTED",
    });
    const refresher = vi.fn().mockResolvedValue({ accessToken: "fresh", expiresIn: 5_184_000 });
    await expect(refreshExpiringInstagramTokens(repository, key, refresher, new Date("2026-08-20T00:00:00.000Z")))
      .resolves.toEqual({ refreshed: 1, failed: 0 });
    expect(refresher).toHaveBeenCalledWith("unknown-expiry");
    expect((await repository.listConnections("workspace_a"))[0]?.tokenExpiresAt).toBe("2026-10-19T00:00:00.000Z");
  });
});
