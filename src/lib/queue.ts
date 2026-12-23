import { Queue, type Job, type JobType } from "bullmq";
import Redis from "ioredis";
import { createHash } from "node:crypto";
import { getServerEnv } from "./env";
import { logger } from "./logger";
import { bulkSendIntervalMs } from "./automation/send-rate-limiter";
import { LEAD_DELIVERY_RETRY } from "./automation/lead-retry";
import type { ManualReplyEcho } from "./automation/manual-reply";
import type { FlowFollowUp, NormalizedEvent } from "./automation/types";
import type { FacebookNormalizedEvent } from "./facebook/types";
import type { UnsentMessage } from "./repository";

export const WEBHOOK_QUEUE_NAME = "linkar-webhooks";
export const BULK_QUEUE_NAME = "linkar-bulk";

export const QUEUE_PRIORITY = {
  REALTIME: 1,
  INTERACTIVE: 5,
  BULK: 10,
  MAINTENANCE: 20,
} as const;

/**
 * linkarIngestedAt is when the job was enqueued; linkarReceivedAt (when set) is
 * when the webhook request reached Linkar. The worker's timing log measures
 * from the latter, so a reply's latency covers the whole pipeline.
 */
export type QueuedInstagramEvent = NormalizedEvent & { linkarIngestedAt: number; linkarReceivedAt?: number };
export type QueuedFacebookEvent = FacebookNormalizedEvent & { linkarIngestedAt: number; linkarReceivedAt?: number };
export type EnqueueTiming = { receivedAt?: number };

export type WebhookQueueCounts = {
  state: "ok" | "not_configured" | "error";
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
};

// Scanning the whole queue at once (getJobs without bounds) loads every retained
// job into memory; page through instead so data-deletion sweeps stay cheap even
// with thousands of completed/failed jobs retained.
const JOB_SCAN_PAGE_SIZE = 500;
export const ADMIN_QUEUE_NAMES = ["webhooks", "bulk"] as const;
export type AdminQueueName = typeof ADMIN_QUEUE_NAMES[number];

export type AdminQueueSnapshot = {
  name: AdminQueueName;
  configured: boolean;
  paused: boolean | null;
  waiting: number;
  active: number;
  delayed: number;
  completed: number;
  /** Failed jobs kept for review. The number that ran out of attempts in the last hour is failedLastHour. */
  failed: number;
  failedLastHour: number;
  /** Counted among the finished jobs still kept (at most 1,000), so read it as "any at all?", not as a total. */
  completedLastHour: number;
  /** How long the next job has been ready to run. Waiting for a planned time is not being late. */
  oldestWaitingAgeMs: number | null;
  lastFailedCode: string | null;
};

export function createWebhookJobId(event: Pick<NormalizedEvent, "accountId" | "id">): string {
  // BullMQ deduplicates enqueues by jobId, so the id MUST be stable per
  // unique (accountId, event.id). Both come from Meta and are part of the
  // webhook signature: event.id is the Instagram comment/message id which
  // is unique per Meta object, and accountId scopes the dedupe so the same
  // id under a different account does not collide. The hash keeps the id
  // length bounded for Redis key namespacing.
  return createHash("sha256").update(`${event.accountId}\0${event.id}`).digest("base64url");
}

export function createFacebookWebhookJobId(event: FacebookNormalizedEvent): string {
  // Same dedupe contract as the IG jobId: stable per (pageId, event.id). We
  // use pageId instead of accountId because Facebook webhooks are scoped to
  // Page objects, not user accounts.
  return createHash("sha256").update(`${event.pageId}\0${event.id}`).digest("base64url");
}

/**
 * Retry policy for realtime event jobs. A retryable failure here is mostly
 * Meta asking Linkar to slow down (or a send held by the account's cool-down),
 * so retries wait minutes, not seconds: about 30-60 s, 1-2, 2-4, 4-8, then
 * 8-16 min, jittered so a burst of failed jobs does not come back in step.
 * Together they span at least 15.5 minutes, longer than the 15-minute
 * throttle pause (THROTTLE_PAUSE_MS in automation/account-pause.ts), so a
 * campaign DM held by that pause still goes out after it instead of running
 * out of attempts. Throttled classic replies, broadcasts and follow-ups wait
 * 1, 5 and 15 minutes through a send deferral instead, which keeps these
 * attempts for real failures.
 */
export const REALTIME_EVENT_RETRY = {
  attempts: 6,
  backoff: { type: "exponential" as const, delay: 60_000, jitter: 0.5 },
} as const;

