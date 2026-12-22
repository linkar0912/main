import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { loadAdminOverview, type AdminOverviewSources } from "./overview";
import type { AdminSystemSnapshot } from "./system/types";

const NOW = new Date("2026-08-31T10:00:00.000Z");

const healthy = { state: "healthy" } as const;
const system: AdminSystemSnapshot = {
  overall: "healthy", generatedAt: NOW.toISOString(), release: "e4afaee",
  web: healthy, database: healthy, redis: healthy, worker: healthy, rateLimits: healthy, queues: [],
  stuckClaims: 0, webhookThroughput: { lastHour: 0 }, deletionJobs: { queued: 0, running: 0, failed: 0 },
  billing: { configured: true, failedWebhooksLastHour: 0, driftedSubscriptions: 0 }, incidents: [], operationalDataAvailable: true,
  configurationPresence: [{ requirement: "Instagram app", present: true }, { requirement: "Facebook app", present: true }],
  capabilities: { followGatedCampaigns: "enabled" }, reconciliation: { expiredDeliveryClaims: 0 },
};

function sources(overrides: Partial<AdminOverviewSources> = {}): AdminOverviewSources {
  return {
    loadCounts: async () => ({
      workspaces: { active: 2, suspended: 1 },
      users: { active: 4 },
      connections: { instagram: 3, facebook: 2 },
      automations: { active: 7 },
    }),
    loadSystem: async () => system,
    loadQueue: async () => ({ state: "ok", waiting: 2, active: 1, delayed: 3, failed: 4 }),
    loadFailures: async () => Array.from({ length: 14 }, (_, index) => ({
      id: `failure-${index}`,
      workspaceId: "workspace-1",
      automationId: "automation-1",
      reason: `Provider rejected message ${index}`,
      createdAt: new Date(NOW.getTime() - index * 60_000),
    })),
    loadAuditEvents: async () => Array.from({ length: 14 }, (_, index) => ({
      id: `audit-${index}`,
      requestId: `request-${index}`,
      phase: index % 2 === 0 ? "SUCCESS" : "FAILURE",
      action: "workspace.inspect",
      targetType: "workspace",
      targetId: "workspace-1",
      workspaceId: "workspace-1",
      actorEmail: "owner@linkar.in",
      reason: "Operational review",
      errorCode: index % 2 === 0 ? null : "inspection_failed",
      createdAt: new Date(NOW.getTime() - index * 60_000 - 30_000),
    })),
    ...overrides,
  };
}

describe("loadAdminOverview", () => {
  it("returns bounded operational totals without secret-bearing fields", async () => {
    const dto = await loadAdminOverview(sources());

    expect(dto).toMatchObject({
      workspaces: { active: 2, suspended: 1 },
      users: { active: 4 },
      health: { status: "ok", problems: [], release: "e4afaee", database: "ok", redis: "ok", worker: "ok", instagram: "configured", facebook: "configured" },
      queue: { state: "ok", failed: 4 },
    });
    expect(dto.operatorTape).toHaveLength(20);
    expect(dto.operatorTape[0]).toMatchObject({ id: "failure-failure-0", kind: "failure" });
    expect(JSON.stringify(dto)).not.toMatch(/accessToken|refreshToken|password|clientSecret/i);
  });

  it("normalizes long provider errors and reports empty operational history", async () => {
    const dto = await loadAdminOverview(sources({
      loadFailures: async () => [{
        id: "failure-long",
        workspaceId: "workspace-1",
        automationId: "automation-1",
        reason: "x".repeat(2_000),
        createdAt: NOW,
      }],
      loadAuditEvents: async () => [],
    }));

    expect(dto.operatorTape[0].detail).toBe("Delivery failed. Inspect the delivery record for its result code.");
  });

  it("names workspaces and actors in the activity feed, and survives a failed name lookup", async () => {
    const named = await loadAdminOverview(sources({ loadWorkspaceNames: async () => new Map([["workspace-1", "Acme Studio"]]) }));
    expect(named.operatorTape.every((item) => item.workspaceName === "Acme Studio")).toBe(true);
    expect(named.operatorTape.find((item) => item.kind === "audit")?.actor).toBe("owner@linkar.in");
    expect(named.operatorTape.find((item) => item.kind === "failure")?.actor).toBeNull();

    const unnamed = await loadAdminOverview(sources({ loadWorkspaceNames: async () => { throw new Error("db down"); } }));
    expect(unnamed.operatorTape.every((item) => item.workspaceName === null)).toBe(true);
  });

  it("says what Service health says: a stopped worker, a paused queue and an open incident all count", async () => {
    const dto = await loadAdminOverview(sources({
      loadSystem: async () => ({
        ...system,
        overall: "degraded",
        worker: { state: "degraded", detail: "No heartbeat" },
        queues: [{ name: "bulk", configured: true, paused: true, waiting: 0, active: 0, delayed: 0, completed: 0, failed: 0, failedLastHour: 0, completedLastHour: 0, oldestWaitingAgeMs: null, lastFailedCode: null }],
        incidents: [{ id: "i", fingerprint: "queue:webhooks:failed", severity: "CRITICAL", status: "OPEN", source: "queue:webhooks", title: "webhooks queue failures", detail: "900 jobs failed in the last hour.", firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), resolvedAt: null, occurrenceCount: 1 }],
      }),
    }));
    expect(dto.health).toMatchObject({ status: "degraded", worker: "degraded", problems: ["webhooks queue failures", "Background worker needs attention", "Bulk sends queue is paused"] });
  });

  it("keeps a part that gave no answer apart from one that is down or not set up", async () => {
    const dto = await loadAdminOverview(sources({
      loadSystem: async () => ({ ...system, overall: "degraded", database: { state: "unknown" }, redis: { state: "unavailable", detail: "Not configured" }, worker: { state: "unavailable", detail: "Probe failed" } }),
    }));
    expect(dto.health).toMatchObject({ database: "unknown", redis: "not_configured", worker: "error" });
  });

  it("shows one line per admin action: its result, or Started while there is none", async () => {
    const event = (requestId: string, phase: "ATTEMPT" | "SUCCESS" | "FAILURE", seconds: number) => ({
      id: `${requestId}-${phase}`, requestId, phase, action: "workspace.suspend", targetType: "workspace", targetId: "w", workspaceId: null,
      actorEmail: "owner@linkar.in", reason: "Spam reports", errorCode: null, createdAt: new Date(NOW.getTime() - seconds * 1_000),
    });
    const dto = await loadAdminOverview(sources({
      loadFailures: async () => [],
      loadAuditEvents: async () => [event("c", "ATTEMPT", 1), event("b", "FAILURE", 2), event("b", "ATTEMPT", 3), event("a", "SUCCESS", 4), event("a", "ATTEMPT", 5)],
    }));
    expect(dto.operatorTape.map((item) => [item.id, item.status])).toEqual([["audit-c-ATTEMPT", "attempt"], ["audit-b-FAILURE", "failed"], ["audit-a-SUCCESS", "success"]]);
  });
});
