import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

import { callAsOwner } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

describe.skipIf(!url)("the audit log on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { listAdminAuditEvents } = await import("./repository");
  const { POST } = await import("@/app/api/admin/audit/export/route");
  afterAll(async () => { await prisma.$disconnect(); });

  /** Rows of one made-up action, so other tests' rows never count. */
  async function seed(action: string, rows: Array<{ phase?: "ATTEMPT" | "SUCCESS" | "FAILURE"; requestId?: string; createdAt: Date; actorUserId?: string }>) {
    await prisma.adminAuditEvent.createMany({ data: rows.map((row) => ({ id: `audit_${randomUUID()}`, requestId: row.requestId ?? randomUUID(), phase: row.phase ?? "SUCCESS", actorUserId: row.actorUserId ?? "u1", actorEmail: "owner@example.test", sessionId: "s", action, targetType: "test", targetId: "t", reason: "Test, with a \"comma\"\nand a new line", ipHash: "h", userAgent: "test", createdAt: row.createdAt })) });
  }

  it("finds what one person did by their user ID or their email", async () => {
    const action = `test.${randomUUID()}`;
    const person = randomUUID();
    await seed(action, [{ actorUserId: person, createdAt: new Date() }, { createdAt: new Date() }]);
    expect((await listAdminAuditEvents({ action, actor: person.toUpperCase() })).items.map((row) => row.actorUserId)).toEqual([person]);
    expect((await listAdminAuditEvents({ action, actor: "OWNER@example" })).items).toHaveLength(2);
  });

  it("takes a day as that whole day in India", async () => {
    const action = `test.${randomUUID()}`;
    // 23:30 on the 9th, 00:30 and 23:30 on the 10th, and 00:30 on the 11th, Indian time.
    await seed(action, ["2026-12-09T18:00:00Z", "2026-12-09T19:00:00Z", "2026-12-10T18:00:00Z", "2026-12-10T19:00:00Z"].map((at) => ({ createdAt: new Date(at) })));
    const { items } = await listAdminAuditEvents({ action, from: "2026-12-10", to: "2026-12-10" });
    expect(items.map((row) => row.createdAt.toISOString())).toEqual(["2026-12-10T18:00:00.000Z", "2026-12-09T19:00:00.000Z"]);
  });

  it("finds actions that started and never got a result", async () => {
    const action = `test.${randomUUID()}`;
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    await seed(action, [
      { requestId: `${action}-done`, phase: "ATTEMPT", createdAt: minutesAgo(10) }, { requestId: `${action}-done`, phase: "FAILURE", createdAt: minutesAgo(10) },
      { requestId: `${action}-lost`, phase: "ATTEMPT", createdAt: minutesAgo(9) },
      { requestId: `${action}-running`, phase: "ATTEMPT", createdAt: minutesAgo(0) },
    ]);
    expect((await listAdminAuditEvents({ action, phase: "UNFINISHED" })).items.map((row) => row.requestId)).toEqual([`${action}-lost`]);
  });

  it("exports every matching row, also far beyond 10,000, and logs how many", async () => {
    const action = `test.${randomUUID()}`;
    const start = Date.parse("2026-11-01T00:00:00Z");
    // Several rows share each moment, which is where a paged read can skip or repeat one.
    await seed(action, Array.from({ length: 12_345 }, (_, index) => ({ createdAt: new Date(start + Math.floor(index / 7) * 1_000) })));
    const { status, text } = await callAsOwner(POST, { method: "POST", body: { action } });
    expect(status).toBe(200);
    const ids = text.match(/^"audit_[^"]+"/gm) ?? [];
    expect(ids).toHaveLength(12_345);
    expect(new Set(ids).size).toBe(12_345);
    expect(text.startsWith('"id","requestId","phase"')).toBe(true);
    const logged = await prisma.adminAuditEvent.findMany({ where: { action: "audit.export", phase: "SUCCESS" }, select: { after: true } });
    expect(logged).toContainEqual({ after: { rowCount: 12_345, filters: { action } } });
  }, 60_000);
});
