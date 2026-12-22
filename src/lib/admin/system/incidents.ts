import "server-only";

import type { AuthEmailFailures } from "@/src/lib/auth/auth-email-failures";
import { UNMATCHED_CALLBACK_FINGERPRINT, UNMATCHED_CALLBACK_SOURCE } from "@/src/lib/meta/unmatched-callback";
import { prisma } from "@/src/lib/prisma";
import { AUTH_EMAILS_FINGERPRINT, authEmailIncidents } from "./auth-emails";

export type IncidentSeverity = "WARNING" | "CRITICAL";
export type IncidentStatus = "OPEN" | "ACKNOWLEDGED" | "RESOLVED";

export type SystemIncidentCandidate = {
  fingerprint: string;
  source: string;
  title: string;
  detail: string;
  severity: IncidentSeverity;
};

export type ActiveIncident = {
  id: string;
  fingerprint: string;
  severity: IncidentSeverity;
  status: Exclude<IncidentStatus, "RESOLVED">;
};

export type IncidentLifecycleEvent = {
  kind: "OPENED" | "ESCALATED" | "RESOLVED";
  incident: Record<string, unknown> & { id: string };
};

type IncidentSnapshot = {
  generatedAt: string;
  web: { state: string; detail?: string };
  database: { state: string; detail?: string };
  redis: { state: string; detail?: string };
  worker: { state: string; detail?: string };
  queues: Array<{
    name: string;
    configured: boolean;
    paused: boolean | null;
    waiting: number;
    failed: number;
    failedLastHour?: number;
    completedLastHour?: number;
    oldestWaitingAgeMs: number | null;
    active?: number;
    delayed?: number;
    completed?: number;
    lastFailedCode?: string | null;
  }>;
  operationalDataAvailable?: boolean;
  unrecordedActions?: { missing: number | null; inProgress: number | null };
  stuckClaims: number | null;
  deletionJobs: { failed: number | null };
  /** Null when they could not be counted. */
  authEmails?: AuthEmailFailures | null;
  /** Data deletion requests from Meta that have been open for more than a day. */
  overdueDataDeletions?: number | null;
  incidents?: Array<{ source: string; status: string; lastSeenAt: string }>;
  billing: { configured: boolean; failedWebhooksLastHour: number | null; driftedSubscriptions: number | null };
};

const severityRank: Record<IncidentSeverity, number> = { WARNING: 1, CRITICAL: 2 };

const UNRECORDED_ACTIONS_FINGERPRINT = "audit:unrecorded";
/** Also opened by audit-outcome.ts at the moment a log write fails. */
export function unrecordedActionsIncident(count: number): SystemIncidentCandidate {
  return candidate(UNRECORDED_ACTIONS_FINGERPRINT, "audit", "Admin actions missing from the audit log", `${plural(count, "admin action", "admin actions")} of the last day ${count === 1 ? "has" : "have"} no result in the audit log. Filter the log by "Started, no result", and check whether the change was made.`, "WARNING");
}

function candidate(
  fingerprint: string,
  source: string,
  title: string,
  detail: string,
  severity: IncidentSeverity,
): SystemIncidentCandidate {
  return { fingerprint, source, title, detail: detail.slice(0, 300), severity };
}

const COMPONENTS = [
  ["web", "Web application"],
  ["database", "Database"],
  ["redis", "Redis"],
  ["worker", "Background worker"],
] as const;

// A job counts as failed only when it has run out of attempts. A few an hour
// are routine; these numbers are not.
const FAILED_JOBS_WARNING = 5;
const FAILED_JOBS_CRITICAL = 25;
/** With nothing getting through at all, this many failures are enough. */
const FAILED_JOBS_NOTHING_WORKS = 3;
/** Missed answers in a row (one check every five minutes) before "no answer" is itself reported. */
export const MISSED_CHECKS_BEFORE_INCIDENT = 3;

function plural(value: number, one: string, many: string): string {
  return `${value.toLocaleString("en-IN")} ${value === 1 ? one : many}`;
}

/**
 * The parts this snapshot got no answer about, named after the incident each
 * would open. Whatever is read through a part that is down or silent is left
 * out: that part is the one problem to report.
 */
