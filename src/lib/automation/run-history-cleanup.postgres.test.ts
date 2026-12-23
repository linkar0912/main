import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";
import { clearUnmatchedRuns, CLEANUP_BATCH_SIZE } from "./run-history-cleanup";

vi.mock("server-only", () => ({}));

/** CLEANUP_TEST_ROWS=200000 for the size of a busy workspace's history. */
const ROWS = Number(process.env.CLEANUP_TEST_ROWS ?? 10_000);
const NIGHT = "2026-12-27T21:00:00.000Z"; // 2:30 in India

const url = testDatabaseUrl();
describe.skipIf(!url)("clearing the run history on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("../prisma");
  const repository = createPrismaRepository(prisma);
  afterEach(() => vi.useRealTimers());
  afterAll(async () => { await prisma.$disconnect(); });

  async function history() {
    const workspaceId = `workspace_${randomUUID()}`;
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    const { id: automationId } = await repository.createAutomation(workspaceId, {
      name: "Prices",
      definition: { version: 1, trigger: { type: "message", match: "keyword", keywords: ["price"] }, conditions: [], actions: [{ type: "send_text", text: "Rs 499" }] },
    });
    const rows = (kind: string, status: string, reason: string, count: number, at: string) => prisma.$executeRaw`
      INSERT INTO "AutomationExecution" ("id", "workspaceId", "automationId", "externalEventId", "dedupeKey", "status", "reason", "createdAt")
      SELECT gen_random_uuid()::text, ${workspaceId}, ${automationId}, ${kind} || n, ${kind} || n, ${status}::"ExecutionStatus", ${reason}, ${at}::timestamp + n * interval '1 second'
      FROM generate_series(1, ${count}::int) AS n`;
    await rows("old", "SKIPPED", "trigger did not match", ROWS, "2026-11-20 00:00:00");
    await rows("sent", "SENT", "reply", Math.ceil(ROWS / 4), "2026-11-20 00:00:00");
    await rows("recent", "SKIPPED", "trigger did not match", 50, "2026-12-26 00:00:00");
    await prisma.$executeRaw`ANALYZE "AutomationExecution"`;
    return { workspaceId, automationId };
  }

  it(`clears ${ROWS} rows in a minute without holding up a reply`, async () => {
    const { workspaceId, automationId } = await history();
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(NIGHT) });

    const batches: number[] = [];
    let running = true;
    const started = performance.now();
    const cleaning = clearUnmatchedRuns({
      deleteUnmatchedExecutions: async (beforeIso, limit) => {
        const from = performance.now();
        const deleted = await repository.deleteUnmatchedExecutions(beforeIso, limit);
        batches.push(performance.now() - from);
        return deleted;
      },
    }, () => false).finally(() => { running = false; });

    // Comments keep coming in meanwhile, each with a claim of its own.
    const waits: number[] = [];
    for (let index = 0; running; index += 1) {
      const from = performance.now();
      const dedupeKey = `${automationId}:live-${index}`;
      expect(await repository.claimExecution({ workspaceId, automationId, externalEventId: `live-${index}`, dedupeKey })).toBeTruthy();
      await repository.completeExecution(workspaceId, dedupeKey, { status: "SENT" });
      waits.push(performance.now() - from);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await cleaning).toBeGreaterThanOrEqual(ROWS);
    const seconds = (performance.now() - started) / 1_000;
    console.info(`${ROWS} rows in ${seconds.toFixed(1)} s, ${batches.length} batches, longest ${Math.max(...batches).toFixed(0)} ms; ${waits.length} replies meanwhile, slowest ${Math.max(...waits).toFixed(0)} ms`);

    expect(seconds).toBeLessThan(60);
    expect(Math.max(...batches)).toBeLessThan(2_000);
    expect(Math.max(...waits)).toBeLessThan(1_000);
    const left = await prisma.automationExecution.groupBy({ by: ["status", "reason"], where: { workspaceId, dedupeKey: { not: { contains: ":live-" } } }, _count: true, orderBy: { status: "asc" } });
    expect(left.map((row) => [row.status, row._count])).toEqual([["SENT", Math.ceil(ROWS / 4)], ["SKIPPED", 50]]);
  }, 180_000);

  it("finds the rows without reading the whole history", async () => {
    await history();
    const plan = await prisma.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(`
      EXPLAIN SELECT "id" FROM "AutomationExecution"
      WHERE "status" = 'SKIPPED' AND "reason" = 'trigger did not match' AND "createdAt" < now()
      ORDER BY "createdAt" LIMIT ${CLEANUP_BATCH_SIZE} FOR UPDATE SKIP LOCKED`);
    expect(plan.map((line) => line["QUERY PLAN"]).join("\n")).toContain("AutomationExecution_no_match_createdAt_idx");
  }, 60_000);
});
