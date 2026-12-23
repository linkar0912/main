import { afterAll, describe, vi } from "vitest";
import { describeOptOut } from "@/src/test/opt-out-cases";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
describe.skipIf(!url)("on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("../prisma");
  const repository = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });
  describeOptOut("an opt-out", () => repository, {
    deleteContact: (workspaceId, igScopedUserId) => prisma.automationContact.deleteMany({ where: { workspaceId, igScopedUserId } }),
    putOverPlan: (igUserId) => prisma.instagramConnection.update({ where: { igUserId }, data: { planLimitedAt: new Date() } }),
  });
});
