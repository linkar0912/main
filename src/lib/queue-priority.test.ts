import { beforeEach, describe, expect, it, vi } from "vitest";
import { LEAD_RETRY_SPAN_MS } from "./automation/lead-retry";

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  getJob: vi.fn(),
  names: [] as string[],
}));

vi.mock("bullmq", () => ({
  Queue: class {
    constructor(name: string) { mocks.names.push(name); }
    add = mocks.add;
    getJob = mocks.getJob;
  },
}));

vi.mock("ioredis", () => ({ default: class Redis {} }));

process.env.REDIS_URL = "redis://queue-priority.test";

const {
  enqueueAdminDeletion,
  enqueueAdminMaintenance,
  enqueueBroadcastSends,
  enqueueFlowFollowUps,
  enqueueLeadDelivery,
  QUEUE_PRIORITY,
} = await import("./queue");

describe("queue priority tiers", () => {
  beforeEach(() => {
    mocks.add.mockReset().mockResolvedValue(undefined);
    mocks.getJob.mockReset().mockResolvedValue(null);
    mocks.names.length = 0;
    delete (globalThis as { linkarWebhookQueue?: unknown }).linkarWebhookQueue;
    delete (globalThis as { linkarBulkQueue?: unknown }).linkarBulkQueue;
  });

  it("uses separate consumers for realtime and bulk jobs", async () => {
    await enqueueAdminMaintenance("delivery_reconciliation");
    await enqueueLeadDelivery({ deliveryKey: "lead_1", workspaceId: "workspace_1", kind: "LEAD_WEBHOOK" });

    expect(mocks.names).toEqual(["linkar-webhooks", "linkar-bulk"]);
  });

  it("tries a lead again for about a day, waiting longer each time", async () => {
    await enqueueLeadDelivery({ deliveryKey: "lead_1", workspaceId: "workspace_1", kind: "LEAD_WEBHOOK" });
    const { attempts, backoff } = mocks.add.mock.lastCall![2] as { attempts: number; backoff: { type: string; delay: number } };
    expect(backoff.type).toBe("exponential");
    // BullMQ waits delay * 2^(n-1) before retry n.
    const waits = Array.from({ length: attempts - 1 }, (_, retry) => backoff.delay * 2 ** retry);
    const total = waits.reduce((sum, wait) => sum + wait, 0);
    expect(waits[0]).toBeLessThanOrEqual(60_000);
    expect(total).toBeGreaterThan(24 * 60 * 60_000);
    expect(total).toBeLessThan(LEAD_RETRY_SPAN_MS);
  });

  it("keeps interactive follow-ups ahead of bulk delivery", async () => {
    await enqueueFlowFollowUps([{
      deliveryKey: "followup_1",
      workspaceId: "workspace_1",
      automationId: "automation_1",
      instagramAccountId: "ig_1",
      recipientId: "person_1",
      delayMinutes: 5,
      message: { type: "text", text: "Still interested?" },
    }]);
    expect(mocks.add).toHaveBeenLastCalledWith(
      "flow-followup",
      expect.any(Object),
      expect.objectContaining({ priority: QUEUE_PRIORITY.INTERACTIVE }),
    );

    await enqueueLeadDelivery({
      deliveryKey: "lead_1",
      workspaceId: "workspace_1",
      kind: "LEAD_WEBHOOK",
    });
    expect(mocks.add).toHaveBeenLastCalledWith(
      "lead-delivery",
      expect.any(Object),
      expect.objectContaining({ priority: QUEUE_PRIORITY.BULK }),
    );

    await enqueueBroadcastSends([{
      deliveryKey: "broadcast_1",
      broadcastId: "broadcast_1",
      workspaceId: "workspace_1",
      igAccountId: "ig_1",
      igScopedUserId: "person_1",
    }]);
    expect(mocks.add).toHaveBeenLastCalledWith(
      "broadcast-send",
      expect.any(Object),
      expect.objectContaining({ priority: QUEUE_PRIORITY.BULK }),
    );
  });

  it("keeps maintenance and deletion work in the lowest tier", async () => {
    await enqueueAdminMaintenance("delivery_reconciliation");
    expect(mocks.add).toHaveBeenLastCalledWith(
      "admin-maintenance",
      expect.any(Object),
      expect.objectContaining({ priority: QUEUE_PRIORITY.MAINTENANCE }),
    );

    await enqueueAdminDeletion("deletion_1");
    expect(mocks.add).toHaveBeenLastCalledWith(
      "admin-deletion",
      expect.any(Object),
      expect.objectContaining({ priority: QUEUE_PRIORITY.MAINTENANCE }),
    );
  });
});
