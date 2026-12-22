import "server-only";

import type { AdminAuditPhase } from "@prisma/client";

import type { Health } from "@/src/lib/health";
import { prisma } from "@/src/lib/prisma";
import { getWebhookQueueCounts, type WebhookQueueCounts } from "@/src/lib/queue";
import { onePerAction } from "./audit/one-per-action";
import { serviceProblems } from "./system/problems";
import { getAdminSystemService } from "./system/service";
import type { AdminProbe, AdminSystemSnapshot } from "./system/types";

type ServiceState = Health["dependencies"]["database"] | "degraded" | "unknown";
type IntegrationState = Health["integrations"]["instagram"];

export type AdminOverviewCounts = {
  workspaces: { active: number; suspended: number };
  users: { active: number };
  connections: { instagram: number; facebook: number };
  automations: { active: number };
};

export type AdminOverviewFailure = {
  id: string;
  workspaceId: string;
  automationId: string;
  reason: string | null;
  createdAt: Date;
};

export type AdminOverviewAuditEvent = {
  id: string;
  requestId: string;
  phase: AdminAuditPhase | "ATTEMPT" | "SUCCESS" | "FAILURE";
  action: string;
  targetType: string;
  targetId: string;
  workspaceId: string | null;
  actorEmail: string;
  reason: string;
  errorCode: string | null;
  createdAt: Date;
};

export type AdminOverviewSources = {
  loadCounts: () => Promise<AdminOverviewCounts>;
  /** The same snapshot Service health shows, so the two pages never disagree. */
  loadSystem: () => Promise<AdminSystemSnapshot>;
  loadQueue: () => Promise<WebhookQueueCounts>;
  loadFailures: () => Promise<AdminOverviewFailure[]>;
  loadAuditEvents: () => Promise<AdminOverviewAuditEvent[]>;
  /** Workspace display names for the activity feed; optional so a lookup failure never blanks the page. */
  loadWorkspaceNames?: (ids: string[]) => Promise<Map<string, string>>;
};

export type AdminOperatorTapeItem = {
  id: string;
  kind: "failure" | "audit";
  at: string;
  title: string;
  detail: string;
  status: "attempt" | "success" | "failed";
  workspaceId: string | null;
  /** Human name of workspaceId when it could be resolved. */
  workspaceName: string | null;
  /** Owner email for audit events; null for system-generated failures. */
  actor: string | null;
  targetId: string;
};

export type AdminOverviewDTO = AdminOverviewCounts & {
  generatedAt: string;
  health: {
    status: Health["status"];
    /** Titles of everything Service health lists as needing the owner. */
    problems: string[];
    release: string | null;
    database: ServiceState;
    redis: ServiceState;
    worker: ServiceState;
    instagram: IntegrationState;
    facebook: IntegrationState;
  };
  queue: WebhookQueueCounts;
  operatorTape: AdminOperatorTapeItem[];
};

const TAPE_LIMIT = 20;
const DETAIL_LIMIT = 500;

function safeDetail(value: string | null | undefined, fallback: string): string {
  return (value?.trim() || fallback).slice(0, DETAIL_LIMIT);
}

function auditStatus(phase: AdminOverviewAuditEvent["phase"]): AdminOperatorTapeItem["status"] {
  if (phase === "SUCCESS") return "success";
  if (phase === "FAILURE") return "failed";
  return "attempt";
}

function serviceState(probe: AdminProbe): ServiceState {
  if (probe.state === "healthy") return "ok";
  if (probe.state === "unavailable") return probe.detail === "Not configured" ? "not_configured" : "error";
  return probe.state;
}

