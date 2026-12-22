import { afterAll, describe, vi } from "vitest";
import { describeInboxStore } from "@/src/test/inbox-store-cases";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

describe.skipIf(!url)("the inbox on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("./prisma");
  const repository = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });
  describeInboxStore("the same rules as the memory store", () => repository);
});
