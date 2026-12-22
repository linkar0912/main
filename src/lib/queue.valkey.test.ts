import { DelayedError, Queue, Worker, type Job } from "bullmq";
import Redis from "ioredis";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// Runs only against a throwaway Valkey, because these numbers come from
// BullMQ's own keys and no double can prove them:
//   TEST_REDIS_URL=redis://127.0.0.1:6390 pnpm exec vitest run src/lib/queue.valkey.test.ts
const url = process.env.TEST_REDIS_URL;

describe.skipIf(!url)("admin queue numbers on a real Valkey", async () => {
  if (!url) return;
  vi.stubEnv("REDIS_URL", url);
  const { BULK_QUEUE_NAME, discardAdminQueueJobs, forgetOldJobs, getAdminQueueSnapshot, listAdminFailedJobs } = await import("./queue");
  const redis = new Redis(url, { maxRetriesPerRequest: null });
  const queue = new Queue(BULK_QUEUE_NAME, { connection: redis });
  const MINUTE = 60_000;

  async function runWith(handler: (job: Job, token?: string) => Promise<unknown>, until: () => Promise<boolean>) {
    const connection = new Redis(url!, { maxRetriesPerRequest: null });
    const worker = new Worker(BULK_QUEUE_NAME, handler, { connection });
    try {
      await vi.waitFor(async () => expect(await until()).toBe(true), { timeout: 8_000, interval: 25 });
    } finally {
      await worker.close();
      connection.disconnect();
    }
  }
  const fail = async (names: string[]) => {
    await queue.addBulk(names.map((id) => ({ name: "broadcast-send", data: {}, opts: { jobId: id } })));
    const before = await queue.getFailedCount();
    await runWith(async () => { throw new Error("PROVIDER_REJECTED"); }, async () => await queue.getFailedCount() === before + names.length);
  };
  /** Makes a failed job look as if it had failed `ms` ago. */
  const failedAgo = async (id: string, ms: number) => {
    await redis.zadd(queue.toKey("failed"), "XX", Date.now() - ms, id);
    await redis.hset(queue.toKey(id), "finishedOn", Date.now() - ms);
  };

  beforeEach(async () => { await redis.flushdb(); });
  afterAll(async () => {
    const cached = globalThis as unknown as { linkarBulkQueue?: Queue; linkarBulkRedis?: Redis };
    await cached.linkarBulkQueue?.close();
    cached.linkarBulkRedis?.disconnect();
    await queue.close();
    redis.disconnect();
    vi.unstubAllEnvs();
  });

  it("separates what failed in the last hour from what is kept", async () => {
    await fail(["a", "b", "c", "d"]);
    await failedAgo("a", 61 * MINUTE);
    await failedAgo("b", 30 * 24 * 60 * MINUTE);
    await queue.add("broadcast-send", {}, { jobId: "ok" });
    await runWith(async () => "sent", async () => await queue.getCompletedCount() === 1);
    await expect(getAdminQueueSnapshot("bulk")).resolves.toMatchObject({ configured: true, failed: 4, failedLastHour: 2, completedLastHour: 1, lastFailedCode: "PROVIDER_REJECTED" });
  });

  it("forgets old jobs, but not a request to delete somebody's data", async () => {
    const DAY = 24 * 60 * MINUTE;
    await fail(["old", "older", "recent"]);
    await queue.add("data-deletion", {}, { jobId: "deletion" });
    await runWith(async () => { throw new Error("PROVIDER_REJECTED"); }, async () => await queue.getFailedCount() === 4);
    await queue.addBulk(["sent-long-ago", "sent"].map((id) => ({ name: "broadcast-send", data: {}, opts: { jobId: id } })));
    await runWith(async () => "sent", async () => await queue.getCompletedCount() === 2);
    for (const id of ["old", "deletion"]) await failedAgo(id, 91 * DAY);
    await failedAgo("older", 200 * DAY);
    await failedAgo("recent", 89 * DAY);
    await redis.zadd(queue.toKey("completed"), "XX", Date.now() - 91 * DAY, "sent-long-ago");
    await redis.hset(queue.toKey("sent-long-ago"), "finishedOn", Date.now() - 91 * DAY);

    await expect(forgetOldJobs(90 * DAY)).resolves.toBe(3);
    expect((await queue.getJobs(["failed", "completed"])).map((job) => job.id).sort()).toEqual(["deletion", "recent", "sent"]);
    await expect(forgetOldJobs(90 * DAY)).resolves.toBe(0);
  });

  it("counts the wait from the planned start, not from when the job was made", async () => {
    // One send of a paced broadcast: made 45 minutes ago, due a second ago.
    const planned = await queue.add("broadcast-send", {}, { timestamp: Date.now() - 45 * MINUTE - 1_000, delay: 45 * MINUTE, priority: 10 });
    await planned.promote();
    const { waiting, oldestWaitingAgeMs } = await getAdminQueueSnapshot("bulk");
    expect(waiting).toBe(1);
    expect(oldestWaitingAgeMs).toBeGreaterThanOrEqual(1_000);
    expect(oldestWaitingAgeMs).toBeLessThan(10_000);
  });

  it("still reports a job that should have started long ago", async () => {
    await queue.add("broadcast-send", {}, { timestamp: Date.now() - 45 * MINUTE, priority: 10 });
    expect((await getAdminQueueSnapshot("bulk")).oldestWaitingAgeMs).toBeGreaterThanOrEqual(45 * MINUTE);
  });

  it("counts a send that was put off from the moment it was released", async () => {
    await queue.add("broadcast-send", {}, { jobId: "put-off", timestamp: Date.now() - 9 * 60 * MINUTE, priority: 10 });
    await runWith(async (job, token) => {
      await job.moveToDelayed(Date.now() + 60 * MINUTE, token);
      throw new DelayedError();
    }, async () => await queue.getDelayedCount() === 1);
    // It first ran nine hours ago, when quiet hours began, and is released now.
    await redis.hset(queue.toKey("put-off"), "processedOn", Date.now() - 9 * 60 * MINUTE);
    await (await queue.getJob("put-off"))!.promote();
    const { waiting, oldestWaitingAgeMs } = await getAdminQueueSnapshot("bulk");
    expect(waiting).toBe(1);
    expect(oldestWaitingAgeMs).toBeLessThan(10_000);
    // Without its release in the log, the wait is at least as long as the log goes back.
    await redis.xtrim(queue.toKey("events"), "MAXLEN", 0);
    expect((await getAdminQueueSnapshot("bulk")).oldestWaitingAgeMs).toBeGreaterThanOrEqual(9 * 60 * MINUTE);
  });

  it("discards only the failed jobs that were picked", async () => {
    await fail(["a", "b", "c"]);
    await expect(discardAdminQueueJobs("bulk", { jobIds: ["a", "c"] })).resolves.toEqual({ discarded: 2 });
    expect((await listAdminFailedJobs("bulk")).map((job) => job.id)).toEqual(["b"]);
    expect(await queue.getJob("a")).toBeUndefined();
  });

  it("refuses to discard a job that is no longer failed, and leaves every job alone", async () => {
    await fail(["a", "b"]);
    await (await queue.getJob("b"))!.retry("failed");
    await expect(discardAdminQueueJobs("bulk", { jobIds: ["a", "b"] })).rejects.toThrow("job_not_failed");
    await expect(discardAdminQueueJobs("bulk", { jobIds: ["a", "gone"] })).rejects.toThrow("job_not_found");
    await expect(discardAdminQueueJobs("bulk", { jobIds: [] })).rejects.toThrow("invalid_job_batch");
    expect(await queue.getFailedCount()).toBe(1);
    expect(await queue.getWaitingCount()).toBe(1);
  });

  it("discards everything that had failed by a time, and keeps failures nobody has seen", async () => {
    await fail(["old-1", "old-2", "retried", "new"]);
    for (const id of ["old-1", "old-2", "retried"]) await failedAgo(id, 10 * MINUTE);
    await (await queue.getJob("retried"))!.retry("failed");
    await expect(discardAdminQueueJobs("bulk", { failedBefore: Date.now() - 5 * MINUTE })).resolves.toEqual({ discarded: 2 });
    expect((await listAdminFailedJobs("bulk")).map((job) => job.id)).toEqual(["new"]);
    expect(await queue.getWaitingCount()).toBe(1);
  });
});
