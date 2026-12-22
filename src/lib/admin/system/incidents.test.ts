import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { evaluateSystemIncidents, reconcileSystemIncidents, unansweredChecks, unobservedIncidentFingerprints } = await import("./incidents");

const healthySnapshot = {
  overall: "healthy" as const,
  generatedAt: "2026-09-05T06:00:00.000Z",
  release: "abc123",
  web: { state: "healthy" as const },
  database: { state: "healthy" as const },
  redis: { state: "healthy" as const },
  worker: { state: "healthy" as const },
  queues: [],
  stuckClaims: 0,
  webhookThroughput: { lastHour: 12 },
  deletionJobs: { queued: 0, running: 0, failed: 0 },
  billing: { configured: true, failedWebhooksLastHour: 0, driftedSubscriptions: 0 },
  configurationPresence: [],
  capabilities: { followGatedCampaigns: "enabled" as const },
  reconciliation: { expiredDeliveryClaims: 0 },
  rateLimits: { state: "healthy" as const },
  incidents: [],
};

describe("system incident evaluation", () => {
  it("opens critical component and billing failures without leaking probe detail", () => {
    const result = evaluateSystemIncidents({
      ...healthySnapshot,
      database: { state: "unavailable" as const, detail: "postgresql://secret@db" },
      billing: { configured: false, failedWebhooksLastHour: 2, driftedSubscriptions: 0 },
    }, new Date("2026-09-05T06:00:30.000Z"));

    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ fingerprint: "component:database", severity: "CRITICAL" }),
      expect.objectContaining({ fingerprint: "billing:configuration", severity: "CRITICAL" }),
      expect.objectContaining({ fingerprint: "billing:webhooks:failed", severity: "CRITICAL" }),
    ]));
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("uses warning and critical queue thresholds deterministically", () => {
    const warning = evaluateSystemIncidents({
      ...healthySnapshot,
      queues: [{ name: "webhooks", configured: true, paused: false, waiting: 120, active: 1, delayed: 0, completed: 20, failed: 900, failedLastHour: 5, completedLastHour: 20, oldestWaitingAgeMs: 11 * 60_000, lastFailedCode: "provider_error" }],
    }, new Date("2026-09-05T06:00:30.000Z"));
    expect(warning).toEqual(expect.arrayContaining([
      expect.objectContaining({ fingerprint: "queue:webhooks:backlog", severity: "WARNING" }),
      expect.objectContaining({ fingerprint: "queue:webhooks:failed", severity: "WARNING" }),
    ]));

    const critical = evaluateSystemIncidents({
      ...healthySnapshot,
      queues: [{ name: "webhooks", configured: true, paused: false, waiting: 500, active: 1, delayed: 0, completed: 20, failed: 25, failedLastHour: 25, completedLastHour: 20, oldestWaitingAgeMs: 31 * 60_000, lastFailedCode: null }],
    }, new Date("2026-09-05T06:00:30.000Z"));
    expect(critical).toEqual(expect.arrayContaining([
      expect.objectContaining({ fingerprint: "queue:webhooks:backlog", severity: "CRITICAL" }),
      expect.objectContaining({ fingerprint: "queue:webhooks:failed", severity: "CRITICAL" }),
    ]));
  });

  it("reports confirmation and password emails that did not go out, and worse when it is not one unlucky person", () => {
    const at = new Date("2026-09-05T06:00:30.000Z");
    expect(evaluateSystemIncidents({ ...healthySnapshot, authEmails: { lastHour: 0, latest: null } }, at)).toEqual([]);
    expect(evaluateSystemIncidents({ ...healthySnapshot, authEmails: { lastHour: 1, latest: "confirmation: over_email_send_rate_limit" } }, at)).toEqual([{
      fingerprint: "auth:emails", source: "auth", severity: "WARNING", title: "Sign-in emails are not going out",
      detail: "1 confirmation or password email was not sent in the last hour (last one: confirmation: over_email_send_rate_limit). Check the email settings and limits of Supabase Auth.",
    }]);
    expect(evaluateSystemIncidents({ ...healthySnapshot, authEmails: { lastHour: 5, latest: null } }, at)).toEqual([expect.objectContaining({ fingerprint: "auth:emails", severity: "CRITICAL" })]);
    // Not knowing is not the same as recovered.
    expect(evaluateSystemIncidents({ ...healthySnapshot, authEmails: null }, at)).toEqual([]);
    expect(unobservedIncidentFingerprints({ ...healthySnapshot, authEmails: null }).has("auth:emails")).toBe(true);
    expect(unobservedIncidentFingerprints({ ...healthySnapshot, authEmails: { lastHour: 0, latest: null } }).has("auth:emails")).toBe(false);
  });

  it("raises data deletion requests from Meta that have been open for more than a day", () => {
    const at = new Date("2026-09-05T06:00:30.000Z");
    expect(evaluateSystemIncidents({ ...healthySnapshot, overdueDataDeletions: 2 }, at))
      .toEqual([expect.objectContaining({ fingerprint: "deletions:meta:overdue", severity: "CRITICAL", detail: expect.stringContaining("2 requests from Meta have been open") })]);
    expect(evaluateSystemIncidents({ ...healthySnapshot, overdueDataDeletions: 0 }, at)).toEqual([]);
    // Unknown is not the same as none: an open incident must survive a failed probe.
    expect(unobservedIncidentFingerprints({ ...healthySnapshot, overdueDataDeletions: null })).toContain("deletions:meta:overdue");
  });

  it("keeps an unmatched Meta callback open for a week after the last one", () => {
    const incident = (lastSeenAt: string, status = "OPEN") => ({ source: "meta:callbacks", status, lastSeenAt });
    const kept = (incidents: ReturnType<typeof incident>[]) => unobservedIncidentFingerprints({ ...healthySnapshot, incidents }).has("meta:callbacks:unmatched");
    expect(kept([incident("2026-09-01T06:00:00.000Z")])).toBe(true);
    expect(kept([incident("2026-08-28T05:00:00.000Z")])).toBe(false);
    expect(kept([])).toBe(false);
    expect(unobservedIncidentFingerprints({ ...healthySnapshot, operationalDataAvailable: false })).toContain("meta:callbacks:unmatched");
  });

  it("flags a stale snapshot but leaves a healthy fresh snapshot empty", () => {
    expect(evaluateSystemIncidents(healthySnapshot, new Date("2026-09-05T06:00:30.000Z"))).toEqual([]);
    expect(evaluateSystemIncidents(healthySnapshot, new Date("2026-09-05T06:01:01.000Z")))
      .toContainEqual(expect.objectContaining({ fingerprint: "system:snapshot:stale", severity: "WARNING" }));
  });
});

