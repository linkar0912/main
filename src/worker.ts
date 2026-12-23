import { Worker, type Job } from "bullmq";
import Redis from "ioredis";
import { getServerEnv } from "./lib/env";
import { logger } from "./lib/logger";
import { MetaClient } from "./lib/meta/client";
import { FacebookClient } from "./lib/facebook/client";
import { getRepository } from "./lib/repository-provider";
import { BULK_QUEUE_NAME, forgetOldJobs, removeQueuedMessage, WEBHOOK_QUEUE_NAME } from "./lib/queue";
import { processNormalizedEvent } from "./lib/automation/runner";
import { processManualReplyEcho, type ManualReplyEcho } from "./lib/automation/manual-reply";
import { processNormalizedFacebookEvent } from "./lib/facebook/runner";
import type { QueuedFacebookEvent, QueuedInstagramEvent } from "./lib/queue";
import { refreshInstagramToken } from "./lib/meta/oauth";
import { refreshExpiringInstagramTokens } from "./lib/meta/token-refresh";
import { PARTICIPANT_RETENTION_MS, sweepStaleParticipants } from "./lib/automation/participant-retention";
import { processDueSequences, SEQUENCE_BATCH_SIZE } from "./lib/automation/sequence-runner";
import { processBroadcastSend, type BroadcastRunnerOptions } from "./lib/automation/broadcast-runner";
import { startDueBroadcasts } from "./lib/automation/broadcast-start";
import type { BroadcastSendJob, LeadDeliveryJob } from "./lib/queue";
import { reconcileExpiredDeliveryClaims } from "./lib/automation/delivery-reconciliation";
import { reconcileStaleExecutions } from "./lib/automation/execution-reconciliation";
import { queueInterruptedEvent } from "./lib/automation/interrupted-event";
import { clearUnmatchedRuns } from "./lib/automation/run-history-cleanup";
import { processLeadDelivery } from "./lib/automation/lead-delivery";
import { processFlowFollowUp, type FlowFollowUpRunnerOptions } from "./lib/automation/followup-runner";
import { processDataDeletionJob, sweepDataDeletions } from "./lib/meta/deletion-requests";
import { fillAppScopedIds } from "./lib/meta/app-scoped-ids";
import { forgetUnsentMessage } from "./lib/meta/unsent-messages";
import type { UnsentMessage } from "./lib/repository";
import type { DataDeletionJob } from "./lib/queue";
import type { FlowFollowUpJob } from "./lib/queue";
import {
  consumersProcessing,
  createWorkerHealthServer,
  createWorkerShutdown,
  readLivenessExitAfterMs,
  startLivenessWatchdog,
  trackConsumerActivity,
  workerHealthPort,
} from "./lib/worker-health";
import { reconcileUsageReservations } from "./lib/admin/system/usage-reconciliation";
import { sweepLapsedBillingEntitlements } from "./lib/billing/expiry-sweep";
import { answerFromFreedRoom } from "./lib/billing/freed-accounts";
import { reconcileProductionBilling } from "./lib/billing/reconcile";
import { processAdminDeletion } from "./lib/admin/deletion/processor";
import { sweepClosedWorkspaces } from "./lib/admin/deletion/closed-workspaces";
import { createDeliveryTiming, instrumentRepository } from "./lib/automation/delivery-timing";
import { runEventJob, type ReplayedEvent } from "./lib/automation/event-job";
import { createSystemMonitor } from "./lib/admin/system/monitor";
import { reportDatabaseLatency } from "./lib/database-latency";
import { runWithSendDeferral } from "./lib/automation/job-deferral";
import { createBackgroundTasks } from "./lib/automation/background-tasks";

