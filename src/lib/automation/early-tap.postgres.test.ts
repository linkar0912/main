import { afterAll, describe, vi } from "vitest";
import { describeEarlyTaps } from "@/src/test/early-tap-cases";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
describe.skipIf(!url)("on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("../prisma");
  const repository = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });
  describeEarlyTaps("a tap that is faster than our notes", () => repository);
});
