import "server-only";

import { authEmailFailures } from "@/src/lib/auth/auth-email-failures";
import { UNKNOWN_AT_RAZORPAY } from "@/src/lib/billing/subscription-status";
import { getHealth, HEALTH_DATABASE_PROBE_TIMEOUT_MS, readWorkerHeartbeat, WORKER_HEARTBEAT_STALE_MS, type Health, type WorkerHeartbeat } from "@/src/lib/health";
import { getServerEnv } from "@/src/lib/env";
import { prisma } from "@/src/lib/prisma";
import { ADMIN_QUEUE_NAMES, getAdminQueueSnapshot } from "@/src/lib/queue";
import type { AdminIncidentSummary, AdminProbe, AdminSystemSnapshot } from "./types";

type OperationalData = {
  stuckClaims: number;
  webhookLastHour: number;
  deletionJobs: { queued: number; running: number; failed: number };
  overdueDataDeletions?: number;
  failedBillingWebhooksLastHour: number;
  driftedSubscriptions: number;
  unrecordedActions?: { missing: number; inProgress: number };
  incidents: Array<Omit<AdminIncidentSummary, "firstSeenAt" | "lastSeenAt" | "resolvedAt"> & {
    firstSeenAt: Date;
    lastSeenAt: Date;
    resolvedAt: Date | null;
  }>;
};

// getHealth gives the database 5 s of its own. Giving up before that would
// report a slow database, and everything read with it, as down.
const HEALTH_TIMEOUT_MS = HEALTH_DATABASE_PROBE_TIMEOUT_MS + 2_000;
const NO_ANSWER: AdminProbe = { state: "unknown", detail: "The check gave no answer in time" };

async function bounded<T>(operation: () => Promise<T>, timeoutMs = 3_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("probe_timeout")), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function state(health: Health | null, part: "database" | "redis"): AdminProbe {
  if (!health || health.timedOut?.includes(part)) return NO_ANSWER;
  const value = health.dependencies[part];
  if (value === "ok") return { state: "healthy" };
  if (value === "not_configured") return { state: "unavailable", detail: "Not configured" };
  return { state: "unavailable", detail: "Probe failed" };
}

/** This server's own state is that of the database and Redis it needs. */
function webState(health: Health | null, database: AdminProbe, redis: AdminProbe): AdminProbe {
  if (!health) return NO_ANSWER;
  if (health.status === "ok") return { state: "healthy" };
  const down = [database, redis].some((probe) => probe.state === "unavailable");
  const unanswered = [database, redis].some((probe) => probe.state === "unknown");
  return !down && unanswered ? NO_ANSWER : { state: "degraded" };
}

/**
 * Admin actions of the last day whose outcome is not in the audit log: the log
 * write failed, or the server stopped half-way. Newer ones may still be running.
 */
async function countUnrecordedActions(now: Date): Promise<{ missing: number; inProgress: number }> {
  const settledBefore = new Date(now.getTime() - 2 * 60_000);
  const since = new Date(now.getTime() - 24 * 60 * 60_000);
  const [row] = await prisma.$queryRaw<Array<{ missing: bigint; inProgress: bigint }>>`
    SELECT COUNT(*) FILTER (WHERE started."createdAt" < ${settledBefore}) AS "missing",
      COUNT(*) FILTER (WHERE started."createdAt" >= ${settledBefore}) AS "inProgress"
    FROM "AdminAuditEvent" started
    WHERE started."phase" = 'ATTEMPT' AND started."createdAt" >= ${since}
      AND NOT EXISTS (
        SELECT 1 FROM "AdminAuditEvent" result
        WHERE result."requestId" = started."requestId" AND result."phase" <> 'ATTEMPT'
      )`;
  return { missing: Number(row?.missing ?? 0), inProgress: Number(row?.inProgress ?? 0) };
}