export function createInstagramEventJobOptions(event: NormalizedEvent, ingestedAt = Date.now(), receivedAt?: number) {
  return {
    data: {
      ...event,
      linkarIngestedAt: ingestedAt,
      ...(receivedAt !== undefined ? { linkarReceivedAt: receivedAt } : {}),
    } satisfies QueuedInstagramEvent,
    options: {
      jobId: createWebhookJobId(event),
      priority: QUEUE_PRIORITY.REALTIME,
      attempts: REALTIME_EVENT_RETRY.attempts,
      backoff: { ...REALTIME_EVENT_RETRY.backoff },
      removeOnComplete: 1_000,
      removeOnFail: 5_000,
    },
  };
}

export function createFacebookEventJobOptions(event: FacebookNormalizedEvent, ingestedAt = Date.now(), receivedAt?: number) {
  return {
    data: {
      ...event,
      linkarIngestedAt: ingestedAt,
      ...(receivedAt !== undefined ? { linkarReceivedAt: receivedAt } : {}),
    } satisfies QueuedFacebookEvent,
    options: {
      jobId: createFacebookWebhookJobId(event),
      priority: QUEUE_PRIORITY.REALTIME,
      attempts: REALTIME_EVENT_RETRY.attempts,
      backoff: { ...REALTIME_EVENT_RETRY.backoff },
      removeOnComplete: 1_000,
      removeOnFail: 5_000,
    },
  };
}

export type LeadDeliveryJob = {
  deliveryKey: string;
  workspaceId: string;
  kind: "LEAD_EMAIL" | "LEAD_WEBHOOK";
};

export function createLeadDeliveryJobId(deliveryKey: string): string {
  return createHash("sha256").update(deliveryKey).digest("base64url");
}

/**
 * Producer connections (web requests enqueueing work, the worker scheduling
 * follow-ups) must fail fast while Redis is unreachable rather than queue the
 * command forever and hang the request, and after 1.5 s when Valkey accepts
 * the connection but never answers (a stall). Only BullMQ Worker connections
 * need `maxRetriesPerRequest: null` - those are created in src/worker.ts.
 */
export const PRODUCER_REDIS_OPTIONS = {
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  connectTimeout: 3_000,
  commandTimeout: 1_500,
} as const;

/** How long a producer waits for a Queue's first connection before giving up. */
export const QUEUE_READY_TIMEOUT_MS = 3_000;

const globalForQueue = globalThis as unknown as {
  linkarWebhookQueue?: Queue;
  linkarWebhookRedis?: Redis;
  linkarBulkQueue?: Queue;
  linkarBulkRedis?: Redis;
};

/** Queue connection errors repeat on every reconnect, so they are logged once a minute. */
const QUEUE_ERROR_LOG_INTERVAL_MS = 60_000;
let lastQueueErrorLogAt = Number.NEGATIVE_INFINITY;

function warnQueueError(error: unknown): void {
  const now = Date.now();
  if (now - lastQueueErrorLogAt < QUEUE_ERROR_LOG_INTERVAL_MS) return;
  lastQueueErrorLogAt = now;
  logger.warn("Queue connection error", { error: error instanceof Error ? error.message : String(error) });
}

function cachedQueue(name: AdminQueueName): Queue | undefined {
  return name === "webhooks" ? globalForQueue.linkarWebhookQueue : globalForQueue.linkarBulkQueue;
}

function getQueue(name: AdminQueueName): Queue | null {
  const redisUrl = getServerEnv().redisUrl;
  if (!redisUrl) return null;
  const cached = cachedQueue(name);
  if (cached) return cached;

  const redis = new Redis(redisUrl, PRODUCER_REDIS_OPTIONS);
  const queue = new Queue(name === "webhooks" ? WEBHOOK_QUEUE_NAME : BULK_QUEUE_NAME, { connection: redis });
  if (name === "webhooks") {
    globalForQueue.linkarWebhookRedis = redis;
    globalForQueue.linkarWebhookQueue = queue;
  } else {
    globalForQueue.linkarBulkRedis = redis;
    globalForQueue.linkarBulkQueue = queue;
  }
  // Optional calls only because some in-repo Queue test doubles implement
  // neither on() nor waitUntilReady(); BullMQ's Queue has both.
  queue.on?.("error", warnQueueError);
  // BullMQ runs its start-up check (an INFO) once per connection and keeps the
  // result. If that check fails (commandTimeout during a Valkey stall), the
  // Queue never works again, so drop it and let the next call build a new one.
  queue.waitUntilReady?.().catch(() => {
    if (cachedQueue(name) !== queue) return;
    if (name === "webhooks") {
      globalForQueue.linkarWebhookQueue = undefined;
      globalForQueue.linkarWebhookRedis = undefined;
    } else {
      globalForQueue.linkarBulkQueue = undefined;
      globalForQueue.linkarBulkRedis = undefined;
    }
    redis.disconnect();
  });
  return queue;
}

