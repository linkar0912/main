import { afterAll, describe, vi } from "vitest";
import { describeLinkarLine } from "@/src/test/linkar-line-cases";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
describe.skipIf(!url)("on Postgres", async () => {
  if (!url) return;
  const { getEntitlementService } = await import("../entitlements/service");
  const { createPrismaRepository, prisma } = await import("../prisma");
  const repository = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });
  // Each workspace gets a plan of its own, so that no other test sees it change.
  describeLinkarLine("the line that ends every automatic message", () => repository, async (workspaceId, on) => {
    const id = `plan_${workspaceId}`;
    await prisma.planDefinition.upsert({ where: { id }, create: { id, key: id, name: "Shop", linkarLineEnabled: on }, update: { linkarLineEnabled: on } });
    await prisma.workspaceEntitlement.update({ where: { workspaceId }, data: { planId: id } });
    // As after the 30 seconds an answer is kept.
    getEntitlementService().invalidateWorkspace(workspaceId);
  });
});
