import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";

const mocks = vi.hoisted(() => ({ session: vi.fn(), afterwards: [] as Array<() => Promise<unknown>>, disconnect: vi.fn(async () => undefined), error: vi.fn() }));
let repository = createMemoryRepository();
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.session }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));
vi.mock("@/src/lib/after-response", () => ({ afterResponse: (_label: string, task: () => Promise<unknown>) => void mocks.afterwards.push(task) }));
vi.mock("@/src/lib/admin/deletion/disconnect-providers", () => ({ disconnectProvidersAtMeta: mocks.disconnect }));
vi.mock("@/src/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: mocks.error } }));
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => ({ appUrl: "https://app.linkar.in", authSessionSecret: "test-secret-at-least-32-characters", trustedProxyHops: 1, platformOwnerUserIds: [] }) }));
const { POST } = await import("./route");

const close = (name: unknown, headers: Record<string, string> = {}) => POST(new Request("https://app.linkar.in/api/workspace/close", {
  method: "POST", headers: { "content-type": "application/json", origin: "https://app.linkar.in", ...headers }, body: JSON.stringify({ name }),
}));
const as = (name: string) => mocks.session.mockResolvedValue({ userId: name, email: `${name}@example.com`, workspaceId: "w1" });
const status = () => repository.getWorkspaceStatus("w1");

beforeEach(async () => {
  mocks.afterwards = [];
  mocks.disconnect.mockClear();
  repository = createMemoryRepository();
  await repository.ensureWorkspace("w1", "owner@example.com", "owner");
  await repository.renameWorkspace("w1", "Priya's bakery");
  await repository.addMember("w1", "admin@example.com", "ADMIN", "admin");
  await repository.upsertConnection({ workspaceId: "w1", igUserId: "ig_1", username: "priyas.bakery", accessTokenEncrypted: "x", status: "CONNECTED" });
  as("owner");
});

describe("POST /api/workspace/close", () => {
  it("closes the workspace for a week and disconnects its accounts", async () => {
    const before = Date.now();
    const response = await close("  priya's  BAKERY ");
    expect([response.status, await response.json()]).toEqual([200, { data: { closed: true } }]);
    expect(await status()).toBe("DELETION_PENDING");
    const [closed] = await repository.listWorkspaceAccess("owner");
    const kept = Date.parse(closed.deletionScheduledAt!) - before;
    expect(kept).toBeGreaterThanOrEqual(7 * 86_400_000);
    expect(kept).toBeLessThan(7 * 86_400_000 + 60_000);

    // The person is not kept waiting for Meta.
    expect(mocks.disconnect).not.toHaveBeenCalled();
    for (const task of mocks.afterwards) await task();
    expect(mocks.disconnect).toHaveBeenCalledWith(["w1"]);
    expect(await repository.listConnections("w1")).toEqual([]);
  });

  it.each([["another name", "Priya's cakes"], ["nothing", ""], ["no text", null]])("changes nothing when the name typed is %s", async (_what, name) => {
    const response = await close(name);
    expect([response.status, await response.json()]).toEqual([400, { error: "name_mismatch" }]);
    expect(await status()).toBe("ACTIVE");
  });

  it("goes by what the workspace is called on screen when nobody named it", async () => {
    await repository.renameWorkspace("w1", "Linkar workspace");
    expect((await close("Linkar workspace")).status).toBe(400);
    expect((await close("@priyas.bakery")).status).toBe(200);
  });

  it("listens only to the owner, on Linkar's own pages", async () => {
    as("admin");
    expect((await close("Priya's bakery")).status).toBe(403);
    as("owner");
    expect((await close("Priya's bakery", { origin: "https://evil.example" })).status).toBe(403);
    mocks.session.mockResolvedValue(null);
    expect((await close("Priya's bakery")).status).toBe(401);
    expect(await status()).toBe("ACTIVE");
  });

  it("says so when the workspace could not be closed", async () => {
    vi.spyOn(repository, "closeWorkspace").mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("pool timeout"));
    const suspended = await close("Priya's bakery");
    expect([suspended.status, await suspended.json()]).toEqual([409, { error: "not_open" }]);
    const failed = await close("Priya's bakery");
    expect([failed.status, await failed.json()]).toEqual([503, { error: "close_failed" }]);
    expect(mocks.afterwards).toEqual([]);
  });
});