/**
 * How far one Queue's first connection has got. While Valkey is away BullMQ's
 * waitUntilReady() never settles, and everything that waits on it - in the web
 * app the whole request - stays in memory until it does. So it is asked once
 * per Queue, never once per event, and callers share one wait with a deadline.
 */
type FirstConnection = { ready: boolean; wait: Promise<void> };
const firstConnections = new WeakMap<Queue, FirstConnection>();

function firstConnectionOf(queue: Queue): FirstConnection {
  const known = firstConnections.get(queue);
  if (known) return known;
  const connection: FirstConnection = { ready: false, wait: Promise.resolve() };
  connection.wait = new Promise<void>((resolve, reject) => {
    const unavailable = () => reject(new Error("queue_unavailable"));
    const timer = setTimeout(unavailable, QUEUE_READY_TIMEOUT_MS);
    Promise.resolve(queue.waitUntilReady?.()).then(() => {
      connection.ready = true;
      resolve();
    }, unavailable).finally(() => clearTimeout(timer));
  });
  connection.wait.catch(() => undefined);
  firstConnections.set(queue, connection);
  return connection;
}

/**
 * The producer Queue once its connection is ready, or null when REDIS_URL is
 * not set. Throws Error("queue_unavailable") when it is not ready within
 * QUEUE_READY_TIMEOUT_MS of its first use, and from then on at once, until
 * Valkey is back. A connection lost later fails each command by itself
 * (PRODUCER_REDIS_OPTIONS).
 */
async function readyQueue(name: AdminQueueName): Promise<Queue | null> {
  const queue = getQueue(name);
  if (!queue) return null;
  const connection = firstConnectionOf(queue);
  if (!connection.ready) await connection.wait;
  return queue;
}

async function readyAdminQueue(name: string): Promise<Queue | null> {
  if (!ADMIN_QUEUE_NAMES.includes(name as AdminQueueName)) throw new Error("unknown_queue");
  return readyQueue(name as AdminQueueName);
}

async function readyQueues(): Promise<Queue[]> {
  const queues = await Promise.all([readyQueue("webhooks"), readyQueue("bulk")]);
  return queues.filter((queue): queue is Queue => queue !== null);
}

function safeFailureCode(reason?: string): string | null {
  if (!reason) return null;
  // Never turn a provider exception (which may contain credentials) into a code.
  const candidate = reason.trim();
  return /^[A-Z][A-Z0-9_]{1,63}$/.test(candidate) ? candidate : "ERROR_RECORDED";
}

function queueRedis(name: AdminQueueName): Redis | undefined {
  return name === "webhooks" ? globalForQueue.linkarWebhookRedis : globalForQueue.linkarBulkRedis;
}

/** How far back in BullMQ's event log to look for the moment a job was released. */
const EVENT_SCAN_COUNT = 2_000;

/**
 * When a waiting job became ready to run. Before its first run that is its
 * creation plus the delay it was given. A job that ran before (a retry, or a
 * send put off by quiet hours or the account's send window) waited for a new
 * time that BullMQ does not keep on the job, so its last release is read from
 * the queue's event log.
 */
async function readySince(queue: Queue, redis: Redis, job: Job): Promise<number> {
  if (!job.processedOn) return job.timestamp + (job.opts?.delay ?? 0);
  const entries = await redis.xrevrange(queue.toKey("events"), "+", "-", "COUNT", EVENT_SCAN_COUNT);
  const timeOf = (id: string) => Number(id.split("-")[0]);
  for (const [id, fields] of entries) {
    const event = Object.fromEntries(fields.flatMap((field, index) => index % 2 === 0 ? [[field, fields[index + 1]]] : []));
    if (event.event === "waiting" && event.jobId === job.id) return timeOf(id);
  }
  // Released before the oldest entry read, so it has waited at least that long.
  const last = entries.at(-1);
  return last ? Math.max(job.processedOn, timeOf(last[0])) : job.processedOn;
}

