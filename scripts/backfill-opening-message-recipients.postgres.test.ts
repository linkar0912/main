import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";
import { backfillOpeningMessageRecipients } from "./backfill-opening-message-recipients.mjs";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

it("rejects an unusable batch size before touching the database", async () => {
  const prisma = { $queryRaw: vi.fn() };
  await expect(backfillOpeningMessageRecipients({ prisma, batchSize: 0 })).rejects.toThrow("invalid_batch_size");
  expect(prisma.$queryRaw).not.toHaveBeenCalled();
});

describe.skipIf(!url)("earlier opening messages", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  afterAll(async () => { await prisma.$disconnect(); });

  it("get the person they went to, once, and nothing else is touched", async () => {
    const id = randomUUID();
    const instagramAccountId = `ig_${id}`;
    const workspace = await prisma.workspace.create({ data: { id: `workspace_${id}`, name: "Studio", slug: id } });
    const automation = await prisma.automation.create({
      data: { id: `automation_${id}`, workspaceId: workspace.id, name: "Guide", status: "PAUSED", provider: "INSTAGRAM", instagramAccountId, definition: {} },
    });
    const participant = (name: string, igScopedUserId: string | null) => prisma.automationParticipant.create({
      data: {
        id: `${name}_${id}`, workspaceId: workspace.id, automationId: automation.id, instagramAccountId, igScopedUserId,
        sourceCommentId: `${name}_comment`, sourceMediaId: "media_1", sourceMediaSnapshot: {},
      },
    });
    const [answered, waiting] = [await participant("answered", "person_1"), await participant("waiting", null)];
    const sent = (participantId: string, action: string, recipientId: string | null = null) => prisma.outboundDelivery.create({
      data: {
        id: `${action}_${participantId}`, deliveryKey: `campaign:${participantId}:action:${action}`, workspaceId: workspace.id, kind: "CAMPAIGN_ACTION",
        instagramAccountId, participantId, recipientId, state: "SENT", payload: { text: action },
      },
    });
    for (const [row, action, person] of [
      [answered, "opening_reply", null], [answered, "public_reply", null], [answered, "final_delivery", "person_1"], [waiting, "opening_reply", null],
    ] as const) await sent(row.id, action, person);

    // One row at a time, so the walk has to get past the ones it leaves alone.
    expect((await backfillOpeningMessageRecipients({ prisma, batchSize: 1, pauseMs: 0 })).updated).toBe(1);
    expect((await backfillOpeningMessageRecipients({ prisma, pauseMs: 0 })).updated).toBe(0);

    const rows = await prisma.outboundDelivery.findMany({ where: { workspaceId: workspace.id }, select: { id: true, recipientId: true }, orderBy: { id: "asc" } });
    expect(rows).toEqual([
      { id: `final_delivery_${answered.id}`, recipientId: "person_1" },
      { id: `opening_reply_${answered.id}`, recipientId: "person_1" },
      { id: `opening_reply_${waiting.id}`, recipientId: null },
      { id: `public_reply_${answered.id}`, recipientId: null },
    ]);
    await prisma.workspace.delete({ where: { id: workspace.id } });
  });
});
