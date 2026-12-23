import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();

describe.skipIf(!url)("an account's access, on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("./prisma");
  const repository = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });

  // Whoever asks Meta reads the access first. Meanwhile the account may be connected again.
  it("is changed only while it is still the one that was read", async () => {
    const run = randomUUID();
    const workspaceId = `workspace_${run}`;
    await repository.ensureWorkspace(workspaceId, `${run}@example.test`, run);
    const connect = (accessTokenEncrypted: string) => repository.upsertConnection({ workspaceId, igUserId: `ig_${run}`, username: "shop", accessTokenEncrypted, status: "CONNECTED" });
    const { id } = await connect("old");
    const page = await repository.upsertFacebookPage({ workspaceId, pageId: `page_${run}`, pageName: "Shop", accessTokenEncrypted: "old", status: "CONNECTED" });
    await connect("new");
    await repository.upsertFacebookPage({ workspaceId, pageId: `page_${run}`, pageName: "Shop", accessTokenEncrypted: "new", status: "CONNECTED" });

    expect(await repository.updateConnectionToken(id, "old, renewed", undefined, "old")).toBe(false);
    expect(await repository.updateConnectionStatus(id, "EXPIRED", "old")).toBe(false);
    expect(await repository.updateFacebookPageStatus(page.id, "EXPIRED", "old")).toBe(false);
    expect(await repository.listConnections(workspaceId)).toMatchObject([{ status: "CONNECTED", accessTokenEncrypted: "new" }]);
    expect(await repository.listFacebookPages(workspaceId)).toMatchObject([{ status: "CONNECTED", accessTokenEncrypted: "new" }]);

    expect(await repository.updateConnectionToken(id, "new, renewed", undefined, "new")).toBe(true);
    expect(await repository.updateConnectionStatus(id, "EXPIRED", "new, renewed")).toBe(true);
    expect(await repository.updateFacebookPageStatus(page.id, "EXPIRED", "new")).toBe(true);
    await repository.deleteConnection(workspaceId, id);
    expect(await repository.updateConnectionStatus(id, "EXPIRED")).toBe(false);
  });
});