/** Customers with a payment that failed, or that Razorpay never confirmed, at a time within `lately`. */
async function countPaymentTrouble(lately: { lt: Date; gte: Date }): Promise<number> {
  const [subscriptions, checkouts] = await Promise.all([
    prisma.billingSubscription.count({
      where: {
        updatedAt: lately,
        OR: [
          // Razorpay could not charge the customer.
          { status: { in: ["PENDING", "HALTED"] } },
          // The customer paid, but Razorpay's confirmation never came. A
          // checkout that was opened and left is not a problem.
          { status: { in: ["CREATED", "AUTHENTICATED"] }, checkoutVerifiedAt: { not: null } },
        ],
      },
    }),
    // The same before Razorpay said anything at all. A payment it did take in vain has an incident of its own.
    prisma.billingCheckoutAttempt.count({ where: { verifiedAt: lately, settledAt: null, OR: [{ failureCode: null }, { failureCode: UNKNOWN_AT_RAZORPAY }] } }),
  ]);
  return subscriptions + checkouts;
}

async function loadOperationalData(now: Date): Promise<OperationalData> {
  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  const attentionBefore = new Date(now.getTime() - 30 * 60_000);
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60_000);
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60_000);
  const [stuckClaims, webhookLastHour, deletionRows, failedBillingWebhooksLastHour, driftedSubscriptions, incidents, overdueDataDeletions, unrecordedActions] = await Promise.all([
    prisma.outboundDelivery.count({ where: { state: "CLAIMED", claimExpiresAt: { lt: now } } }),
    prisma.webhookEvent.count({ where: { receivedAt: { gte: hourAgo } } }),
    prisma.adminDeletionJob.groupBy({ by: ["state"], _count: { _all: true } }),
    prisma.billingWebhookEvent.count({ where: { state: "FAILED", receivedAt: { gte: hourAgo } } }),
    countPaymentTrouble({ lt: attentionBefore, gte: weekAgo }),
    prisma.adminIncident.findMany({
      where: { OR: [{ status: { in: ["OPEN", "ACKNOWLEDGED"] } }, { resolvedAt: { gte: new Date(now.getTime() - 24 * 60 * 60_000) } }] },
      orderBy: [{ status: "asc" }, { severity: "desc" }, { lastSeenAt: "desc" }],
      take: 30,
      select: {
        id: true, fingerprint: true, severity: true, status: true, source: true, title: true, detail: true,
        firstSeenAt: true, lastSeenAt: true, resolvedAt: true, occurrenceCount: true,
      },
    }),
    prisma.dataDeletionRequest.count({ where: { status: "PENDING", requestedAt: { lt: dayAgo } } }),
    countUnrecordedActions(now),
  ]);
  const deletionCounts = new Map(deletionRows.map((row) => [row.state, row._count._all]));
  return {
    stuckClaims,
    webhookLastHour,
    deletionJobs: {
      queued: deletionCounts.get("QUEUED") ?? 0,
      running: deletionCounts.get("RUNNING") ?? 0,
      failed: deletionCounts.get("FAILED") ?? 0,
    },
    overdueDataDeletions,
    failedBillingWebhooksLastHour,
    driftedSubscriptions,
    unrecordedActions,
    incidents,
  };
}

async function probeWorkerUrl(): Promise<AdminProbe> {
  const workerUrl = process.env.WORKER_HEALTH_URL;
  if (!workerUrl) return { state: "degraded", detail: "Worker heartbeat endpoint not configured" };
  return bounded(async () => {
    const response = await fetch(workerUrl, { cache: "no-store", signal: AbortSignal.timeout(3_000) });
    return response.ok ? { state: "healthy" as const } : { state: "degraded" as const, detail: "Worker health returned degraded" };
  }).catch(() => ({ state: "unavailable", detail: "Worker health unavailable" }));
}

