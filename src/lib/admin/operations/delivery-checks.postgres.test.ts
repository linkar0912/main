import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

import { createTestWorkspace } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

describe.skipIf(!url)("one message of a broadcast, on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { executeAdminOperation } = await import("./service");
  const { createAdminOperationsRepository } = await import("./repository");
  let workspaceId = "";
  afterAll(async () => { await prisma.workspace.deleteMany({ where: { id: workspaceId } }); await prisma.$disconnect(); });

  it.each(["retry", "cancel_pending"])("%s says that the whole broadcast was cancelled", async (action) => {
    workspaceId ||= await createTestWorkspace(prisma);
    const broadcastId = `broadcast_${randomUUID()}`;
    await prisma.broadcast.create({ data: { id: broadcastId, workspaceId, name: "Sale", text: "Hello", segment: "all_contacts", status: "CANCELLED", total: 1 } });
    const id = `delivery_${randomUUID()}`;
    await prisma.outboundDelivery.create({ data: { id, workspaceId, deliveryKey: `broadcast:${broadcastId}:ig_1:person`, kind: "BROADCAST_RECIPIENT", recipientId: "person", instagramAccountId: "ig_1", broadcastId, payload: {}, state: "FAILED", retryable: true } });
    const words = "The broadcast “Sale” was cancelled, so this message will not be sent.";

    const detail = await createAdminOperationsRepository(prisma, "s".repeat(48)).get("delivery", id);
    expect(detail!.allowedActions).toContain(action);
    expect(detail!.effects![action]).toEqual({ lines: [words], refused: true });
    await expect(executeAdminOperation("delivery", id, { action, version: 1, input: {} }, "owner")).rejects.toMatchObject({ status: 409, code: "broadcast_cancelled", publicMessage: words });
    expect(await prisma.outboundDelivery.findUniqueOrThrow({ where: { id } })).toMatchObject({ state: "FAILED", retryable: true, version: 1 });
  });
});
