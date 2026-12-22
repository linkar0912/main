import type { AdminQueueSnapshot } from "@/src/lib/queue";

/** "unknown" means the check gave no answer in time, so nobody can say whether the part works. */
export type AdminProbeState = "healthy" | "degraded" | "unavailable" | "unknown";
export type AdminProbe = {
  state: AdminProbeState;
  detail?: string;
  /** Worker only: the release the worker reported in its last heartbeat. */
  release?: string | null;
  /** Worker only: when the last heartbeat was written. */
  lastSeenAt?: string | null;
};

export type AdminIncidentSummary = {
  id: string;
  /** Names the problem, so a screen can tell that a live check found the same one. */
  fingerprint?: string;
  severity: "WARNING" | "CRITICAL";
  status: "OPEN" | "ACKNOWLEDGED" | "RESOLVED";
  source: string;
  title: string;
  detail: string;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  occurrenceCount: number;
};

export type AdminSystemSnapshot = {
  overall: "healthy" | "degraded";
  generatedAt: string;
  release: string | null;
  web: AdminProbe;
  database: AdminProbe;
  redis: AdminProbe;
  worker: AdminProbe;
  queues: AdminQueueSnapshot[];
  stuckClaims: number | null;
  webhookThroughput: { lastHour: number | null };
  /** Confirmation and password emails that Supabase Auth did not send; null when unknown. */
  authEmails?: { lastHour: number; latest: string | null } | null;
  deletionJobs: { queued: number | null; running: number | null; failed: number | null };
  /** Data deletion requests from Meta that have been open for more than a day. */
  overdueDataDeletions?: number | null;
  billing: { configured: boolean; failedWebhooksLastHour: number | null; driftedSubscriptions: number | null };
  incidents: AdminIncidentSummary[];
  operationalDataAvailable?: boolean;
  /** Owner actions of the last day with no result in the audit log. Null when they could not be counted. */
  unrecordedActions?: { missing: number | null; inProgress: number | null };
  /** `fix` says, in plain words, which settings to add when a requirement is missing. */
  configurationPresence: Array<{ requirement: string; present: boolean; fix?: string }>;
  capabilities: { followGatedCampaigns: "enabled" | "disabled" };
  reconciliation: { expiredDeliveryClaims: number | null };
  rateLimits: AdminProbe;
};