/**
 * The worker runs on its own Docker network, so the web container usually
 * cannot reach WORKER_HEALTH_URL. It writes a Redis heartbeat instead (see
 * startWorkerHeartbeat); a fresh beat is the source of truth. The URL probe is
 * only a fallback for when the heartbeat itself cannot be read, and then only
 * an answer from it counts: no answer says nothing about the worker.
 */
async function probeWorker(
  redisConfigured: boolean,
  read: () => Promise<WorkerHeartbeat | null>,
  now: Date,
): Promise<AdminProbe> {
  if (redisConfigured) {
    const beat = await bounded(read).then((value) => ({ read: true as const, value }), () => ({ read: false as const, value: null }));
    if (beat.read) {
      const lastSeenAt = beat.value ? new Date(beat.value.at).toISOString() : null;
      if (beat.value && now.getTime() - beat.value.at <= WORKER_HEARTBEAT_STALE_MS) {
        return { state: "healthy", release: beat.value.release, lastSeenAt };
      }
      return {
        state: "degraded",
        detail: `No heartbeat from the worker in the last ${Math.round(WORKER_HEARTBEAT_STALE_MS / 1000)} seconds`,
        release: beat.value?.release ?? null,
        lastSeenAt,
      };
    }
    const answer = process.env.WORKER_HEALTH_URL ? await probeWorkerUrl() : null;
    return answer && answer.state !== "unavailable" ? answer : { state: "unknown", detail: "The worker's heartbeat could not be read" };
  }
  return probeWorkerUrl();
}

function razorpayConfigured(env: ReturnType<typeof getServerEnv>): boolean {
  return Boolean(
    env.razorpay.keyId && env.razorpay.keySecret && env.razorpay.webhookSecret
    && env.razorpay.planIds.creator.MONTHLY && env.razorpay.planIds.creator.ANNUAL
    && env.razorpay.planIds.growth.MONTHLY && env.razorpay.planIds.growth.ANNUAL
    && env.razorpay.planIds.agency.MONTHLY && env.razorpay.planIds.agency.ANNUAL,
  );
}

