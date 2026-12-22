import { randomUUID } from "node:crypto";
import { afterAll, describe, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";
import { describeSequenceEnrollments } from "@/src/test/sequence-contract";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();

describe.skipIf(!url)("people in a sequence on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("@/src/lib/prisma");
  const repository = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });

  describeSequenceEnrollments({
    repository: () => repository,
    newWorkspace: async () => {
      const id = `workspace_${randomUUID()}`;
      await repository.ensureWorkspace(id, "owner@example.test", randomUUID());
      return id;
    },
  });
});
