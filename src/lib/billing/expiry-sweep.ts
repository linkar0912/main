import "server-only";

import { AdminAuditPhase, Prisma, type PrismaClient } from "@prisma/client";

import { lockPlanCounts } from "@/src/lib/entitlements/plan-room";
import { readWorkspaceEntitlement } from "@/src/lib/entitlements/repository";
import { effectiveEntitlements, getEntitlementService } from "@/src/lib/entitlements/service";
import { createId } from "@/src/lib/id";
import { prisma } from "@/src/lib/prisma";
import { setBilledPlan } from "./billed-plan";
import { followPlanLimits } from "./plan-limits";
import { FREE_PLAN_ID, planAccess } from "./subscription-state";
import { PAID_ACCESS_STATUSES } from "./subscription-status";

const SWEEP_BATCH_SIZE = 100;
const DAY_MS = 24 * 60 * 60 * 1_000;

type SweepClient = Pick<PrismaClient, "$transaction" | "billingSubscription" | "premiumInviteRedemption">;

export type BillingExpirySweepResult = { examined: number; downgraded: number; conflicts: number };

/**
 * A lapsed subscription (cancelled, halted, paused, pending, completed,
 * expired, or one that was set to end) keeps its plan until the paid period is
 * over, but nothing is sent when that moment passes. This sweep moves those
 * workspaces to Free, where the Free plan's limits apply. It is idempotent: a
 * workspace that is on Free already is skipped.
 *
 * Only the billed plan ends. A plan the owner gave by hand stays.
 */
export async function sweepLapsedBillingEntitlements(dependencies: {
  client?: SweepClient;
  now?: Date;
  invalidate?: (workspaceId: string) => void;
  batchSize?: number;
  /** Only this workspace. */
  workspaceId?: string;
} = {}): Promise<BillingExpirySweepResult> {
  const client = dependencies.client ?? prisma;
  const now = dependencies.now ?? new Date();
  const invalidate = dependencies.invalidate ?? ((workspaceId: string) => getEntitlementService().invalidateWorkspace(workspaceId));
  const batchSize = dependencies.batchSize ?? SWEEP_BATCH_SIZE;
  const scope = dependencies.workspaceId ? { workspaceId: dependencies.workspaceId } : {};
  const result: BillingExpirySweepResult = { examined: 0, downgraded: 0, conflicts: 0 };
  let cursor: string | undefined;

  for (;;) {
    const candidates = await client.billingSubscription.findMany({
      // Keyset pagination (id > last) rather than Prisma's cursor+skip: rows
      // downgraded in the previous page no longer match the filter.
      where: {
        ...scope,
        ...(cursor ? { id: { gt: cursor } } : {}),
        AND: [
          { OR: [{ status: { notIn: [...PAID_ACCESS_STATUSES] } }, { status: "ACTIVE", cancelAtPeriodEnd: true }] },
          { OR: [{ paidThroughAt: { lte: now } }, { paidThroughAt: null, currentPeriodEnd: null }, { paidThroughAt: null, currentPeriodEnd: { lte: now } }] },
        ],
        workspace: { entitlement: { is: { planId: { not: FREE_PLAN_ID } } } },
      },
      select: { id: true },
      orderBy: { id: "asc" },
      take: batchSize,
    });
    for (const candidate of candidates) {
      result.examined += 1;
      try {
        const workspaceId = await client.$transaction(
          (transaction) => downgradeLapsedSubscription(transaction, candidate.id, now),
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
        if (workspaceId) {
          result.downgraded += 1;
          invalidate(workspaceId);
        }
      } catch (error) {
        // A concurrent webhook won; the next run re-evaluates this row.
        if ((error as { code?: string }).code !== "P2034") throw error;
        result.conflicts += 1;
      }
    }
    if (candidates.length < batchSize) break;
    cursor = candidates[candidates.length - 1].id;
  }
  await applyLimitsAfterInvites(client, scope, now, invalidate);
  return result;
}

async function downgradeLapsedSubscription(
  transaction: Prisma.TransactionClient,
  subscriptionId: string,
  now: Date,
): Promise<string | null> {
  const subscription = await transaction.billingSubscription.findUnique({ where: { id: subscriptionId } });
  if (!subscription || planAccess(subscription, now) !== "ended") return null;
  const { workspaceId } = subscription;
  const plan = await setBilledPlan(transaction, { workspaceId, planId: FREE_PLAN_ID, hadSubscription: true, now });
  if (plan.before === plan.after) return null;
  await transaction.adminAuditEvent.create({
    data: {
      id: createId("audit"), requestId: `billing-sweep:${subscriptionId}:${now.getTime()}`, phase: AdminAuditPhase.SUCCESS,
      actorUserId: "billing-sweep", actorEmail: "system@linkar.in", sessionId: "billing-sweep",
      action: "billing.subscription.lapse", targetType: "billing_subscription",
      targetId: subscription.providerSubscriptionId ?? subscriptionId, workspaceId,
      reason: `Paid-through period ended (${subscription.status.toLowerCase()})`,
      before: { planId: plan.before }, after: { planId: plan.after, status: subscription.status },
      ipHash: "system", userAgent: "Linkar worker",
    },
  });
  return workspaceId;
}

/**
 * An invite code simply runs out, without anything being written. For a day
 * after that, this brings the workspace back within the limits it has now;
 * once that is done, running it again finds nothing to do.
 */
async function applyLimitsAfterInvites(client: SweepClient, scope: { workspaceId?: string }, now: Date, invalidate: (workspaceId: string) => void): Promise<void> {
  const ended = await client.premiumInviteRedemption.findMany({
    where: { ...scope, expiresAt: { gt: new Date(now.getTime() - DAY_MS), lte: now } }, select: { workspaceId: true, expiresAt: true },
  });
  for (const { workspaceId, expiresAt } of ended) {
    await client.$transaction(async (transaction) => {
      await lockPlanCounts(transaction, workspaceId);
      const before = await readWorkspaceEntitlement(transaction, workspaceId, new Date(expiresAt.getTime() - 1));
      const after = await readWorkspaceEntitlement(transaction, workspaceId, now);
      if (before && after) await followPlanLimits(transaction, workspaceId, effectiveEntitlements(before), effectiveEntitlements(after), now);
    });
    invalidate(workspaceId);
  }
}