export async function getAdminQueueSnapshot(name: AdminQueueName): Promise<AdminQueueSnapshot> {
  const queue = await readyAdminQueue(name);
  const redis = queueRedis(name);
  if (!queue || !redis) return { name, configured: false, paused: null, waiting: 0, active: 0, delayed: 0, completed: 0, failed: 0, failedLastHour: 0, completedLastHour: 0, oldestWaitingAgeMs: null, lastFailedCode: null };
  // BullMQ scores finished jobs by the time they finished.
  const hourAgo = Date.now() - 60 * 60_000;
  const [counts, paused, oldest, failed, failedLastHour, completedLastHour] = await Promise.all([
    queue.getJobCounts("waiting", "prioritized", "active", "delayed", "completed", "failed"),
    queue.isPaused(),
    queue.getJobs(["waiting", "prioritized"], 0, 0, true),
    queue.getJobs(["failed"], 0, 0),
    redis.zcount(queue.toKey("failed"), hourAgo, "+inf"),
    redis.zcount(queue.toKey("completed"), hourAgo, "+inf"),
  ]);
  const ready = await Promise.all(oldest.filter(Boolean).map((job) => readySince(queue, redis, job)));
  return { name, configured: true, paused, waiting: (counts.waiting ?? 0) + (counts.prioritized ?? 0), active: counts.active ?? 0, delayed: counts.delayed ?? 0, completed: counts.completed ?? 0, failed: counts.failed ?? 0, failedLastHour, completedLastHour, oldestWaitingAgeMs: ready.length ? Math.max(0, Date.now() - Math.min(...ready)) : null, lastFailedCode: safeFailureCode(failed[0]?.failedReason) };
}

export async function setAdminQueuePaused(name: string, paused: boolean): Promise<{ name: AdminQueueName; paused: boolean }> {
  const queue = await readyAdminQueue(name); if (!queue) throw new Error("queue_unavailable");
  if (paused) await queue.pause(); else await queue.resume();
  return { name: name as AdminQueueName, paused };
}

export async function retryAdminQueueJobs(name: string, jobIds: string[]): Promise<{ retried: string[] }> {
  if (jobIds.length < 1 || jobIds.length > 100) throw new Error("invalid_job_batch");
  const queue = await readyAdminQueue(name); if (!queue) throw new Error("queue_unavailable"); const jobs = await Promise.all(jobIds.map((id) => queue.getJob(id)));
  if (jobs.some((job) => !job)) throw new Error("job_not_found");
  for (const job of jobs) { if (await job!.getState() !== "failed") throw new Error("job_not_failed"); }
  await Promise.all(jobs.map((job) => job!.retry("failed")));
  return { retried: jobIds };
}

const DISCARD_BATCH = 1_000;

/**
 * Removes failed jobs for good: the ones picked, or every job that had already
 * failed by `failedBefore`, so a failure nobody has looked at yet is kept.
 */
export async function discardAdminQueueJobs(name: string, target: { jobIds: string[] } | { failedBefore: number }): Promise<{ discarded: number }> {
  if ("jobIds" in target && (target.jobIds.length < 1 || target.jobIds.length > 100)) throw new Error("invalid_job_batch");
  const queue = await readyAdminQueue(name); if (!queue) throw new Error("queue_unavailable");
  if ("failedBefore" in target) {
    // clean() only touches jobs still in the failed set, so one that was
    // retried in the meantime stays.
    let discarded = 0;
    for (;;) {
      const removed = await queue.clean(Math.max(0, Date.now() - target.failedBefore), DISCARD_BATCH, "failed");
      discarded += removed.length;
      if (removed.length < DISCARD_BATCH) return { discarded };
    }
  }
  const jobs = await Promise.all(target.jobIds.map((id) => queue.getJob(id)));
  if (jobs.some((job) => !job)) throw new Error("job_not_found");
  for (const job of jobs) { if (await job!.getState() !== "failed") throw new Error("job_not_failed"); }
  await Promise.all(jobs.map((job) => job!.remove()));
  return { discarded: jobs.length };
}

/** Lists the most recent failed jobs with safe codes only; payloads and raw reasons never leave Redis. */
export async function listAdminFailedJobs(name: string, limit = 50): Promise<Array<{ id: string; name: string; failedAt: string | null; attemptsMade: number; code: string | null }>> {
  const queue = await readyAdminQueue(name); if (!queue) throw new Error("queue_unavailable");
  const jobs = await queue.getJobs(["failed"], 0, Math.max(1, Math.min(limit, 100)) - 1);
  return jobs.flatMap((job) => job?.id ? [{ id: job.id, name: job.name, failedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null, attemptsMade: job.attemptsMade, code: safeFailureCode(job.failedReason) }] : []);
}

