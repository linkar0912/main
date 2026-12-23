import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testDatabaseUrl } from "@/src/test/postgres";
import type { AdminQueueSnapshot } from "@/src/lib/queue";

vi.mock("server-only", () => ({}));
// Counted in Redis, which is not there: every check would wait for it.
vi.mock("@/src/lib/auth/auth-email-failures", () => ({ authEmailFailures: async () => ({ lastHour: 0, latest: null }) }));

const url = testDatabaseUrl();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// Alerts are decided from what the database remembers between two checks, so
// the whole chain runs here: snapshot, incidents, emails. No other test file
// touches the incident table.
describe.skipIf(!url)("alerts on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { dispatchPendingIncidentAlerts, prismaIncidentAlertRepository } = await import("./alerts");
  const { evaluateSystemIncidents, prismaIncidentRepository, reconcileSystemIncidents } = await import("./incidents");
  const { createSystemMonitor } = await import("./monitor");
  const { createAdminSystemService } = await import("./service");

  const healthy = { status: "ok", release: "r", dependencies: { database: "ok", redis: "ok" }, integrations: { instagram: "configured", facebook: "configured" }, capabilities: { followGatedCampaigns: "enabled" } };
  const noAuthEmails = async () => ({ lastHour: 0, latest: null });
  let clock = new Date();
  let queue: Partial<AdminQueueSnapshot> = {};
  let health: () => Promise<unknown> = async () => healthy;
  let mails: string[] = [];
  let recipients: string[] = [];

  function monitor() {
    const service = createAdminSystemService({
      health: () => health() as never,
      queueSnapshot: async (name) => ({ name, configured: true, paused: false, waiting: 0, active: 0, delayed: 0, completed: 0, failed: 0, failedLastHour: 0, completedLastHour: 40, oldestWaitingAgeMs: null, lastFailedCode: null, ...(name === "webhooks" ? queue : {}) }),
      workerHeartbeat: async () => ({ at: clock.getTime(), release: "r" }),
      authEmails: noAuthEmails,
      // Other tests may be writing to the same database; these counts have tests of their own below.
      operationalData: async () => ({ stuckClaims: 0, webhookLastHour: 0, deletionJobs: { queued: 0, running: 0, failed: 0 }, failedBillingWebhooksLastHour: 0, driftedSubscriptions: 0, unrecordedActions: { missing: 0, inProgress: 0 }, incidents: [] }),
      now: () => clock,
    });
    return createSystemMonitor({
      snapshot: () => service.snapshot(),
      evaluate: evaluateSystemIncidents,
      reconcile: reconcileSystemIncidents,
      dispatch: (now = clock) => dispatchPendingIncidentAlerts({
        recipients, repository: prismaIncidentAlertRepository, now, adminUrl: "https://admin.example.test",
        send: async (email) => { mails.push(email.subject); return { delivered: true }; },
      }),
      now: () => clock,
    });
  }
  /** One check of the monitor, and the emails it sent. */
  async function check(run = monitor(), later = 5 * MINUTE): Promise<string[]> {
    clock = new Date(clock.getTime() + later);
    mails = [];
    await run.run();
    return mails;
  }

  beforeEach(async () => {
    await prisma.adminIncident.deleteMany({});
    clock = new Date();
    queue = {}; health = async () => healthy; recipients = ["owner@example.test"]; mails = [];
    vi.stubEnv("REDIS_URL", "redis://localhost:6379");
    for (const name of ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET", "RAZORPAY_PLAN_CREATOR_MONTHLY_ID", "RAZORPAY_PLAN_CREATOR_ANNUAL_ID", "RAZORPAY_PLAN_GROWTH_MONTHLY_ID", "RAZORPAY_PLAN_GROWTH_ANNUAL_ID", "RAZORPAY_PLAN_AGENCY_MONTHLY_ID", "RAZORPAY_PLAN_AGENCY_ANNUAL_ID"]) vi.stubEnv(name, `${name.toLowerCase()}_test`);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => { await prisma.adminIncident.deleteMany({}); await prisma.$disconnect(); });

  it("still sends an email about an outage after thousands of old failures", async () => {
    queue = { failed: 4_900, failedLastHour: 0 };
    expect(await check()).toEqual([]);
    queue = { failed: 5_000, failedLastHour: 900, completedLastHour: 0 };
    expect(await check()).toEqual(["[Linkar critical] webhooks queue failures"]);
    expect(await check()).toEqual([]);
    // The failures are still kept, but none is recent any more.
    queue = { failed: 5_000, failedLastHour: 0 };
    expect(await check()).toEqual(["[Linkar recovered] webhooks queue failures"]);
    expect(await check()).toEqual([]);
  });

  it("sends nothing about a check that was only slow, and a warning when answers keep failing", async () => {
    const run = monitor();
    health = async () => ({ ...healthy, status: "degraded", dependencies: { database: "error", redis: "ok" }, timedOut: ["database"] });
    expect(await check(run)).toEqual([]);
    expect(await check(run)).toEqual([]);
    expect(await check(run)).toEqual(["[Linkar warning] Database could not be checked"]);
    // It turns out to be down: the same incident, now critical.
    health = async () => ({ ...healthy, status: "degraded", dependencies: { database: "error", redis: "ok" } });
    expect(await check(run)).toEqual(["[Linkar critical] Database unavailable"]);
    health = async () => healthy;
    expect(await check(run)).toEqual(["[Linkar recovered] Database unavailable"]);
    expect(await prisma.adminIncident.count()).toBe(1);
  });

  it("keeps an open incident open while its part gives no answer", async () => {
    queue = { paused: true };
    expect(await check()).toEqual(["[Linkar warning] webhooks queue paused"]);
    queue = { paused: null };
    expect(await check()).toEqual([]);
    expect(await prisma.adminIncident.count({ where: { status: "OPEN" } })).toBe(1);
  });

  it("sends nothing about the past when alert emails are switched on", async () => {
    const old = Array.from({ length: 130 }, (_, index) => ({
      fingerprint: `past:${index}`, source: "queue:webhooks", title: `Past problem ${index}`, detail: "x", severity: "WARNING" as const, status: "RESOLVED" as const,
      firstSeenAt: new Date(clock.getTime() - 60 * 24 * HOUR), lastSeenAt: new Date(clock.getTime() - 59 * 24 * HOUR), resolvedAt: new Date(clock.getTime() - 59 * 24 * HOUR),
    }));
    await prisma.adminIncident.createMany({ data: old });
    // Still open since before anyone could be told.
    recipients = [];
    queue = { paused: true };
    await check();
    clock = new Date(clock.getTime() + 48 * HOUR);
    recipients = ["owner@example.test"];
    expect(await check()).toEqual([]);
    // It ends: nobody was told about it, so nobody is told it recovered.
    queue = {};
    expect(await check()).toEqual([]);
    // From now on alerts work as usual, also for a problem that gets worse.
    queue = { waiting: 150 };
    expect(await check()).toEqual(["[Linkar warning] webhooks queue backlog"]);
    queue = { waiting: 700 };
    expect(await check()).toEqual(["[Linkar critical] webhooks queue backlog"]);
    // Going back and forth sends one more critical email after six hours, not one each time.
    queue = { waiting: 150 }; expect(await check()).toEqual([]);
    queue = { waiting: 700 }; expect(await check()).toEqual([]);
    queue = { waiting: 150 }; expect(await check(monitor(), 6 * HOUR)).toEqual([]);
    queue = { waiting: 700 }; expect(await check()).toEqual(["[Linkar critical] webhooks queue backlog"]);
  });

  it("opens one incident when two things report the same problem at once", async () => {
    const problem = { fingerprint: "audit:unrecorded", source: "audit", title: "t", detail: "d", severity: "WARNING" as const };
    await Promise.all(Array.from({ length: 5 }, () => prismaIncidentRepository.open(problem, clock)));
    const rows = await prisma.adminIncident.findMany({ where: { fingerprint: "audit:unrecorded" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "OPEN", occurrenceCount: 5 });
  });

  it("counts recent payment problems, not abandoned checkouts or old failures", async () => {
    const workspaceIds: string[] = [];
    const service = createAdminSystemService({ health: async () => healthy as never, queueSnapshot: async (name) => ({ name, configured: true, paused: false, waiting: 0, active: 0, delayed: 0, completed: 0, failed: 0, failedLastHour: 0, completedLastHour: 0, oldestWaitingAgeMs: null, lastFailedCode: null }), workerHeartbeat: async () => null, authEmails: noAuthEmails });
    const counted = async () => (await service.snapshot()).billing.driftedSubscriptions ?? Number.NaN;
    const plan = await prisma.planDefinition.findFirstOrThrow({ select: { id: true } });
    const before = await counted();
    const add = async (status: "CREATED" | "PENDING" | "HALTED", ageMs: number, paid = false) => {
      const id = `workspace_${randomUUID()}`;
      workspaceIds.push(id);
      await prisma.workspace.create({ data: { id, name: "Payments", slug: id } });
      await prisma.billingSubscription.create({ data: { id: `sub_${id}`, workspaceId: id, planId: plan.id, providerPlanId: "plan_x", providerStatus: status.toLowerCase(), interval: "MONTHLY", status, checkoutVerifiedAt: paid ? new Date() : null, updatedAt: new Date(Date.now() - ageMs) } });
    };
    try {
      await add("HALTED", 40 * 24 * HOUR); // the card failed 40 days ago
      await add("CREATED", 2 * HOUR); // opened the payment page and left
      expect(await counted()).toBe(before);
      await add("PENDING", 2 * HOUR); // a charge that failed today
      await add("CREATED", 2 * HOUR, true); // paid, but never confirmed
      expect(await counted()).toBe(before + 2);
      const paidCheckout = (ageMs: number, data = {}) => prisma.billingCheckoutAttempt.create({ data: { id: `checkout_${randomUUID()}`, workspaceId: workspaceIds[0], planId: plan.id, interval: "MONTHLY", state: "READY", expiresAt: new Date(), verifiedAt: new Date(Date.now() - ageMs), ...data } });
      await paidCheckout(10 * MINUTE); // the confirmation may still be on its way
      await paidCheckout(2 * HOUR, { settledAt: new Date() }); // confirmed
      expect(await counted()).toBe(before + 2);
      await paidCheckout(2 * HOUR);
      await paidCheckout(2 * HOUR, { failureCode: "not_found" }); // a deletion stopped, because Razorpay does not know it
      expect(await counted()).toBe(before + 4);
    } finally {
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
  });

  it("finds admin actions whose result never reached the audit log", async () => {
    const service = createAdminSystemService({ health: async () => healthy as never, queueSnapshot: async (name) => ({ name, configured: true, paused: false, waiting: 0, active: 0, delayed: 0, completed: 0, failed: 0, failedLastHour: 0, completedLastHour: 0, oldestWaitingAgeMs: null, lastFailedCode: null }), workerHeartbeat: async () => null, authEmails: noAuthEmails });
    const missing = async () => (await service.snapshot()).unrecordedActions?.missing ?? Number.NaN;
    const before = await missing();
    const actor = `owner-${randomUUID()}`;
    const add = (requestId: string, phase: "ATTEMPT" | "SUCCESS" | "FAILURE", ageMs: number) => prisma.adminAuditEvent.create({ data: { id: `audit_${randomUUID()}`, requestId: `${actor}-${requestId}`, phase, actorUserId: actor, actorEmail: "owner@example.test", sessionId: "s", action: "workspace.suspend", targetType: "workspace", targetId: "w", reason: "Test", ipHash: "h", userAgent: "u", createdAt: new Date(Date.now() - ageMs) } });
    await add("done", "ATTEMPT", 10 * MINUTE); await add("done", "SUCCESS", 10 * MINUTE);
    await add("refused", "ATTEMPT", 10 * MINUTE); await add("refused", "FAILURE", 10 * MINUTE);
    await add("last-week", "ATTEMPT", 7 * 24 * HOUR);
    await add("running", "ATTEMPT", 1_000);
    expect(await missing()).toBe(before);
    await add("lost", "ATTEMPT", 10 * MINUTE);
    expect(await missing()).toBe(before + 1);
    expect((await service.snapshot()).unrecordedActions?.inProgress).toBeGreaterThanOrEqual(1);
  });
});
