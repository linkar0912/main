import { randomUUID } from "node:crypto";
import { afterAll, describe, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";
import { describeReplyCounts } from "@/src/test/reply-count-contract";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();

describe.skipIf(!url)("counting replies, people and clicks on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("@/src/lib/prisma");
  const repository = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });

  describeReplyCounts({
    repository: () => repository,
    newWorkspace: async () => {
      const id = `workspace_${randomUUID()}`;
      await repository.ensureWorkspace(id, "owner@example.test", randomUUID());
      return id;
    },
    age: async (workspaceId, minutes) => {
      await prisma.$executeRaw`UPDATE "OutboundDelivery" SET "updatedAt" = "updatedAt" - make_interval(mins => ${minutes}::int) WHERE "workspaceId" = ${workspaceId}`;
    },
  });
});