export function unansweredChecks(snapshot: IncidentSnapshot): string[] {
  const unanswered = COMPONENTS
    .filter(([key]) => snapshot[key].state === "unknown")
    .map(([key]) => `component:${key}`);
  const redisUp = snapshot.redis.state === "healthy";
  const databaseUp = snapshot.database.state === "healthy";
  return [
    ...unanswered.filter((source) =>
      !(source === "component:worker" && !redisUp) && !(source === "component:web" && !(redisUp && databaseUp))),
    ...(redisUp ? snapshot.queues.filter((queue) => queue.configured && queue.paused === null).map((queue) => `queue:${queue.name}`) : []),
    ...(databaseUp && snapshot.operationalDataAvailable === false ? ["system:counts"] : []),
  ];
}

const UNANSWERED_TITLES: Record<string, string> = {
  ...Object.fromEntries(COMPONENTS.map(([key, title]) => [`component:${key}`, `${title} could not be checked`])),
  "system:counts": "Incident and workload numbers could not be checked",
};

/** `missedChecks` counts, per part, how many checks in a row got no answer (see monitor.ts). */
export function evaluateSystemIncidents(
  snapshot: IncidentSnapshot,
  now = new Date(),
  missedChecks: ReadonlyMap<string, number> = new Map(),
): SystemIncidentCandidate[] {
  const incidents: SystemIncidentCandidate[] = [];

  for (const [key, title] of COMPONENTS) {
    const source = `component:${key}`;
    const { state } = snapshot[key];
    // The web app's state is that of the database and Redis it needs, which
    // are reported themselves.
    if (key === "web" && (snapshot.database.state !== "healthy" || snapshot.redis.state !== "healthy")) continue;
    if (state === "unavailable") {
      incidents.push(candidate(source, source, `${title} unavailable`, "The bounded health probe did not succeed.", "CRITICAL"));
    } else if (state === "degraded") {
      incidents.push(candidate(source, source, `${title} degraded`, "The component reported a degraded state.", "WARNING"));
    }
  }
  for (const source of unansweredChecks(snapshot)) {
    const missed = missedChecks.get(source) ?? 0;
    if (missed < MISSED_CHECKS_BEFORE_INCIDENT) continue;
    const title = UNANSWERED_TITLES[source] ?? `${source.replace(/^queue:/, "")} queue could not be checked`;
    incidents.push(candidate(source.startsWith("queue:") ? `${source}:unavailable` : source, source, title, `It gave no answer in time in the last ${missed} checks.`, "WARNING"));
  }

  const generatedAt = Date.parse(snapshot.generatedAt);
  if (!Number.isFinite(generatedAt) || now.getTime() - generatedAt > 60_000) {
    incidents.push(candidate("system:snapshot:stale", "system", "System snapshot is stale", "The latest system snapshot is more than one minute old.", "WARNING"));
  }

  for (const queue of snapshot.queues) {
    const source = `queue:${queue.name}`;
    // Not readable: either Redis is reported above, or nothing is known.
    if (!queue.configured || queue.paused === null) continue;
    const ageMs = queue.oldestWaitingAgeMs ?? 0;
    const criticalBacklog = queue.waiting >= 500 || ageMs >= 30 * 60_000;
    const warningBacklog = queue.waiting >= 100 || ageMs >= 10 * 60_000;
    const waiting = `${plural(queue.waiting, "job is", "jobs are")} waiting${ageMs >= 60_000 ? `, one for ${plural(Math.floor(ageMs / 60_000), "minute", "minutes")}` : ""}.`;
    if (queue.paused) {
      // Jobs pile up because it is paused: one problem, worse as it grows.
      incidents.push(candidate(`${source}:paused`, source, `${queue.name} queue paused`, `Queue processing is paused. ${waiting}`, criticalBacklog ? "CRITICAL" : "WARNING"));
    } else if (criticalBacklog || warningBacklog) {
      incidents.push(candidate(`${source}:backlog`, source, `${queue.name} queue backlog`, waiting, criticalBacklog ? "CRITICAL" : "WARNING"));
    }
    // What failed lately, never the number kept: that one only grows.
    const failed = queue.failedLastHour ?? 0;
    const nothingWorks = failed >= FAILED_JOBS_NOTHING_WORKS && queue.completedLastHour === 0;
    if (failed >= FAILED_JOBS_WARNING || nothingWorks) {
      incidents.push(candidate(
        `${source}:failed`, source, `${queue.name} queue failures`,
        `${plural(failed, "job", "jobs")} failed in the last hour${nothingWorks ? ", and none succeeded" : ""}.`,
        failed >= FAILED_JOBS_CRITICAL || nothingWorks ? "CRITICAL" : "WARNING",
      ));
    }
  }

  if ((snapshot.stuckClaims ?? 0) > 0) {
    incidents.push(candidate("deliveries:expired-claims", "deliveries", "Expired delivery claims", `${snapshot.stuckClaims} delivery claims require reconciliation.`, (snapshot.stuckClaims ?? 0) >= 25 ? "CRITICAL" : "WARNING"));
  }
  if ((snapshot.deletionJobs.failed ?? 0) > 0) {
    incidents.push(candidate("deletions:failed", "deletions", "Deletion jobs failed", `${snapshot.deletionJobs.failed} deletion jobs need operator review.`, "WARNING"));
  }
  incidents.push(...authEmailIncidents(snapshot.authEmails));
  const overdue = snapshot.overdueDataDeletions ?? 0;
  if (overdue > 0) {
    incidents.push(candidate("deletions:meta:overdue", "deletions", "Data deletion requests are overdue", `${overdue} ${overdue === 1 ? "request" : "requests"} from Meta ${overdue === 1 ? "has" : "have"} been open for more than a day. The Meta deletion requests page says what went wrong.`, "CRITICAL"));
  }
  if (!snapshot.billing.configured) {
    incidents.push(candidate("billing:configuration", "billing", "Razorpay is not configured", "Required production billing values are missing.", "CRITICAL"));
  }
  if ((snapshot.billing.failedWebhooksLastHour ?? 0) > 0) {
    incidents.push(candidate("billing:webhooks:failed", "billing", "Razorpay webhook processing failed", `${snapshot.billing.failedWebhooksLastHour} billing webhooks failed in the last hour.`, "CRITICAL"));
  }
  if ((snapshot.billing.driftedSubscriptions ?? 0) > 0) {
    incidents.push(candidate("billing:subscriptions:drift", "billing", "Customer payments need attention", `${plural(snapshot.billing.driftedSubscriptions ?? 0, "payment failed or was", "payments failed or were")} never confirmed in the last 7 days.`, "WARNING"));
  }
  if ((snapshot.unrecordedActions?.missing ?? 0) > 0) {
    incidents.push(unrecordedActionsIncident(snapshot.unrecordedActions?.missing ?? 0));
  }

  return incidents.sort((left, right) => left.fingerprint.localeCompare(right.fingerprint));
}

