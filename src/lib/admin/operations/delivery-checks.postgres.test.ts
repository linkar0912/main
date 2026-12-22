import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

import { createTestWorkspace } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

describe.skipIf(!url)("broadcasts and their messages, on Postgres", async () => {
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

  it("says when a broadcast is due, and why Linkar closed one that nobody cancelled", async () => {
    workspaceId ||= await createTestWorkspace(prisma);
    const shown = async (data: { status: string; startsAt?: Date; closedReason?: string }) => {
      const id = `broadcast_${randomUUID()}`;
      await prisma.broadcast.create({ data: { id, workspaceId, name: "Sale", text: "Hello", segment: "all_contacts", ...data } });
      return (await createAdminOperationsRepository(prisma, "s".repeat(48)).get("broadcast", id))!.attributes;
    };
    const startsAt = new Date("2026-12-24T04:30:00Z");
    expect(await shown({ status: "PENDING", startsAt })).toEqual({ segment: "all_contacts", startsAt: startsAt.toISOString() });
    expect(await shown({ status: "CANCELLED", startsAt, closedReason: "missed_start" })).toMatchObject({ closedBecause: "Sending was off when it was due" });
    expect(await shown({ status: "CANCELLED", startsAt, closedReason: "no_messages_left" })).toMatchObject({ closedBecause: "The plan had no messages left that month" });
    expect(await shown({ status: "CANCELLED" })).toEqual({ segment: "all_contacts" });
  });
});
