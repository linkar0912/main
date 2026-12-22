import "server-only";

import { prisma } from "@/src/lib/prisma";
import type { AdminOperationKind } from "./types";

/**
 * A record as the audit log keeps it before and after a command, with its
 * workspace. The log can't be erased, so a contact's name, email and notes stay
 * out of it. Null for a record that does not exist.
 */
export async function operationAuditSnapshot(kind: AdminOperationKind, id: string): Promise<{ workspaceId: string; record: Record<string, unknown> } | null> {
  const row = await load(kind, id);
  if (!row) return null;
  const { workspaceId, ...record } = row;
  return { workspaceId, record };
}

async function load(kind: AdminOperationKind, id: string): Promise<{ workspaceId: string } & Record<string, unknown> | null> {
  const where = { id };
  if (kind === "automation") {
    return prisma.automation.findUnique({ where, select: { workspaceId: true, name: true, status: true, pausedReason: true, archivedAt: true, provider: true, instagramAccountId: true, facebookPageId: true, version: true } });
  }
  if (kind === "sequence") {
    return prisma.automationSequence.findUnique({ where, select: { workspaceId: true, name: true, status: true, pausedReason: true, archivedAt: true, version: true } });
  }
  if (kind === "broadcast") {
    return prisma.broadcast.findUnique({ where, select: { workspaceId: true, name: true, status: true, total: true, sent: true, failed: true, skipped: true, version: true } });
  }
  if (kind === "contact") {
    return prisma.automationContact.findUnique({ where, select: { workspaceId: true, leadStatus: true, score: true, suppressedAt: true, assigneeUserId: true, version: true } });
  }
  if (kind === "tracked_link") {
    return prisma.trackedLink.findUnique({ where, select: { workspaceId: true, slug: true, destination: true, disabledAt: true, expiresAt: true, version: true } });
  }
  if (kind === "delivery") {
    const row = await prisma.outboundDelivery.findUnique({ where, select: { workspaceId: true, kind: true, state: true, retryable: true, resultCode: true, attemptCount: true, broadcastId: true, version: true } });
    if (!row) return null;
    const { kind: deliveryKind, ...rest } = row;
    return { deliveryKind, ...rest };
  }
  return prisma.webhookEvent.findUnique({ where, select: { workspaceId: true, eventType: true, processedAt: true, adminReprocessCount: true, version: true } });
}
