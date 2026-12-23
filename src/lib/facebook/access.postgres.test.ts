import { afterAll, describe, vi } from "vitest";
import { describeFacebookAccess } from "@/src/test/facebook-access-cases";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

describe.skipIf(!url)("Facebook Pages on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("../prisma");
  const repository = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });

  describeFacebookAccess("the same rule as the memory store", () => repository);
});