const queue = { name: "webhooks", configured: true, paused: false as boolean | null, waiting: 0, active: 0, delayed: 0, completed: 0, failed: 0, failedLastHour: 0, completedLastHour: 0, oldestWaitingAgeMs: null as number | null, lastFailedCode: null };
const NOW = new Date("2026-09-05T06:00:30.000Z");
const found = (snapshot: Parameters<typeof evaluateSystemIncidents>[0], missed?: Map<string, number>) =>
  evaluateSystemIncidents(snapshot, NOW, missed).map((incident) => `${incident.severity} ${incident.fingerprint}`);

describe("failed jobs", () => {
  const failing = (failed: number, failedLastHour: number, completedLastHour: number) => found({ ...healthySnapshot, queues: [{ ...queue, failed, failedLastHour, completedLastHour }] });

  it("looks at the last hour, never at the number kept", () => {
    expect(failing(5_000, 0, 40)).toEqual([]);
    expect(failing(5_000, 4, 40)).toEqual([]);
    expect(failing(5, 5, 40)).toEqual(["WARNING queue:webhooks:failed"]);
    expect(failing(5_000, 25, 40)).toEqual(["CRITICAL queue:webhooks:failed"]);
  });

  it("is critical much sooner when nothing gets through at all", () => {
    expect(failing(2, 2, 0)).toEqual([]);
    expect(failing(3, 3, 0)).toEqual(["CRITICAL queue:webhooks:failed"]);
    expect(failing(3, 3, 1)).toEqual([]);
    const [incident] = evaluateSystemIncidents({ ...healthySnapshot, queues: [{ ...queue, failed: 3, failedLastHour: 3 }] }, NOW);
    expect(incident.detail).toBe("3 jobs failed in the last hour, and none succeeded.");
  });
});

