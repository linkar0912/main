import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { dispatchPendingIncidentAlerts, incidentAlertDue } = await import("./alerts");

describe("incident alert dispatch", () => {
  it("emails every owner once and marks an active incident notified", async () => {
    const send = vi.fn().mockResolvedValue({ delivered: true, id: "email_1" });
    const repository = {
      listPending: vi.fn().mockResolvedValue([{
        id: "i_1", status: "OPEN", severity: "CRITICAL", title: "Database unavailable",
        detail: "The bounded health probe did not succeed.", source: "component:database",
        firstSeenAt: new Date("2026-09-05T06:00:00Z"), resolvedAt: null,
      }]),
      markNotificationSent: vi.fn().mockResolvedValue(undefined),
      markRecoverySent: vi.fn().mockResolvedValue(undefined),
    };

    await expect(dispatchPendingIncidentAlerts({
      recipients: ["owner@linkar.in", "ops@linkar.in"], repository, send,
      now: new Date("2026-09-05T06:05:00Z"), adminUrl: "https://admin.linkar.in",
    })).resolves.toEqual({ attempted: 1, delivered: 1 });

    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      subject: "[Linkar critical] Database unavailable",
      idempotencyKey: "incident:i_1:open:critical:owner@linkar.in",
    }));
    expect(repository.markNotificationSent).toHaveBeenCalledWith("i_1", expect.any(Date), "CRITICAL");
  });

  it("keeps an incident pending unless every recipient receives the alert", async () => {
    const repository = {
      listPending: vi.fn().mockResolvedValue([{
        id: "i_2", status: "RESOLVED", severity: "WARNING", title: "Queue paused",
        detail: "Queue processing is paused.", source: "queue:webhooks",
        firstSeenAt: new Date("2026-09-05T06:00:00Z"), resolvedAt: new Date("2026-09-05T06:03:00Z"),
        notificationSentAt: new Date("2026-09-05T06:00:10Z"), notifiedSeverity: "WARNING", recoverySentAt: null,
      }]),
      markNotificationSent: vi.fn(),
      markRecoverySent: vi.fn(),
    };
    const send = vi.fn()
      .mockResolvedValueOnce({ delivered: true, id: "email_1" })
      .mockResolvedValueOnce({ delivered: false, reason: "provider_error" });

    await dispatchPendingIncidentAlerts({
      recipients: ["owner@linkar.in", "ops@linkar.in"], repository, send,
      now: new Date("2026-09-05T06:05:00Z"), adminUrl: "https://admin.linkar.in",
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(repository.markRecoverySent).not.toHaveBeenCalled();
  });

  it("sends a second critical email under its own key, so the mail service does not drop it as a repeat", async () => {
    const repository = {
      listPending: vi.fn().mockResolvedValue([{
        id: "i_3", status: "OPEN", severity: "CRITICAL", title: "webhooks queue backlog", detail: "500 jobs are waiting.", source: "queue:webhooks",
        firstSeenAt: new Date("2026-09-05T06:00:00Z"), resolvedAt: null, notificationSentAt: new Date("2026-09-05T06:05:00Z"),
        notifiedSeverity: "WARNING", escalatedAt: new Date("2026-09-05T07:00:00Z"),
      }]),
      markNotificationSent: vi.fn(), markRecoverySent: vi.fn(),
    };
    const send = vi.fn().mockResolvedValue({ delivered: true });
    await dispatchPendingIncidentAlerts({ recipients: ["owner@linkar.in"], repository, send, now: new Date("2026-09-05T07:00:05Z"), adminUrl: "https://admin.linkar.in" });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: `incident:i_3:open:critical:${Date.parse("2026-09-05T07:00:00Z")}:owner@linkar.in` }));
  });
});

describe("which incidents are worth an email", () => {
  const now = new Date("2026-09-05T12:00:00Z");
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
  const incident = { id: "i", status: "OPEN" as const, severity: "WARNING" as const, source: "queue:webhooks", title: "t", detail: "d", firstSeenAt: hoursAgo(1), resolvedAt: null, notificationSentAt: null, notifiedSeverity: null, escalatedAt: null, recoverySentAt: null };
  const resolved = { ...incident, status: "RESOLVED" as const, resolvedAt: hoursAgo(0.5) };

  it("announces a recovery only to people who were told about the problem", () => {
    expect(incidentAlertDue(resolved, now)).toBe(false);
    expect(incidentAlertDue({ ...resolved, notificationSentAt: hoursAgo(1) }, now)).toBe(true);
    expect(incidentAlertDue({ ...resolved, notificationSentAt: hoursAgo(1), recoverySentAt: hoursAgo(0.4) }, now)).toBe(false);
  });

  it("leaves out what was already old when alerts were switched on", () => {
    expect(incidentAlertDue(incident, now)).toBe(true);
    expect(incidentAlertDue({ ...incident, firstSeenAt: hoursAgo(25) }, now)).toBe(false);
    // Old, but it got worse today.
    expect(incidentAlertDue({ ...incident, severity: "CRITICAL", firstSeenAt: hoursAgo(25), escalatedAt: hoursAgo(2) }, now)).toBe(true);
  });

  it("writes again when a warning turns critical, and not each time it goes back and forth", () => {
    const told = { ...incident, notificationSentAt: hoursAgo(1), notifiedSeverity: "WARNING" as const };
    expect(incidentAlertDue(told, now)).toBe(false);
    expect(incidentAlertDue({ ...told, severity: "CRITICAL", escalatedAt: hoursAgo(0.1) }, now)).toBe(true);
    const toldCritical = { ...told, severity: "CRITICAL" as const, notifiedSeverity: "CRITICAL" as const, escalatedAt: hoursAgo(0.1) };
    expect(incidentAlertDue(toldCritical, now)).toBe(false);
    expect(incidentAlertDue({ ...toldCritical, firstSeenAt: hoursAgo(30), notificationSentAt: hoursAgo(7) }, now)).toBe(true);
  });
});