export async function enqueueAdminMaintenance(action: "delivery_reconciliation" | "usage_reconciliation"): Promise<boolean> {
  const queue = await readyQueue("webhooks"); if (!queue) return false;
  const existing = await queue.getJob(`admin-maintenance_${action}`);
  if (existing) {
    if (await existing.getState() === "failed") await existing.retry("failed");
    return true;
  }
  await queue.add("admin-maintenance", { action }, { jobId: `admin-maintenance_${action}`, priority: QUEUE_PRIORITY.MAINTENANCE, removeOnComplete: true, removeOnFail: 100, attempts: 2, backoff: { type: "fixed", delay: 5_000 } });
  return true;
}

export async function enqueueAdminDeletion(jobId: string): Promise<boolean> {
  const queue = await readyQueue("webhooks");
  if (!queue) return false;
  const existing = await queue.getJob(`admin-deletion_${createHash("sha256").update(jobId).digest("base64url")}`);
  if (existing) {
    if (await existing.getState() === "failed") await existing.retry("failed");
    return true;
  }
  await queue.add("admin-deletion", { jobId }, {
    jobId: `admin-deletion_${createHash("sha256").update(jobId).digest("base64url")}`,
    priority: QUEUE_PRIORITY.MAINTENANCE,
    attempts: getServerEnv().deletionJobAttempts,
    backoff: { type: "exponential", delay: getServerEnv().deletionJobBackoffMs },
    removeOnComplete: 1_000,
    removeOnFail: 5_000,
  });
  return true;
}

/**
 * Wakes the worker for a data deletion request from Meta. `request` carries it
 * whole when it could not be written to the database first.
 */
export type DataDeletionJob = {
  confirmationCode: string;
  request?: { provider: "INSTAGRAM" | "FACEBOOK"; metaUserId: string; signedRequestHash: string };
};

export async function enqueueDataDeletion(job: DataDeletionJob): Promise<boolean> {
  const queue = await readyQueue("webhooks");
  if (!queue) return false;
  await queue.add("data-deletion", job, {
    jobId: `data-deletion_${job.confirmationCode}`,
    priority: QUEUE_PRIORITY.MAINTENANCE,
    // About 17 hours of tries, for a request that exists nowhere else yet.
    attempts: 12,
    backoff: { type: "exponential", delay: 30_000 },
    removeOnComplete: true,
    removeOnFail: false,
  });
  return true;
}

const OLD_JOBS_PER_SWEEP = 1_000;

/**
 * Jobs that are done with stay in the queue, by number and not by age, and an
 * event's job holds the text of the message. So whatever is older than `ageMs`
 * is taken out here, or a quiet server would keep it for longer than the
 * database does. A request to delete somebody's data stays until it is done.
 */
export async function forgetOldJobs(ageMs: number): Promise<number> {
  const before = Date.now() - ageMs;
  let forgotten = 0;
  for (const queue of await readyQueues()) {
    forgotten += (await queue.clean(ageMs, OLD_JOBS_PER_SWEEP, "completed")).length;
    // Oldest first.
    const failed = await queue.getJobs(["failed"], 0, OLD_JOBS_PER_SWEEP - 1, true);
    const old = failed.filter((job) => job?.finishedOn && job.finishedOn < before && !["data-deletion", "admin-deletion"].includes(job.name));
    await removeJobsAllowingMissing(old);
    forgotten += old.length;
  }
  return forgotten;
}

export async function deleteQueuedWorkspaceEvents(workspaceId: string): Promise<void> {
  return deleteQueuedWorkspaceEventsBatch([workspaceId]);
}

// instagram-event/facebook-event payloads never carry workspaceId - only
// accountId (IG user id) and pageId - so workspace purges must match those
// provider identifiers against the same target set.
function jobMatchesWorkspaceTargets(job: Job, targets: Set<string>): boolean {
  const data = job?.data;
  if (!data) return false;
  return Boolean(
    targets.has(data.workspaceId)
    || targets.has(data.accountId)
    || targets.has(data.connectionId)
    || targets.has(data.pageId)
    || targets.has(data.igAccountId)
    || targets.has(data.instagramAccountId),
  );
}

async function removeJobsAllowingMissing(jobs: Job[]): Promise<void> {
  const results = await Promise.allSettled(jobs.map((job) => job.remove()));
  const failures = results.flatMap((result) => {
    if (result.status !== "rejected") return [];
    const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
    if (message.includes("Missing key for job") || message.includes("no longer present")) return [];
    // A worker picked it up between the read and the removal: the check for
    // running jobs that follows every clean-up decides about it.
    if (message.includes("locked by another worker")) return [];
    return [result.reason];
  });
  if (failures.length > 0) throw failures[0];
}