export interface IncidentRepository {
  listActive(): Promise<ActiveIncident[]>;
  open(candidate: SystemIncidentCandidate, now: Date): Promise<Record<string, unknown> & { id: string }>;
  refresh(id: string, candidate: SystemIncidentCandidate, now: Date, escalated?: boolean): Promise<Record<string, unknown> & { id: string }>;
  resolve(id: string, now: Date): Promise<Record<string, unknown> & { id: string }>;
}

/** How long an unmatched callback from Meta stays open after the last one. */
const UNMATCHED_CALLBACK_OPEN_MS = 7 * 24 * 60 * 60_000;

/** Incidents this snapshot can say nothing about: they stay open, and nobody is told they recovered. */
export function unobservedIncidentFingerprints(snapshot: IncidentSnapshot): Set<string> {
  const unknown = new Set<string>();
  const redisUp = snapshot.redis.state === "healthy";
  for (const [key] of COMPONENTS) {
    if (snapshot[key].state === "unknown") unknown.add(`component:${key}`);
  }
  if (!redisUp) unknown.add("component:worker");
  if (!redisUp || snapshot.database.state !== "healthy") unknown.add("component:web");
  // Its result may still be on its way to the log.
  if (snapshot.unrecordedActions && snapshot.unrecordedActions.inProgress !== 0) unknown.add(UNRECORDED_ACTIONS_FINGERPRINT);
  if (snapshot.overdueDataDeletions === null) unknown.add("deletions:meta:overdue");
  // The callback raises this one itself (meta/unmatched-callback.ts), so it is
  // never among the candidates here and must not be closed for that.
  const openSince = Date.parse(snapshot.generatedAt) - UNMATCHED_CALLBACK_OPEN_MS;
  if (
    snapshot.operationalDataAvailable === false
    || snapshot.incidents?.some((incident) => incident.source === UNMATCHED_CALLBACK_SOURCE
      && incident.status !== "RESOLVED" && Date.parse(incident.lastSeenAt) >= openSince)
  ) unknown.add(UNMATCHED_CALLBACK_FINGERPRINT);
  if (snapshot.stuckClaims === null) unknown.add("deliveries:expired-claims");
  if (snapshot.deletionJobs.failed === null) unknown.add("deletions:failed");
  if (snapshot.authEmails === null) unknown.add(AUTH_EMAILS_FINGERPRINT);
  if (snapshot.billing.failedWebhooksLastHour === null) unknown.add("billing:webhooks:failed");
  if (snapshot.billing.driftedSubscriptions === null) unknown.add("billing:subscriptions:drift");
  for (const queue of snapshot.queues) {
    if (!queue.configured || queue.paused === null) {
      for (const suffix of ["unavailable", "paused", "backlog", "failed"]) unknown.add(`queue:${queue.name}:${suffix}`);
    } else if (queue.paused) {
      unknown.add(`queue:${queue.name}:backlog`);
    }
  }
  return unknown;
}

