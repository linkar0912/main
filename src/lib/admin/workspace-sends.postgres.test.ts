import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

import { createTestWorkspace } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

describe.skipIf(!url)("sends that need attention, on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { loadSendProblems } = await import("./workspace-sends");
  const { createAdminOperationsRepository } = await import("./operations/repository");
  const { AdminOperationFilterSchema } = await import("./operations/query-schema");
  const workspaceIds: string[] = [];
  afterAll(async () => { await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } }); await prisma.$disconnect(); });

  it("counts what failed in 7 days, not what was left out on purpose, and the list shows the same rows", async () => {
    const [workspaceId, other] = [await createTestWorkspace(prisma), await createTestWorkspace(prisma)];
    workspaceIds.push(workspaceId, other);
    const now = new Date();
    const send = (kind: string, state: string, resultCode: string | null, input: { days?: number; workspaceId?: string } = {}) => prisma.outboundDelivery.create({ data: {
      id: `delivery_${randomUUID()}`, deliveryKey: randomUUID(), workspaceId: input.workspaceId ?? workspaceId, kind, state, resultCode, payload: {}, recipientId: "person", instagramAccountId: "ig",
      createdAt: new Date(now.getTime() - (input.days ?? 1) * 24 * 60 * 60 * 1_000),
    } });
    await send("CLASSIC_ACTION", "FAILED", "PROVIDER_REJECTED");
    await send("BROADCAST_RECIPIENT", "FAILED", null);
    await send("LEAD_EMAIL", "FAILED", "RETRYABLE_REJECTION");
    await send("LEAD_WEBHOOK", "FAILED", "PROVIDER_REJECTED");
    await send("CLASSIC_ACTION", "UNKNOWN", "AMBIGUOUS");
    await send("BROADCAST_RECIPIENT", "FAILED", "SUPPRESSED");
    await send("BROADCAST_RECIPIENT", "FAILED", "WINDOW_CLOSED");
    await send("CLASSIC_ACTION", "SENT", "DELIVERED");
    await send("CLASSIC_ACTION", "FAILED", "PROVIDER_REJECTED", { days: 8 });
    await send("CLASSIC_ACTION", "FAILED", "PROVIDER_REJECTED", { workspaceId: other });

    const problems = await loadSendProblems(workspaceId, now);
    expect(problems).toMatchObject({ failed: { messages: 2, leadEmails: 1, leadWebhooks: 1 }, unanswered: 1 });

    const list = async (status: string, provider?: string) => (await createAdminOperationsRepository(prisma, "s".repeat(48))
      .list("delivery", AdminOperationFilterSchema.parse({ workspaceId, status, from: problems.since, provider }))).items;
    expect(await list("FAILED")).toHaveLength(4);
    expect(await list("FAILED", "instagram")).toHaveLength(4);
    expect(await list("UNKNOWN")).toHaveLength(1);
    const skipped = await list("SKIPPED");
    expect(skipped.map((item) => item.status)).toEqual(["SKIPPED", "SKIPPED"]);
    expect(await createAdminOperationsRepository(prisma, "s".repeat(48)).get("delivery", skipped[0].id)).toMatchObject({ status: "SKIPPED" });
  });
});