// In the order a job passes through them, so one that moves on while they are
// being read turns up in a later one.
const REMOVABLE_JOB_STATES: JobType[] = ["waiting-children", "delayed", "waiting", "prioritized", "failed", "completed"];
/** Ends the clean-up when new jobs keep arriving as fast as they are removed. */
const MAX_REMOVAL_PASSES = 20;

/**
 * Removes every matching job that is not running, a page at a time, and is
 * done when a whole pass finds none.
 *
 * Each state is read by itself: asked for several at once, BullMQ applies the
 * range to every one of them, so a position in the combined page says nothing
 * about where to go on.
 */
async function removeMatchingJobs(queue: Queue, matches: (job: Job) => boolean): Promise<void> {
  for (let pass = 1; pass <= MAX_REMOVAL_PASSES; pass += 1) {
    let removed = 0;
    for (const state of REMOVABLE_JOB_STATES) {
      let start = 0;
      for (;;) {
        const page = await queue.getJobs([state], start, start + JOB_SCAN_PAGE_SIZE - 1);
        if (page.length === 0) break;
        const found = page.filter((job) => job && matches(job));
        await removeJobsAllowingMissing(found);
        removed += found.length;
        // What was removed no longer counts towards the next position.
        start += Math.max(0, Math.min(page.length, JOB_SCAN_PAGE_SIZE) - found.length);
      }
    }
    if (removed === 0) return;
  }
  logger.warn("Queue clean-up stopped while matching jobs were still arriving", { queue: queue.name });
}

async function hasActiveJob(queue: Queue, matches: (job: Job) => boolean): Promise<boolean> {
  for (let start = 0; ; start += JOB_SCAN_PAGE_SIZE) {
    const page = await queue.getJobs(["active"], start, start + JOB_SCAN_PAGE_SIZE - 1);
    if (page.some((job) => job && matches(job))) return true;
    if (page.length === 0) return false;
  }
}

// `identifiers` must include each workspace id AND the provider ids owned by
// those workspaces (igUserIds, pageIds) - webhook job payloads carry those
// instead of workspaceId.
export async function deleteQueuedWorkspaceEventsBatch(identifiers: readonly string[]): Promise<void> {
  const targets = new Set(identifiers);
  if (targets.size === 0) return;
  const matches = (job: Job) => jobMatchesWorkspaceTargets(job, targets);
  for (const queue of await readyQueues()) {
    await removeMatchingJobs(queue, matches);
    if (await hasActiveJob(queue, matches)) throw new Error("workspace_jobs_active");
  }
}

export async function enqueueWebhookEvents(
  events: NormalizedEvent[],
  retryId?: string,
  timing: EnqueueTiming = {},
): Promise<number> {
  if (events.length === 0) return 0;
  const queue = await readyQueue("webhooks");
  if (!queue) return 0;

  await Promise.all(
    events.map((event) => {
      const job = createInstagramEventJobOptions(event, Date.now(), timing.receivedAt);
      if (retryId) job.options.jobId = createHash("sha256").update(`${job.options.jobId}\0admin\0${retryId}`).digest("base64url");
      return queue.add("instagram-event", job.data, job.options);
    }),
  );
  return events.length;
}

/**
 * Echoes are judged a few seconds after they arrive: Meta often echoes an
 * automated send before its message id is recorded, and the delay lets that
 * record land so the send isn't mistaken for a teammate's reply.
 */
export const MANUAL_REPLY_ECHO_DELAY_MS = 8_000;

const manualReplyEchoJobId = (accountId: string, messageId: string) =>
  `echo_${createHash("sha256").update(`${accountId}\0${messageId}`).digest("base64url")}`;

export function createManualReplyEchoJobOptions(echo: ManualReplyEcho) {
  return {
    data: echo,
    options: {
      jobId: manualReplyEchoJobId(echo.accountId, echo.messageId),
      priority: QUEUE_PRIORITY.INTERACTIVE,
      delay: MANUAL_REPLY_ECHO_DELAY_MS,
      attempts: 4,
      backoff: { type: "fixed" as const, delay: 15_000 },
      removeOnComplete: 1_000,
      removeOnFail: 1_000,
    },
  };
}