const DELIVERY_RECONCILIATION_INTERVAL_MS = 5 * 60 * 1_000;
const SYSTEM_MONITOR_INTERVAL_MS = 5 * 60 * 1_000;
const BILLING_CHECK_INTERVAL_MS = 5 * 60 * 1_000;
const INBOX_RECONCILE_INTERVAL_MS = 2 * 60 * 1_000;
const INBOX_RECONCILE_WINDOW_MS = 10 * 60 * 1_000;
const DATA_DELETION_SWEEP_INTERVAL_MS = 5 * 60 * 1_000;
const RUN_HISTORY_CLEANUP_INTERVAL_MS = 15 * 60 * 1_000;
const SEQUENCE_SWEEP_INTERVAL_MS = 60 * 1_000;
const BROADCAST_START_INTERVAL_MS = 30 * 1_000;
/** Caps one tick at 20 batches (500 steps) so a huge backlog can't pin the worker. */
const SEQUENCE_MAX_ROUNDS_PER_TICK = 20;
/** How long shutdown waits for a running sweep before closing connections anyway. */
const SHUTDOWN_DRAIN_TIMEOUT_MS = 25_000;

/**
 * Runs one realtime event and logs a single line with where its time went:
 * webhook -> enqueue -> queue wait -> database rounds -> Meta, plus
 * firstReplyMs (webhook arrival to Meta accepting the first message). Only
 * durations, counts and the event type - never ids, text or tokens.
 * scripts/reply-latency.mjs turns these lines into p50/p90.
 */
async function processTimedRealtimeJob<T>(
  job: { id?: string; eventType: string; ingestedAt: number; receivedAt?: number },
  channel: "instagram" | "facebook",
  operation: (
    timing: ReturnType<typeof createDeliveryTiming>,
    repository: ReturnType<typeof getRepository>,
  ) => Promise<T>,
): Promise<T> {
  const timing = createDeliveryTiming(job.ingestedAt, undefined, job.receivedAt);
  timing.workerStarted();
  let outcome: "completed" | "failed" = "completed";
  let errorCode: string | undefined;
  try {
    return await operation(timing, instrumentRepository(getRepository(), timing));
  } catch (error) {
    outcome = "failed";
    errorCode = error instanceof Error ? error.name : "UnknownError";
    throw error;
  } finally {
    logger.info("Realtime automation timing", {
      jobId: job.id ?? "unknown",
      channel,
      eventType: job.eventType,
      outcome,
      ...(errorCode ? { errorCode } : {}),
      ...timing.realtimeSnapshot(),
    });
  }
}

const env = getServerEnv();