export async function reconcileSystemIncidents(
  candidates: SystemIncidentCandidate[],
  repository: IncidentRepository,
  now = new Date(),
  unobserved: ReadonlySet<string> = new Set(),
): Promise<IncidentLifecycleEvent[]> {
  const active = await repository.listActive();
  const activeByFingerprint = new Map(active.map((incident) => [incident.fingerprint, incident]));
  const seen = new Set<string>();
  const events: IncidentLifecycleEvent[] = [];

  for (const next of candidates) {
    if (seen.has(next.fingerprint)) continue;
    seen.add(next.fingerprint);
    const current = activeByFingerprint.get(next.fingerprint);
    if (!current) {
      events.push({ kind: "OPENED", incident: await repository.open(next, now) });
      continue;
    }
    const escalated = severityRank[next.severity] > severityRank[current.severity];
    const incident = await repository.refresh(current.id, next, now, escalated);
    if (escalated) {
      events.push({ kind: "ESCALATED", incident });
    }
  }

  for (const current of active) {
    if (!seen.has(current.fingerprint) && !unobserved.has(current.fingerprint)) {
      events.push({ kind: "RESOLVED", incident: await repository.resolve(current.id, now) });
    }
  }
  return events;
}

export const prismaIncidentRepository: IncidentRepository = {
  async listActive() {
    const rows = await prisma.adminIncident.findMany({
      where: { status: { in: ["OPEN", "ACKNOWLEDGED"] } },
      select: { id: true, fingerprint: true, severity: true, status: true },
    });
    return rows.map((row) => ({ ...row, status: row.status as ActiveIncident["status"] }));
  },
  open(next, now) {
    // An audit incident can also be opened by a request at the same moment
    // (see http.ts), so opening an open one only refreshes it.
    return prisma.adminIncident.upsert({
      where: { activeKey: next.fingerprint },
      create: { ...next, activeKey: next.fingerprint, firstSeenAt: now, lastSeenAt: now },
      update: { detail: next.detail, lastSeenAt: now, occurrenceCount: { increment: 1 } },
    });
  },
  refresh(id, next, now, escalated = false) {
    return prisma.adminIncident.update({
      where: { id },
      data: {
        source: next.source,
        title: next.title,
        detail: next.detail,
        severity: next.severity,
        lastSeenAt: now,
        occurrenceCount: { increment: 1 },
        // alerts.ts decides from this whether another email is due. The time of
        // the last one stays, so that a recovery is announced exactly when an
        // alert was.
        ...(escalated ? { escalatedAt: now } : {}),
      },
    });
  },
  resolve(id, now) {
    return prisma.adminIncident.update({
      where: { id },
      data: { status: "RESOLVED", activeKey: null, resolvedAt: now, lastSeenAt: now },
    });
  },
};