export async function enqueueManualReplyEchoes(echoes: ManualReplyEcho[]): Promise<number> {
  if (echoes.length === 0) return 0;
  const queue = await readyQueue("webhooks");
  if (!queue) return 0;
  await Promise.all(echoes.map((echo) => {
    const job = createManualReplyEchoJobOptions(echo);
    return queue.add("instagram-echo", job.data, job.options);
  }));
  return echoes.length;
}

export async function enqueueUnsentMessages(messages: UnsentMessage[]): Promise<number> {
  if (messages.length === 0) return 0;
  const queue = await readyQueue("webhooks");
  if (!queue) return 0;
  await Promise.all(messages.map((message) => queue.add("instagram-unsent", message, {
    jobId: `unsent_${createWebhookJobId({ accountId: message.accountId, id: message.messageId })}`,
    // No priority: BullMQ takes these before any job that has one, so a message
    // still waiting in line is gone before its turn comes.
    attempts: REALTIME_EVENT_RETRY.attempts,
    backoff: { ...REALTIME_EVENT_RETRY.backoff },
    removeOnComplete: 1_000,
    removeOnFail: 5_000,
  })));
  return messages.length;
}

/**
 * Takes a message out of the queue: finished jobs keep their text for a while,
 * and a waiting one would still be answered. Throws while a worker is on it.
 */
export async function removeQueuedMessage({ accountId, messageId, byAccount }: UnsentMessage): Promise<void> {
  const queue = await readyQueue("webhooks");
  const removed = await queue?.remove(byAccount ? manualReplyEchoJobId(accountId, messageId) : createWebhookJobId({ accountId, id: messageId }));
  if (removed === 0) throw new Error("message_in_progress");
}

/**
 * Enqueue a Facebook Page feed event. Uses the same queue (and therefore the
 * same worker) as Instagram events; the worker dispatches on the job name
 * ("facebook-event" vs "instagram-event"). Sharing the queue avoids spinning
 * up a second Redis connection and lets the same concurrency setting cover
 * both channels.
 */
export async function enqueueFacebookEvents(
  events: FacebookNormalizedEvent[],
  retryId?: string,
  timing: EnqueueTiming = {},
): Promise<number> {
  if (events.length === 0) return 0;
  const queue = await readyQueue("webhooks");
  if (!queue) return 0;
  await Promise.all(
    events.map((event) => {
      const job = createFacebookEventJobOptions(event, Date.now(), timing.receivedAt);
      if (retryId) job.options.jobId = createHash("sha256").update(`${job.options.jobId}\0admin\0${retryId}`).digest("base64url");
      return queue.add("facebook-event", job.data, job.options);
    }),
  );
  return events.length;
}

export async function enqueueLeadDelivery(job: LeadDeliveryJob, retryId?: string): Promise<boolean> {
  const queue = await readyQueue("bulk");
  if (!queue) return false;
  await queue.add("lead-delivery", job, {
    jobId: createLeadDeliveryJobId(retryId ? `${job.deliveryKey}\0admin\0${retryId}` : job.deliveryKey),
    priority: QUEUE_PRIORITY.BULK,
    attempts: LEAD_DELIVERY_RETRY.attempts,
    backoff: { ...LEAD_DELIVERY_RETRY.backoff },
    removeOnComplete: 1_000,
    removeOnFail: 5_000,
  });
  return true;
}

// Flow follow-ups: a delayed nudge ("Still interested?") scheduled after a DM
// flow's own messages. The rendered copy travels in the job; when it is due,
// currentReminder (automation/reminder.ts) compares the automation's reminders
// then and now, so one the owner removed or corrected never goes out as it was.
export type FlowFollowUpJob = {
  deliveryKey: string;
  workspaceId: string;
  automationId: string;
  instagramAccountId: string;
  recipientId: string;
  delayMinutes: number;
  message:
    | { type: "text"; text: string }
    | { type: "button"; text: string; buttonLabel: string; url: string };
  /** The automation's reminders when this was queued, and what their {placeholders} stood for. */
  reminders?: FlowFollowUp[];
  variables?: Record<string, string | undefined>;
  /** When the answer began to go out: whoever wrote after that has replied, also before this was queued. */
  answeredAt?: number;
};

export function createFlowFollowUpJobId(deliveryKey: string): string {
  return createHash("sha256").update(`followup\0${deliveryKey}`).digest("base64url");
}