export async function loadAdminOverview(sources: AdminOverviewSources = productionSources): Promise<AdminOverviewDTO> {
  const [counts, system, queue, failures, auditEvents] = await Promise.all([
    sources.loadCounts(),
    sources.loadSystem(),
    sources.loadQueue(),
    sources.loadFailures(),
    sources.loadAuditEvents(),
  ]);

  const operatorTape: AdminOperatorTapeItem[] = [
    ...failures.map((failure): AdminOperatorTapeItem => ({
      id: `failure-${failure.id}`,
      kind: "failure",
      at: failure.createdAt.toISOString(),
      title: "Automation delivery failed",
      detail: failure.reason && /^[A-Z][A-Z0-9_]{1,79}$/.test(failure.reason) ? failure.reason : "Delivery failed. Inspect the delivery record for its result code.",
      status: "failed",
      workspaceId: failure.workspaceId,
      workspaceName: null,
      actor: null,
      targetId: failure.automationId,
    })),
    ...onePerAction(auditEvents).map((event): AdminOperatorTapeItem => ({
      id: `audit-${event.id}`,
      kind: "audit",
      at: event.createdAt.toISOString(),
      title: event.action,
      detail: safeDetail(event.errorCode ? `${event.reason} · ${event.errorCode}` : event.reason, "Operator action"),
      status: auditStatus(event.phase),
      workspaceId: event.workspaceId,
      workspaceName: null,
      actor: event.actorEmail,
      targetId: event.targetId,
    })),
  ]
    .sort((left, right) => right.at.localeCompare(left.at))
    .slice(0, TAPE_LIMIT);

  const workspaceIds = [...new Set(operatorTape.flatMap((item) => item.workspaceId ? [item.workspaceId] : []))];
  const names = workspaceIds.length && sources.loadWorkspaceNames
    ? await sources.loadWorkspaceNames(workspaceIds).catch(() => new Map<string, string>())
    : new Map<string, string>();
  for (const item of operatorTape) item.workspaceName = item.workspaceId ? names.get(item.workspaceId) ?? null : null;

  const problems = serviceProblems(system).map((problem) => problem.title);
  const integration = (requirement: string): IntegrationState =>
    system.configurationPresence.find((item) => item.requirement === requirement)?.present ? "configured" : "not_configured";
  return {
    generatedAt: new Date().toISOString(),
    ...counts,
    health: {
      status: problems.length || system.overall !== "healthy" ? "degraded" : "ok",
      problems,
      release: system.release,
      database: serviceState(system.database),
      redis: serviceState(system.redis),
      worker: serviceState(system.worker),
      instagram: integration("Instagram app"),
      facebook: integration("Facebook app"),
    },
    queue,
    operatorTape,
  };
}

const productionSources: AdminOverviewSources = {
  async loadCounts() {
    // Nothing in a suspended workspace runs, so nothing in it counts as live.
    const workspace = { status: "ACTIVE" } as const;
    const [activeWorkspaces, suspendedWorkspaces, users, instagram, facebook, activeAutomations] = await Promise.all([
      prisma.workspace.count({ where: workspace }),
      prisma.workspace.count({ where: { status: { in: ["SUSPENDED", "DELETION_PENDING"] } } }),
      prisma.$queryRaw<Array<{ count: bigint }>>`SELECT COUNT(DISTINCT member."userId") AS "count" FROM "WorkspaceMember" member LEFT JOIN "PlatformUserControl" control ON control."userId" = member."userId" WHERE member."userId" IS NOT NULL AND (control."status" IS NULL OR control."status" = 'ACTIVE')`,
      prisma.instagramConnection.count({ where: { status: "CONNECTED", workspace } }),
      prisma.facebookPageConnection.count({ where: { status: "CONNECTED", workspace } }),
      prisma.automation.count({ where: { status: "ACTIVE", workspace } }),
    ]);
    return {
      workspaces: { active: activeWorkspaces, suspended: suspendedWorkspaces },
      users: { active: Number(users[0]?.count ?? 0) },
      connections: { instagram, facebook },
      automations: { active: activeAutomations },
    };
  },
  loadSystem: () => getAdminSystemService().snapshot(),
  async loadWorkspaceNames(ids) {
    const rows = await prisma.workspace.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    return new Map(rows.map((row) => [row.id, row.name]));
  },
  loadQueue: getWebhookQueueCounts,
  loadFailures: () => prisma.automationExecution.findMany({
    where: { status: "FAILED" },
    orderBy: { createdAt: "desc" },
    take: TAPE_LIMIT,
    select: { id: true, workspaceId: true, automationId: true, reason: true, createdAt: true },
  }),
  loadAuditEvents: () => prisma.adminAuditEvent.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    // Two rows per action (see onePerAction).
    take: TAPE_LIMIT * 2,
    select: {
      id: true,
      requestId: true,
      phase: true,
      action: true,
      targetType: true,
      targetId: true,
      workspaceId: true,
      actorEmail: true,
      reason: true,
      errorCode: true,
      createdAt: true,
    },
  }),
};