export function createAdminSystemService(dependencies: {
  health?: typeof getHealth;
  queueSnapshot?: typeof getAdminQueueSnapshot;
  operationalData?: (now: Date) => Promise<OperationalData>;
  workerHeartbeat?: () => Promise<WorkerHeartbeat | null>;
  authEmails?: typeof authEmailFailures;
  now?: () => Date;
} = {}) {
  return {
    async snapshot(): Promise<AdminSystemSnapshot> {
      const env = getServerEnv();
      const now = dependencies.now?.() ?? new Date();
      const health = await bounded(() => (dependencies.health ?? getHealth)(), HEALTH_TIMEOUT_MS).catch(() => null);
      const queueResults = await Promise.all(ADMIN_QUEUE_NAMES.map(async (name) =>
        bounded(() => (dependencies.queueSnapshot ?? getAdminQueueSnapshot)(name)).catch(() => null)));
      const database = state(health, "database");
      const redis = state(health, "redis");
      const operational = env.databaseUrl
        ? await bounded(() => (dependencies.operationalData ?? loadOperationalData)(now)).catch(() => null)
        : null;

      const [worker, authEmails] = await Promise.all([
        probeWorker(Boolean(env.redisUrl), dependencies.workerHeartbeat ?? readWorkerHeartbeat, now),
        bounded(() => (dependencies.authEmails ?? authEmailFailures)(now)).catch(() => null),
      ]);

      const queues = queueResults.map((item, index) => item ?? { name: ADMIN_QUEUE_NAMES[index], configured: Boolean(env.redisUrl), paused: null, waiting: 0, active: 0, delayed: 0, completed: 0, failed: 0, failedLastHour: 0, completedLastHour: 0, oldestWaitingAgeMs: null, lastFailedCode: null });
      const degraded = !health || health.status !== "ok" || database.state !== "healthy" || redis.state !== "healthy" || worker.state !== "healthy" || operational === null || queueResults.some((item) => item === null || !item.configured || item.paused !== false);
      const billingConfigured = razorpayConfigured(env);
      const missingAlertSettings = [
        ...(env.emailApiKey ? [] : ["EMAIL_API_KEY"]),
        ...(env.emailFrom ? [] : ["EMAIL_FROM"]),
        ...(env.platformAlertEmails.length ? [] : ["PLATFORM_ALERT_EMAILS (the owner's addresses, separated by commas)"]),
      ];
      return {
        overall: degraded ? "degraded" : "healthy",
        generatedAt: now.toISOString(),
        release: health?.release ?? process.env.BUILD_COMMIT ?? null,
        web: webState(health, database, redis),
        database,
        redis,
        worker,
        queues,
        stuckClaims: operational?.stuckClaims ?? null,
        webhookThroughput: { lastHour: operational?.webhookLastHour ?? null },
        authEmails,
        deletionJobs: operational?.deletionJobs ?? { queued: null, running: null, failed: null },
        overdueDataDeletions: operational ? operational.overdueDataDeletions ?? 0 : null,
        billing: {
          configured: billingConfigured,
          failedWebhooksLastHour: operational?.failedBillingWebhooksLastHour ?? null,
          driftedSubscriptions: operational?.driftedSubscriptions ?? null,
        },
        operationalDataAvailable: operational !== null,
        unrecordedActions: operational?.unrecordedActions ?? { missing: null, inProgress: null },
        incidents: (operational?.incidents ?? []).map((incident) => ({
          ...incident,
          firstSeenAt: incident.firstSeenAt.toISOString(),
          lastSeenAt: incident.lastSeenAt.toISOString(),
          resolvedAt: incident.resolvedAt?.toISOString() ?? null,
        })),
        configurationPresence: [
          ...[
            { requirement: "Database", present: Boolean(env.databaseUrl), fix: "Add the Postgres connection string to the web server's environment." },
            { requirement: "Redis", present: Boolean(env.redisUrl), fix: "Add the Redis connection string to the web server's environment." },
            { requirement: "Instagram app", present: Boolean(env.metaAppId && env.metaAppSecret), fix: "Set META_APP_ID and META_APP_SECRET." },
            { requirement: "Facebook app", present: Boolean(env.facebookAppId && env.facebookAppSecret), fix: "Set FACEBOOK_APP_ID and FACEBOOK_APP_SECRET." },
            { requirement: "Token encryption", present: Boolean(env.metaTokenEncryptionKey), fix: "Set META_TOKEN_ENCRYPTION_KEY to 64 hex characters." },
            { requirement: "Platform owner allowlist", present: env.platformOwnerUserIds.length > 0, fix: "Set PLATFORM_OWNER_USER_IDS to the owner's Supabase user ID." },
            { requirement: "Razorpay billing", present: billingConfigured, fix: "Set RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET and the six RAZORPAY_PLAN_*_ID values." },
            {
              requirement: "Owner email alerts",
              present: missingAlertSettings.length === 0,
              fix: `No email is sent when something breaks. Missing: ${missingAlertSettings.join(", ")}. Set ${missingAlertSettings.length === 1 ? "it" : "them"} for the web app and the worker, then redeploy.`,
            },
          ].map(({ fix, ...item }) => (item.present ? item : { ...item, fix })),
        ],
        capabilities: { followGatedCampaigns: health?.capabilities.followGatedCampaigns ?? (env.followGatedCampaignsEnabled ? "enabled" : "disabled") },
        reconciliation: { expiredDeliveryClaims: operational?.stuckClaims ?? null },
        rateLimits: redis.state === "healthy" ? { state: "healthy" } : { state: redis.state === "unknown" ? "unknown" : "unavailable", detail: "Redis-backed limits unavailable" },
      };
    },
  };
}

let service: ReturnType<typeof createAdminSystemService> | undefined;
export function getAdminSystemService() {
  service ??= createAdminSystemService();
  return service;
}