export async function enqueueFlowFollowUps(jobs: FlowFollowUpJob[]): Promise<number> {
  if (jobs.length === 0) return 0;
  const queue = await readyQueue("webhooks");
  if (!queue) return 0;
  await Promise.all(
    jobs.map((job) =>
      queue.add("flow-followup", job, {
        jobId: createFlowFollowUpJobId(job.deliveryKey),
        priority: QUEUE_PRIORITY.INTERACTIVE,
        delay: Math.max(0, Math.min(job.delayMinutes, 10_080)) * 60_000,
        attempts: 3,
        backoff: { type: "exponential", delay: 60_000 },
        removeOnComplete: 1_000,
        removeOnFail: 5_000,
      }),
    ),
  );
  return jobs.length;
}
// Broadcasts: one DM per contact, fanned out as staggered jobs (paced per account) so a
// blast never hammers Meta's per-account messaging limits.
export type BroadcastSendJob = {
  deliveryKey: string;
  broadcastId: string;
  workspaceId: string;
  igAccountId: string;
  igScopedUserId: string;
};

export type BroadcastRecipientKey = Pick<BroadcastSendJob, "igAccountId" | "igScopedUserId">;
export type BroadcastEnqueueResult = {
  accepted: BroadcastRecipientKey[];
  rejected: BroadcastRecipientKey[];
};

/** Whether background delivery is available at all - broadcasts depend on it. */
export function isQueueConfigured(): boolean {
  return Boolean(getServerEnv().redisUrl);
}

export async function getWebhookQueueCounts(): Promise<WebhookQueueCounts> {
  if (!isQueueConfigured()) return { state: "not_configured", waiting: 0, active: 0, delayed: 0, failed: 0 };
  try {
    const queues = await readyQueues();
    const results = await Promise.all(queues.map((queue) => queue.getJobCounts("waiting", "prioritized", "active", "delayed", "failed")));
    return {
      state: "ok",
      waiting: results.reduce((sum, counts) => sum + (counts.waiting ?? 0) + (counts.prioritized ?? 0), 0),
      active: results.reduce((sum, counts) => sum + (counts.active ?? 0), 0),
      delayed: results.reduce((sum, counts) => sum + (counts.delayed ?? 0), 0),
      failed: results.reduce((sum, counts) => sum + (counts.failed ?? 0), 0),
    };
  } catch {
    return { state: "error", waiting: 0, active: 0, delayed: 0, failed: 0 };
  }
}

export async function enqueueBroadcastSends(
  jobs: BroadcastSendJob[],
  /** One wait before the paced sends, or each person's own wait (see broadcast-plan.ts). */
  delayMs: number | readonly number[] = 0,
  retryId?: string,
): Promise<BroadcastEnqueueResult> {
  const recipientKey = (job: BroadcastSendJob): BroadcastRecipientKey => ({
    igAccountId: job.igAccountId,
    igScopedUserId: job.igScopedUserId,
  });
  if (jobs.length === 0) return { accepted: [], rejected: [] };
  // A queue that is not ready rejects every recipient, like a failed add.
  const queue = await readyQueue("bulk").catch(() => null);
  if (!queue) return { accepted: [], rejected: jobs.map(recipientKey) };
  // Paced per Instagram account (each has its own send bucket) at the rate
  // the bulk share of that bucket allows, so a blast drains steadily instead
  // of bursting into the limiter and piling up deferred jobs.
  const intervalMs = bulkSendIntervalMs();
  const positionByAccount = new Map<string, number>();
  const positions = jobs.map((job) => {
    const position = positionByAccount.get(job.igAccountId) ?? 0;
    positionByAccount.set(job.igAccountId, position + 1);
    return position;
  });
  const results = await Promise.allSettled(
    jobs.map((job, index) =>
      queue.add(
        "broadcast-send",
        job,
        {
          jobId: `broadcast_${createHash("sha256").update(JSON.stringify(retryId ? [job.broadcastId, job.igAccountId, job.igScopedUserId, "admin", retryId] : [job.broadcastId, job.igAccountId, job.igScopedUserId])).digest("base64url")}`,
          priority: QUEUE_PRIORITY.BULK,
          delay: typeof delayMs === "number" ? delayMs + positions[index] * intervalMs : delayMs[index],
          attempts: 2,
          backoff: { type: "fixed", delay: 5_000 },
          removeOnComplete: 500,
          removeOnFail: 1_000,
        },
      ),
    ),
  );
  const accepted: BroadcastRecipientKey[] = [];
  const rejected: BroadcastRecipientKey[] = [];
  results.forEach((result, index) => {
    const key = recipientKey(jobs[index]);
    (result.status === "fulfilled" ? accepted : rejected).push(key);
  });
  return { accepted, rejected };
}