if (!env.redisUrl) {
  logger.error("Linkar worker requires REDIS_URL");
  process.exitCode = 1;
} else {
  const redis = new Redis(env.redisUrl, { maxRetriesPerRequest: null });
  const bulkRedis = new Redis(env.redisUrl, { maxRetriesPerRequest: null });
  // Keep the legacy job handlers on the realtime queue while previously
  // enqueued bulk jobs drain during rollout. New bulk jobs use their own queue.
  const dispatchJob = async (job: Job) => {
      if (job.name === "admin-maintenance") {
        const action = (job.data as { action?: string }).action;
        if (action === "delivery_reconciliation") {
          return reconcileExpiredDeliveryClaims(getRepository(), new Date().toISOString(), 100);
        }
        if (action === "usage_reconciliation") return reconcileUsageReservations();
        throw new Error("unknown_admin_maintenance_action");
      }
      if (job.name === "admin-deletion") return processAdminDeletion((job.data as { jobId: string }).jobId);
      if (job.name === "data-deletion") return processDataDeletionJob(job.data as DataDeletionJob, getRepository());
      if (job.name === "lead-delivery") {
        const result = await processLeadDelivery(
          job.data as LeadDeliveryJob,
          getRepository(),
          { claimLeaseMs: env.dispatchLeaseMs },
        );
        if (result.status === "FAILED" && result.retryable) {
          throw new Error(result.error);
        }
        // Another worker has it, or had it when it stopped: look again later.
        if (result.status === "BUSY") throw new Error("lead_delivery_busy");
        return result;
      }
      if (job.name === "broadcast-send") {
        const payload = job.data as BroadcastSendJob;
        const client = env.metaAppId ? new MetaClient({
          apiVersion: env.metaApiVersion,
          requestTimeoutMs: env.providerRequestTimeoutMs,
        }) : undefined;
        const options: BroadcastRunnerOptions = {
          client,
          tokenEncryptionKey: env.metaTokenEncryptionKey,
          finalAttempt: job.attemptsMade + 1 >= Number(job.opts.attempts ?? 1),
          claimLeaseMs: env.dispatchLeaseMs,
        };
        return processBroadcastSend(payload, getRepository(), options);
      }
      if (job.name === "flow-followup") {
        const payload = job.data as FlowFollowUpJob;
        const client = env.metaAppId ? new MetaClient({
          apiVersion: env.metaApiVersion,
          requestTimeoutMs: env.providerRequestTimeoutMs,
        }) : undefined;
        const options: FlowFollowUpRunnerOptions = {
          client,
          tokenEncryptionKey: env.metaTokenEncryptionKey,
          finalAttempt: job.attemptsMade + 1 >= Number(job.opts.attempts ?? 1),
          claimLeaseMs: env.dispatchLeaseMs,
          queuedAt: job.timestamp,
        };
        return processFlowFollowUp(payload, getRepository(), options);
      }

      if (job.name === "facebook-event") {
        const { linkarIngestedAt, linkarReceivedAt, linkarReplay, ...event } = job.data as QueuedFacebookEvent & ReplayedEvent;
        const client = env.facebookAppId ? new FacebookClient({
          apiVersion: env.facebookApiVersion,
          requestTimeoutMs: env.providerRequestTimeoutMs,
          appSecret: env.facebookAppSecret,
        }) : undefined;
        const timed = { id: job.id, eventType: "comment.created", ingestedAt: linkarIngestedAt, receivedAt: linkarReceivedAt };
        return runEventJob({ id: event.id, linkarReplay }, getRepository(), (onEventStored) => processTimedRealtimeJob(timed, "facebook", (timing, repository) =>
          processNormalizedFacebookEvent(event, repository, {
            client,
            tokenEncryptionKey: env.facebookTokenEncryptionKey ?? env.metaTokenEncryptionKey,
            timingObserver: timing,
            claimLeaseMs: env.dispatchLeaseMs,
            onEventStored,
          })));
      }

      if (job.name === "instagram-echo") {
        const outcome = await processManualReplyEcho(job.data as ManualReplyEcho, getRepository(), {
          finalAttempt: job.attemptsMade + 1 >= Number(job.opts.attempts ?? 1),
        });
        // An automated send is still settling; look again shortly.
        if (outcome === "undecided") throw new Error("manual_reply_undecided");
        if (outcome === "paused") {
          logger.info("Automations paused after a manual reply", { jobId: job.id ?? "unknown" });
        }
        return { outcome };
      }

      if (job.name === "instagram-unsent") {
        return forgetUnsentMessage(job.data as UnsentMessage, getRepository(), removeQueuedMessage);
      }

      if (job.name === "instagram-event") {
        const { linkarIngestedAt, linkarReceivedAt, linkarReplay, ...event } = job.data as QueuedInstagramEvent & ReplayedEvent;
        const client = env.metaAppId ? new MetaClient({
          apiVersion: env.metaApiVersion,
          requestTimeoutMs: env.providerRequestTimeoutMs,
        }) : undefined;
        const timed = { id: job.id, eventType: event.type, ingestedAt: linkarIngestedAt, receivedAt: linkarReceivedAt };
        return runEventJob({ id: event.id, linkarReplay }, getRepository(), (onEventStored) => processTimedRealtimeJob(timed, "instagram", (timing, repository) =>
          processNormalizedEvent(event, repository, {
            client,
            tokenEncryptionKey: env.metaTokenEncryptionKey,
            interactionSecret: env.metaAppSecret,
            campaignsEnabled: env.followGatedCampaignsEnabled,
            finalAttempt: job.attemptsMade + 1 >= Number(job.opts.attempts ?? 1),
            dispatchLeaseMs: env.dispatchLeaseMs,
            timingObserver: timing,
            receivedAt: linkarReceivedAt ?? linkarIngestedAt,
            onEventStored,
          })));
      }

      throw new Error("unknown_job");
  };
  // Quiet hours and our own per-account send windows are waits, not failures:
  // park the job until it may send instead of spending its 2-3 attempts.
  const processJob = (job: Job, token?: string) =>
    runWithSendDeferral(job, token, () => dispatchJob(job));
  const worker = new Worker(WEBHOOK_QUEUE_NAME, processJob, {
    connection: redis,
    concurrency: env.workerConcurrency,
  });
  const bulkWorker = new Worker(BULK_QUEUE_NAME, processJob, {
    connection: bulkRedis,
    concurrency: 1,
  });
  const workers = [worker, bulkWorker];

  // Dependency probes alone can be green when BullMQ has stopped consuming.
  // Require both consumers to be running, and each either taking jobs or on
  // ready Redis connections, BullMQ's blocking clients included (see
  // consumersProcessing).
  const workerActivity = trackConsumerActivity(worker);
  const bulkWorkerActivity = trackConsumerActivity(bulkWorker);
  const isProcessing = () => consumersProcessing([
    { consumer: worker, connection: redis, lastActivityAt: workerActivity() },
    { consumer: bulkWorker, connection: bulkRedis, lastActivityAt: bulkWorkerActivity() },
  ]);
  const healthServer = createWorkerHealthServer({}, isProcessing);
  healthServer.listen(workerHealthPort(), () =>
    logger.info("Worker health server listening", { port: workerHealthPort() }));
  healthServer.unref();

  // One startup reading of the database round trip. A cross-region database
  // adds this latency to every query on the comment → DM path, so surface it.
  if (env.databaseUrl) {
    void import("./lib/prisma").then(({ prisma }) =>
      reportDatabaseLatency("worker", () => prisma.$queryRaw`SELECT 1`));
  }

  for (const consumer of workers) {
    consumer.on("completed", (job) => {
      logger.info("Processed queue job", { jobId: job.id, jobName: job.name });
    });
    consumer.on("failed", (job, error) => {
      logger.error("Queue job failed", { jobId: job?.id ?? "unknown", jobName: job?.name ?? "unknown", error: error instanceof Error ? error.message : String(error) });
    });
    consumer.on("error", (error) => {
      logger.error("Queue worker connection error", { error: error instanceof Error ? error.message : String(error) });
    });
  }

  const background = createBackgroundTasks();

  // Drain in-flight jobs on shutdown so deploys don't kill deliveries mid-Meta-call.
  // The dispatch-lease reconciliation recovers abandoned work, but a clean close
  // avoids ambiguity windows entirely. Periodic sweeps stop scheduling and the
  // running ones are awaited before the database pool is closed, so no sweep is
  // cut off mid-statement. A wedged or unreachable Valkey can hold
  // Worker.close() for good, so the process is forced out (code 1) 5 s after
  // the sweep drain deadline whatever started the shutdown.
  let shuttingDown = false;
  let stopWatchdog: () => void = () => undefined;
  const shutdown = createWorkerShutdown({
    onStart: () => {
      shuttingDown = true;
      stopWatchdog();
    },
    close: async () => {
      const [, drained] = await Promise.all([
        Promise.all(workers.map((consumer) => consumer.close())),
        background.stop(SHUTDOWN_DRAIN_TIMEOUT_MS),
      ]);
      if (!drained) logger.warn("Worker shutdown left a background sweep running", { timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS });
      healthServer.close();
      redis.disconnect();
      bulkRedis.disconnect();
      if (env.databaseUrl) {
        const { prisma } = await import("./lib/prisma");
        await prisma.$disconnect();
      }
    },
    forceExitAfterMs: SHUTDOWN_DRAIN_TIMEOUT_MS + 5_000,
    exit: (code) => process.exit(code),
    log: logger,
  });
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  // Under plain docker compose a failing health check only marks the container
  // unhealthy, so a worker that has stopped consuming (a wedged BullMQ
  // connection after a Valkey outage) would never come back. Exit instead, and
  // let the restart policy start a fresh worker with new connections. The
  // exit code is 1 so an on-failure policy restarts it too.
  const liveness = readLivenessExitAfterMs();
  if (liveness.warning) logger.warn("Worker liveness setting not used as written", { reason: liveness.warning });
  logger.info("Worker liveness watchdog", liveness.exitAfterMs > 0 ? { exitAfterMs: liveness.exitAfterMs } : { disabled: true });
  stopWatchdog = startLivenessWatchdog(isProcessing, (failingForMs) => {
    logger.error("Worker stopped consuming jobs; exiting so it restarts", { failingForMs });
    void shutdown("liveness", 1);
  }, { exitAfterMs: liveness.exitAfterMs });

  // The daily and hourly sweeps wait a little after boot, longer than one
  // liveness restart cycle, so a worker restarting every few minutes during a
  // Valkey outage does not re-run them (and retry Meta for failing tokens)
  // each time. A normal deploy only delays them.
  const SWEEP_FIRST_RUN_DELAY_MS = 10 * 60 * 1_000;
  if (env.metaTokenEncryptionKey) {
    background.every("Instagram token refresh", 24 * 60 * 60 * 1_000, async () => {
      const result = await refreshExpiringInstagramTokens(
        getRepository(),
        env.metaTokenEncryptionKey!,
        refreshInstagramToken,
      );
      if (result.refreshed || result.failed) {
        logger.info("Instagram token refresh", { refreshed: result.refreshed, failed: result.failed });
      }
      const client = new MetaClient({ apiVersion: env.metaApiVersion, requestTimeoutMs: env.providerRequestTimeoutMs });
      const ids = await fillAppScopedIds(getRepository(), env.metaTokenEncryptionKey!, (connection) => client.getOwnProfile(connection));
      if (ids.filled || ids.failed) logger.info("Instagram app-scoped ids", ids);
    }, { firstRunDelayMs: SWEEP_FIRST_RUN_DELAY_MS });
  }

  // Requests that failed, were cut off by a restart, or never reached the queue.
  background.every("Data deletion requests", DATA_DELETION_SWEEP_INTERVAL_MS, async () => {
    const result = await sweepDataDeletions(getRepository());
    if (result.completed || result.failed) logger.info("Data deletion requests", result);
  }, { firstRunDelayMs: 60_000 });

  background.every("Participant retention sweep", 60 * 60 * 1_000, async () => {
    const result = await sweepStaleParticipants(getRepository());
    const jobs = await forgetOldJobs(PARTICIPANT_RETENTION_MS);
    if (result.expired || result.deleted || jobs) {
      logger.info("Participant retention sweep", { expired: result.expired, deleted: result.deleted, jobs });
    }
  }, { firstRunDelayMs: SWEEP_FIRST_RUN_DELAY_MS });

  // Razorpay's events can be late or lost, and it sends none when a paid period
  // simply ends. So ask it about whatever is due first, then end what is over.
  if (env.databaseUrl) {
    background.every("Billing check", BILLING_CHECK_INTERVAL_MS, async () => {
      const asked = await reconcileProductionBilling({}, env).catch((error) => {
        logger.error("Billing reconciliation failed", { error: error instanceof Error ? error.message : String(error) });
        return null;
      });
      if (asked && (asked.changed || asked.problems || asked.unavailable)) logger.info("Billing reconciliation", asked);
      const result = await sweepLapsedBillingEntitlements();
      if (result.downgraded || result.conflicts) logger.info("Billing paid-through sweep", result);
      const freed = await answerFromFreedRoom();
      if (freed.accounts) logger.info("Accounts answer again after a disconnect made room", freed);
    });
  }

  // Closes the rare window where an inbound event and its new contact commit at
  // the same instant and neither database trigger sees the other's row.
  background.every("Inbox reconciliation", INBOX_RECONCILE_INTERVAL_MS, async () => {
    const since = new Date(Date.now() - INBOX_RECONCILE_WINDOW_MS).toISOString();
    const fixed = await getRepository().reconcileContactLastInbound(since);
    if (fixed) logger.info("Inbox ordering reconciled", { contacts: fixed });
  }, { firstRunDelayMs: INBOX_RECONCILE_INTERVAL_MS });

  background.every("Delivery reconciliation", DELIVERY_RECONCILIATION_INTERVAL_MS, async () => {
    const result = await reconcileExpiredDeliveryClaims(
      getRepository(),
      new Date().toISOString(),
      100,
    );
    if (result.unknown > 0) {
      logger.warn("Expired outbound delivery claims marked unknown", result);
    }
  });

  // Executions a crashed or restarted worker claimed, and whose job did not
  // come back to finish them.
  background.every("Execution reconciliation", DELIVERY_RECONCILIATION_INTERVAL_MS, async () => {
    const result = await reconcileStaleExecutions(getRepository(), new Date().toISOString(), 100, queueInterruptedEvent);
    if (result.answered || result.queued || result.failed) {
      logger.warn("Interrupted automation executions settled", result);
    }
  });

  // Does nothing by day, and next to nothing once the old rows are gone.
  background.every("Run history clean-up", RUN_HISTORY_CLEANUP_INTERVAL_MS, async () => {
    const deleted = await clearUnmatchedRuns(getRepository(), () => shuttingDown);
    if (deleted) logger.info("Run history clean-up", { deleted });
  }, { firstRunDelayMs: SWEEP_FIRST_RUN_DELAY_MS });

  const systemMonitor = createSystemMonitor();
  background.every("Production system monitor", SYSTEM_MONITOR_INTERVAL_MS, async () => {
    const result = await systemMonitor.run();
    if (!result.skipped && (result.lifecycleChanges > 0 || result.alertsDelivered > 0)) {
      logger.info("Production system monitor", result);
    }
  });

  // Scheduled broadcasts choose their people and start here, within half a
  // minute of their time.
  background.every("Broadcast start", BROADCAST_START_INTERVAL_MS, async () => {
    const totals = await startDueBroadcasts(getRepository());
    if (totals.started || totals.nobody || totals.closed || totals.failed || totals.givenBack) {
      logger.info("Broadcast start", totals);
    }
  }, { firstRunDelayMs: BROADCAST_START_INTERVAL_MS });

  // Sequence scheduler: delivers drip steps that are due. Runs shortly after boot and
  // then every minute, so a step lands within a minute of its delay instead of up
  // to 15 minutes late. A full batch means more steps are waiting, so the sweep
  // keeps draining (bounded per tick) rather than leaving a backlog for the next.
  background.every("Sequence sweep", SEQUENCE_SWEEP_INTERVAL_MS, async () => {
    const repository = getRepository();
    const client = env.metaAppId ? new MetaClient({
      apiVersion: env.metaApiVersion,
      requestTimeoutMs: env.providerRequestTimeoutMs,
    }) : undefined;
    const totals = { processed: 0, sent: 0, failed: 0, cancelled: 0 };
    for (let round = 0; round < SEQUENCE_MAX_ROUNDS_PER_TICK && !shuttingDown; round += 1) {
      const result = await processDueSequences(repository, {
        client,
        tokenEncryptionKey: env.metaTokenEncryptionKey ?? undefined,
      });
      totals.processed += result.processed;
      totals.sent += result.sent;
      totals.failed += result.failed;
      totals.cancelled += result.cancelled;
      // Stop when the queue is drained, or when a round touched nothing
      // (every row was skipped), so a tick can never spin on the same rows.
      if (result.fetched < SEQUENCE_BATCH_SIZE || result.processed === 0) break;
    }
    if (totals.processed > 0) {
      logger.info("Sequence sweep", totals);
    }
  }, { firstRunDelayMs: 45_000 });

  // Workspaces their owners closed: the data goes once that can't be undone any more.
  if (env.databaseUrl) {
    background.every("Closed workspaces", 15 * 60 * 1_000, async () => {
      const totals = await sweepClosedWorkspaces();
      if (totals.disconnected || totals.deletions || totals.failed) logger.info("Closed workspaces", totals);
    }, { firstRunDelayMs: 60_000 });
  }
}
