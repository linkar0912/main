import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type FakeJob = { data: Record<string, unknown>; remove: () => Promise<void> };
type States = Record<string, FakeJob[]>;

const state = vi.hoisted(() => ({
  redisUrl: "redis://queue.test:6379",
  queues: {} as Record<string, Record<string, Array<{ data: Record<string, unknown>; remove: () => Promise<void> }>>>,
  /** Runs before each read, to move jobs while the clean-up is working. */
  beforeRead: undefined as undefined | (() => void),
}));

vi.mock("./env", () => ({ getServerEnv: () => ({ redisUrl: state.redisUrl }) }));
vi.mock("ioredis", () => ({ default: class Redis {} }));
vi.mock("bullmq", () => ({
  Queue: class Queue {
    constructor(readonly name: string) {}
    // As BullMQ does it: the range is applied to every state asked for.
    async getJobs(states: string[], start: number, end: number) {
      state.beforeRead?.();
      return states.flatMap((name) => (state.queues[this.name]?.[name] ?? []).slice(start, end + 1));
    }
  },
}));

const { BULK_QUEUE_NAME, WEBHOOK_QUEUE_NAME, deleteQueuedInstagramEvents, deleteQueuedWorkspaceEventsBatch } = await import("./queue");

/** Puts one job with this data into a queue's state. */
function add(queue: string, name: string, data: Record<string, unknown>): FakeJob {
  const states: States = (state.queues[queue] ??= {});
  const job: FakeJob = {
    data,
    remove: vi.fn(async () => {
      for (const jobs of Object.values(states)) {
        const index = jobs.indexOf(job);
        if (index >= 0) jobs.splice(index, 1);
      }
    }),
  };
  (states[name] ??= []).push(job);
  return job;
}

function left(match: (data: Record<string, unknown>) => boolean): number {
  return Object.values(state.queues).flatMap((states) => Object.values(states).flat()).filter((job) => match(job.data)).length;
}

describe("Instagram queue deletion", () => {
  function forgetQueues() {
    Object.assign(globalThis, { linkarWebhookQueue: undefined, linkarBulkQueue: undefined });
  }
  beforeEach(() => {
    state.queues = {};
    state.beforeRead = undefined;
    forgetQueues();
  });
  afterEach(forgetQueues);

  it("removes both webhook and broadcast jobs belonging to the Instagram account", async () => {
    add(WEBHOOK_QUEUE_NAME, "waiting", { accountId: "ig_target" });
    add(BULK_QUEUE_NAME, "delayed", { igAccountId: "ig_target" });
    const sibling = add(WEBHOOK_QUEUE_NAME, "waiting", { igAccountId: "ig_sibling" });

    await deleteQueuedInstagramEvents("ig_target");

    expect(left((data) => Object.values(data).includes("ig_target"))).toBe(0);
    expect(sibling.remove).not.toHaveBeenCalled();
  });

  it("removes follow-up jobs that carry the account as instagramAccountId", async () => {
    const followUp = add(WEBHOOK_QUEUE_NAME, "delayed", { instagramAccountId: "ig_target", automationId: "auto_1" });
    const sibling = add(WEBHOOK_QUEUE_NAME, "delayed", { instagramAccountId: "ig_sibling" });

    await deleteQueuedInstagramEvents("ig_target");

    expect(followUp.remove).toHaveBeenCalledOnce();
    expect(sibling.remove).not.toHaveBeenCalled();
  });

  it("removes events for several workspaces and leaves the others", async () => {
    add(WEBHOOK_QUEUE_NAME, "waiting", { workspaceId: "workspace_1" });
    add(BULK_QUEUE_NAME, "failed", { workspaceId: "workspace_2" });
    const preserved = add(WEBHOOK_QUEUE_NAME, "waiting", { workspaceId: "workspace_3" });

    await deleteQueuedWorkspaceEventsBatch(["workspace_1", "workspace_2"]);

    expect(left((data) => data.workspaceId !== "workspace_3")).toBe(0);
    expect(preserved.remove).not.toHaveBeenCalled();
  });

  // 2,400 waiting jobs across several states, mixed with other customers' own.
  function fillLongQueue() {
    for (let index = 0; index < 2_400; index += 1) {
      const name = ["waiting", "delayed", "prioritized"][index % 3]!;
      add(WEBHOOK_QUEUE_NAME, name, { workspaceId: "workspace_1", accountId: "ig_1" });
      if (index % 4 === 0) add(WEBHOOK_QUEUE_NAME, name, { workspaceId: "workspace_other", accountId: "ig_other" });
    }
  }

  it("clears all of a long queue for a workspace", async () => {
    fillLongQueue();
    await deleteQueuedWorkspaceEventsBatch(["workspace_1"]);
    expect(left((data) => data.workspaceId === "workspace_1")).toBe(0);
    expect(left((data) => data.workspaceId === "workspace_other")).toBe(600);
  });

  it("clears all of a long queue for an Instagram account", async () => {
    fillLongQueue();
    await deleteQueuedInstagramEvents("ig_1");
    expect(left((data) => data.accountId === "ig_1")).toBe(0);
    expect(left((data) => data.accountId === "ig_other")).toBe(600);
  });

  it.each([1, 2, 3, 4, 5, 6])("also removes a job that falls due just before read %i", async (dueAt) => {
    for (let index = 0; index < 3; index += 1) add(WEBHOOK_QUEUE_NAME, "waiting", { workspaceId: "workspace_other" });
    add(WEBHOOK_QUEUE_NAME, "delayed", { workspaceId: "workspace_1" });
    const { waiting, delayed } = state.queues[WEBHOOK_QUEUE_NAME]!;
    let reads = 0;
    state.beforeRead = () => {
      reads += 1;
      if (reads === dueAt) waiting!.push(...delayed!.splice(0));
    };
    await deleteQueuedWorkspaceEventsBatch(["workspace_1"]);
    expect(left((data) => data.workspaceId === "workspace_1")).toBe(0);
  });

  it("asks to be tried again while one of the jobs is running", async () => {
    add(WEBHOOK_QUEUE_NAME, "waiting", { workspaceId: "workspace_1", accountId: "ig_1" });
    add(WEBHOOK_QUEUE_NAME, "active", { workspaceId: "workspace_1", accountId: "ig_1" });
    await expect(deleteQueuedWorkspaceEventsBatch(["workspace_1"])).rejects.toThrow("workspace_jobs_active");
    await expect(deleteQueuedInstagramEvents("ig_1")).rejects.toThrow("waiting for an active queue job");
    expect(state.queues[WEBHOOK_QUEUE_NAME]!.waiting).toHaveLength(0);
  });
});