describe("one incident per problem", () => {
  it("keeps one incident for a part that gets worse", () => {
    expect(found({ ...healthySnapshot, worker: { state: "degraded" } })).toEqual(["WARNING component:worker"]);
    expect(found({ ...healthySnapshot, worker: { state: "unavailable" } })).toEqual(["CRITICAL component:worker"]);
  });

  it("reports Redis, not everything that is read through it", () => {
    const snapshot = {
      ...healthySnapshot, web: { state: "degraded" as const }, redis: { state: "unavailable" as const }, worker: { state: "unknown" as const },
      queues: [{ ...queue, paused: null }], rateLimits: { state: "unavailable" as const },
    };
    expect(found(snapshot)).toEqual(["CRITICAL component:redis"]);
    // Nobody can say how the rest is doing, so nothing already open is closed.
    expect(unobservedIncidentFingerprints(snapshot)).toEqual(new Set([
      "component:worker", "component:web", "queue:webhooks:unavailable", "queue:webhooks:paused", "queue:webhooks:backlog", "queue:webhooks:failed",
    ]));
  });

  it("counts jobs that pile up in a paused queue as the pause getting worse", () => {
    const paused = { ...queue, paused: true, waiting: 3 };
    expect(found({ ...healthySnapshot, queues: [paused] })).toEqual(["WARNING queue:webhooks:paused"]);
    const longPaused = { ...paused, waiting: 40, oldestWaitingAgeMs: 45 * 60_000 };
    const [incident] = evaluateSystemIncidents({ ...healthySnapshot, queues: [longPaused] }, NOW);
    expect(incident).toMatchObject({ severity: "CRITICAL", fingerprint: "queue:webhooks:paused", detail: "Queue processing is paused. 40 jobs are waiting, one for 45 minutes." });
    expect(unobservedIncidentFingerprints({ ...healthySnapshot, queues: [longPaused] })).toEqual(new Set(["queue:webhooks:backlog"]));
  });
});

describe("a check that gives no answer", () => {
  const unanswered = { ...healthySnapshot, web: { state: "unknown" as const }, database: { state: "unknown" as const } };

  it("opens nothing at first and closes nothing", () => {
    expect(found(unanswered)).toEqual([]);
    expect(found(unanswered, new Map([["component:database", 2]]))).toEqual([]);
    expect(unobservedIncidentFingerprints(unanswered)).toEqual(new Set(["component:web", "component:database"]));
  });

  it("becomes a warning when it keeps happening, under the same name as an outage", () => {
    const [incident, ...others] = evaluateSystemIncidents(unanswered, NOW, new Map([["component:database", 3]]));
    expect(others).toEqual([]);
    expect(incident).toMatchObject({ severity: "WARNING", fingerprint: "component:database", title: "Database could not be checked", detail: "It gave no answer in time in the last 3 checks." });
  });

  it("covers a queue and the counts too, but only while Redis and the database themselves answer", () => {
    const silentQueue = { ...healthySnapshot, queues: [{ ...queue, paused: null }], operationalDataAvailable: false };
    expect(unansweredChecks(silentQueue)).toEqual(["queue:webhooks", "system:counts"]);
    expect(found(silentQueue, new Map([["queue:webhooks", 3], ["system:counts", 3]]))).toEqual(["WARNING queue:webhooks:unavailable", "WARNING system:counts"]);
    expect(unansweredChecks({ ...silentQueue, redis: { state: "unavailable" }, database: { state: "unavailable" } })).toEqual([]);
  });
});

