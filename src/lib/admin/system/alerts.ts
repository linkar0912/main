import "server-only";

import { getServerEnv } from "@/src/lib/env";
import { sendEmail, type OutboundEmail } from "@/src/lib/mailer";
import { prisma } from "@/src/lib/prisma";
import type { IncidentSeverity } from "./incidents";

type PendingIncident = {
  id: string;
  status: "OPEN" | "ACKNOWLEDGED" | "RESOLVED";
  severity: IncidentSeverity;
  source: string;
  title: string;
  detail: string;
  firstSeenAt: Date;
  resolvedAt: Date | null;
  notificationSentAt?: Date | null;
  notifiedSeverity?: IncidentSeverity | null;
  escalatedAt?: Date | null;
  recoverySentAt?: Date | null;
};

export interface IncidentAlertRepository {
  /** Every open incident, and the ones that ended after an alert was sent for them. */
  listPending(): Promise<PendingIncident[]>;
  markNotificationSent(id: string, now: Date, severity: IncidentSeverity): Promise<unknown>;
  markRecoverySent(id: string, now: Date): Promise<unknown>;
}

export const prismaIncidentAlertRepository: IncidentAlertRepository = {
  listPending() {
    return prisma.adminIncident.findMany({
      where: {
        OR: [
          { status: { in: ["OPEN", "ACKNOWLEDGED"] } },
          { status: "RESOLVED", notificationSentAt: { not: null }, recoverySentAt: null },
        ],
      },
      take: 100,
      orderBy: [{ severity: "desc" }, { firstSeenAt: "desc" }],
      select: {
        id: true, status: true, severity: true, source: true, title: true, detail: true, firstSeenAt: true, resolvedAt: true,
        notificationSentAt: true, notifiedSeverity: true, escalatedAt: true, recoverySentAt: true,
      },
    });
  },
  markNotificationSent(id, now, severity) {
    return prisma.adminIncident.update({ where: { id }, data: { notificationSentAt: now, notifiedSeverity: severity } });
  },
  markRecoverySent(id, now) {
    return prisma.adminIncident.update({ where: { id }, data: { recoverySentAt: now } });
  },
};

/** What began or got worse longer ago than this is history, not news. */
const ALERT_MAX_AGE_MS = 24 * 60 * 60_000;
/** An incident that moves between warning and critical sends its critical email again at most this often. */
const REPEAT_CRITICAL_AFTER_MS = 6 * 60 * 60_000;

/**
 * Whether an email is due. An incident nobody was told about never sends
 * "recovered", and one that is already old when alerts are switched on stays on
 * the Service health page only.
 */
export function incidentAlertDue(incident: PendingIncident, now: Date): boolean {
  const sentAt = incident.notificationSentAt?.getTime();
  if (incident.status === "RESOLVED") return sentAt !== undefined && !incident.recoverySentAt;
  const escalatedAt = incident.escalatedAt?.getTime() ?? 0;
  const oldest = now.getTime() - ALERT_MAX_AGE_MS;
  if (sentAt === undefined) return Math.max(incident.firstSeenAt.getTime(), escalatedAt) >= oldest;
  if (incident.severity !== "CRITICAL" || escalatedAt <= sentAt || escalatedAt < oldest) return false;
  return incident.notifiedSeverity !== "CRITICAL" || now.getTime() - sentAt >= REPEAT_CRITICAL_AFTER_MS;
}

function emailFor(incident: PendingIncident, recipient: string, adminUrl: string): OutboundEmail {
  const recovered = incident.status === "RESOLVED";
  const severity = incident.severity.toLowerCase();
  const lifecycle = recovered ? "recovered" : "open";
  return {
    to: recipient,
    subject: recovered ? `[Linkar recovered] ${incident.title}` : `[Linkar ${severity}] ${incident.title}`,
    body: [
      recovered ? "A Linkar production incident has recovered." : "Linkar detected a production incident.",
      "",
      `Service: ${incident.source}`,
      `Severity: ${incident.severity}`,
      `First seen: ${incident.firstSeenAt.toISOString()}`,
      ...(recovered && incident.resolvedAt ? [`Recovered: ${incident.resolvedAt.toISOString()}`] : []),
      `Detail: ${incident.detail}`,
      "",
      `Admin: ${adminUrl}/admin/system`,
    ].join("\n"),
    idempotencyKey: [
      "incident", incident.id, lifecycle, severity,
      // A second critical email for one incident is a new email, not a repeat.
      ...(!recovered && incident.escalatedAt ? [incident.escalatedAt.getTime()] : []),
      recipient,
    ].join(":"),
  };
}

export async function dispatchPendingIncidentAlerts(options: {
  recipients: string[];
  repository: IncidentAlertRepository;
  send: (email: OutboundEmail) => Promise<{ delivered: boolean }>;
  now: Date;
  adminUrl: string;
}): Promise<{ attempted: number; delivered: number }> {
  if (options.recipients.length === 0) return { attempted: 0, delivered: 0 };
  const pending = (await options.repository.listPending()).filter((incident) => incidentAlertDue(incident, options.now));
  let delivered = 0;
  for (const incident of pending) {
    const results = await Promise.allSettled(options.recipients.map((recipient) => options.send(emailFor(incident, recipient, options.adminUrl))));
    if (!results.every((result) => result.status === "fulfilled" && result.value.delivered)) continue;
    if (incident.status === "RESOLVED") await options.repository.markRecoverySent(incident.id, options.now);
    else await options.repository.markNotificationSent(incident.id, options.now, incident.severity);
    delivered += 1;
  }
  return { attempted: pending.length, delivered };
}

export async function dispatchConfiguredIncidentAlerts(now = new Date()) {
  const env = getServerEnv();
  return dispatchPendingIncidentAlerts({
    // Without a mail account nothing can be sent. Service health says so.
    recipients: env.emailApiKey && env.emailFrom ? env.platformAlertEmails : [],
    repository: prismaIncidentAlertRepository,
    send: sendEmail,
    now,
    adminUrl: env.adminUrl,
  });
}
