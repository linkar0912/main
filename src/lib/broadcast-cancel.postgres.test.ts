import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ getValidatedSession: vi.fn() }));
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));

const url = testDatabaseUrl();

// The memory store has no check constraints, so only a real database can say
// whether "cancelled" is a state it accepts.
describe.skipIf(!url)("cancelling a broadcast on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("@/src/lib/prisma");
  const { executeAdminOperation } = await import("@/src/lib/admin/operations/service");
  const { DELETE } = await import("@/app/api/broadcasts/[id]/route");
  const repository = createPrismaRepository(prisma);
  let workspaceId = "";

  beforeEach(async () => {
    workspaceId = `workspace_${randomUUID()}`;
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    mocks.getValidatedSession.mockResolvedValue({ userId: "user_1", email: "owner@example.test", workspaceId });
  });
  afterAll(async () => { await prisma.$disconnect(); });

  /** One message sent, one that may be retried and two still waiting. */
  async function seedBroadcast() {
    const broadcast = await repository.createBroadcast(workspaceId, {
      name: "Diwali offer", text: "Hello", segment: "all_contacts", total: 4, status: "RUNNING",
    });
    const rows = await repository.ensureOutboundDeliveries(["sent", "retry", "waiting_1", "waiting_2"].map((person) => ({
      deliveryKey: `broadcast:${broadcast.id}:ig_1:${person}`,
      workspaceId,
      broadcastId: broadcast.id,
      instagramAccountId: "ig_1",
      recipientId: person,
      kind: "BROADCAST_RECIPIENT" as const,
      payload: { type: "text", text: "Hello" },
    })));
    await prisma.outboundDelivery.update({ where: { deliveryKey: rows[0]!.deliveryKey }, data: { state: "SENT", resultCode: "DELIVERED" } });
    await prisma.outboundDelivery.update({ where: { deliveryKey: rows[1]!.deliveryKey }, data: { state: "FAILED", retryable: true } });
    return broadcast;
  }

  async function states(broadcastId: string) {
    const rows = await prisma.outboundDelivery.findMany({ where: { broadcastId }, orderBy: { recipientId: "asc" }, select: { state: true } });
    return rows.map((row) => row.state);
  }

  it("stops everyone still waiting when the customer presses Cancel", async () => {
    const broadcast = await seedBroadcast();

    const response = await DELETE(
      new Request("http://localhost/api/broadcasts/x", { method: "DELETE" }),
      { params: Promise.resolve({ id: broadcast.id }) },
    );

    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({ status: "CANCELLED", sent: 1, skipped: 3, failed: 0 });
    expect(await states(broadcast.id)).toEqual(["CANCELLED", "SENT", "CANCELLED", "CANCELLED"]);
    const claim = await repository.claimOutboundDelivery(
      `broadcast:${broadcast.id}:ig_1:waiting_1`, "worker", new Date(Date.now() + 60_000).toISOString(),
    );
    expect(claim.claimed).toBe(false);
  });

  it("stops everyone still waiting from the owner console", async () => {
    const broadcast = await seedBroadcast();
    const { version } = await prisma.broadcast.findUniqueOrThrow({ where: { id: broadcast.id } });

    const result = await executeAdminOperation("broadcast", broadcast.id, { action: "cancel_pending", version, input: {} }, "user_owner");

    expect(result).toMatchObject({ cancelled: 3 });
    expect(await states(broadcast.id)).toEqual(["CANCELLED", "SENT", "CANCELLED", "CANCELLED"]);
  });

  it("stops one waiting message from the owner console", async () => {
    const broadcast = await seedBroadcast();
    const delivery = await prisma.outboundDelivery.findUniqueOrThrow({ where: { deliveryKey: `broadcast:${broadcast.id}:ig_1:waiting_2` } });

    await executeAdminOperation("delivery", delivery.id, { action: "cancel_pending", version: delivery.version, input: {} }, "user_owner");

    expect((await prisma.outboundDelivery.findUniqueOrThrow({ where: { id: delivery.id } })).state).toBe("CANCELLED");
  });

  it("still refuses a state nobody defined", async () => {
    const broadcast = await seedBroadcast();
    await expect(prisma.outboundDelivery.updateMany({ where: { broadcastId: broadcast.id }, data: { state: "PAUSED" } })).rejects.toThrow();
  });
});