describe("admin actions with no result in the audit log", () => {
  it("opens a warning, and waits while an action may still be running", () => {
    expect(found({ ...healthySnapshot, unrecordedActions: { missing: 2, inProgress: 0 } })).toEqual(["WARNING audit:unrecorded"]);
    expect(found({ ...healthySnapshot, unrecordedActions: { missing: 0, inProgress: 1 } })).toEqual([]);
    expect(unobservedIncidentFingerprints({ ...healthySnapshot, unrecordedActions: { missing: 0, inProgress: 1 } })).toEqual(new Set(["audit:unrecorded"]));
    expect(unobservedIncidentFingerprints({ ...healthySnapshot, unrecordedActions: { missing: 0, inProgress: 0 } })).toEqual(new Set());
  });
});

describe("system incident lifecycle", () => {
  it("opens, refreshes, escalates, and resolves active fingerprints", async () => {
    const repository = {
      listActive: vi.fn().mockResolvedValue([
        { id: "i_existing", fingerprint: "queue:webhooks:backlog", severity: "WARNING", status: "OPEN" },
        { id: "i_recovered", fingerprint: "component:redis", severity: "CRITICAL", status: "OPEN" },
      ]),
      open: vi.fn().mockImplementation(async (candidate) => ({ id: "i_new", ...candidate, status: "OPEN" })),
      refresh: vi.fn().mockImplementation(async (id, candidate) => ({ id, ...candidate, status: "OPEN" })),
      resolve: vi.fn().mockImplementation(async (id) => ({ id, status: "RESOLVED" })),
    };

    const events = await reconcileSystemIncidents([
      { fingerprint: "queue:webhooks:backlog", source: "queue:webhooks", title: "Webhook queue backlog", detail: "500 waiting", severity: "CRITICAL" },
      { fingerprint: "billing:configuration", source: "billing", title: "Razorpay is not configured", detail: "Required values are missing", severity: "CRITICAL" },
    ], repository, new Date("2026-09-05T06:02:00.000Z"));

    expect(events.map((event) => event.kind)).toEqual(["ESCALATED", "OPENED", "RESOLVED"]);
    expect(repository.refresh).toHaveBeenCalledWith("i_existing", expect.objectContaining({ severity: "CRITICAL" }), expect.any(Date), true);
    expect(repository.open).toHaveBeenCalledTimes(1);
    expect(repository.resolve).toHaveBeenCalledWith("i_recovered", expect.any(Date));
  });
});

it("preserves existing metric incidents while probes are unavailable and resolves them after an observed recovery", async () => {
  const repository = {
    listActive: vi.fn().mockResolvedValue([{ id: "backlog", fingerprint: "queue:webhooks:backlog", severity: "WARNING", status: "OPEN" }, { id: "claims", fingerprint: "deliveries:expired-claims", severity: "WARNING", status: "OPEN" }]),
    open: vi.fn(), refresh: vi.fn(), resolve: vi.fn().mockImplementation(async (id) => ({ id })),
  };
  const snapshot = { ...healthySnapshot, stuckClaims: null, queues: [{ name: "webhooks", configured: true, paused: null, waiting: 0, failed: 0, oldestWaitingAgeMs: null }] };
  await reconcileSystemIncidents([], repository as never, new Date(), unobservedIncidentFingerprints(snapshot));
  expect(repository.resolve).not.toHaveBeenCalled();
  await reconcileSystemIncidents([], repository as never, new Date(), unobservedIncidentFingerprints(healthySnapshot));
  expect(repository.resolve).toHaveBeenCalledTimes(2);
});
