import { afterAll, describe, expect, it, vi } from "vitest";

import { createTestAutomation, createTestInstagramAccount, createTestWorkspace } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();

describe.skipIf(!url)("overview totals on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { loadAdminOverview } = await import("./overview");
  let workspaceId = "";
  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.$disconnect();
  });

  it("leaves out what belongs to a suspended workspace", async () => {
    workspaceId = await createTestWorkspace(prisma);
    await createTestInstagramAccount(prisma, workspaceId);
    await createTestAutomation(prisma, workspaceId);
    const count = async () => {
      const { connections, automations } = await loadAdminOverview();
      return [connections.instagram, automations.active];
    };
    const setStatus = (status: "ACTIVE" | "SUSPENDED") => prisma.workspace.update({ where: { id: workspaceId }, data: { status } });
    // These are totals over the whole database, so other tests can move them in between.
    await vi.waitFor(async () => {
      await setStatus("ACTIVE");
      const [accounts, live] = await count();
      await setStatus("SUSPENDED");
      expect(await count()).toEqual([accounts - 1, live - 1]);
    }, { timeout: 10_000, interval: 100 });
  });
});
