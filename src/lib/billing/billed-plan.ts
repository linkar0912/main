import { Prisma, type BillingSubscription } from "@prisma/client";

import { bestOfPlans, customExtras } from "@/src/lib/entitlements/effective";
import { parseStoredOverrides } from "@/src/lib/entitlements/types";
import { BILLING_PLANS } from "./catalog";
import { withPlanLimits } from "./plan-limits";
import { billedPlanRank, FETCHED, FREE_PLAN_ID, type SubscriptionObservation } from "./subscription-state";

/** Longer than any monthly period, shorter than any yearly one. */
const MONTHLY_PERIOD_MAX_MS = 45 * 24 * 60 * 60 * 1_000;

const BILLED_PLAN_IDS = new Set(Object.keys(BILLING_PLANS).map((key) => `plan_${key}`));

/** Who put the current plan in place: the newest recorded switch to it tells. */
async function ownerChosePlan(transaction: Prisma.TransactionClient, workspaceId: string, planId: string): Promise<boolean> {
  const changes = await transaction.adminAuditEvent.findMany({
    where: { workspaceId, phase: "SUCCESS", OR: [{ action: "workspace.entitlement.update" }, { action: { startsWith: "billing." } }] },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { action: true, before: true, after: true },
    take: 200,
  });
  const planOf = (value: Prisma.JsonValue): unknown => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const plan = value.plan;
    return plan && typeof plan === "object" && !Array.isArray(plan) ? plan.id : value.planId;
  };
  const switched = changes.find((change) => planOf(change.after) === planId && planOf(change.before) !== planId);
  return switched?.action === "workspace.entitlement.update";
}

/**
 * The subscription with the plan and billing period that are in force. The
 * release before this one took over a scheduled change as soon as Razorpay
 * named it; the workspace kept the plan that was paid for, and the length of
 * the stored period tells how that one is billed.
 */
export async function withPlanInForce(
  transaction: Prisma.TransactionClient,
  row: BillingSubscription,
  seen: SubscriptionObservation,
): Promise<BillingSubscription> {
  const storedEarly = row.pendingPlanId === row.planId && row.pendingInterval === row.interval;
  if (!storedEarly && (!row.pendingPlanId || row.paidThroughAt)) return row;
  const { workspaceId, currentPeriodStart, currentPeriodEnd } = row;
  const entitlement = await transaction.workspaceEntitlement.findUnique({ where: { workspaceId }, select: { planId: true, grantPlanId: true } });
  const billed = entitlement && billedPlanRank(entitlement.planId) > 0 && (entitlement.grantPlanId || !await ownerChosePlan(transaction, workspaceId, entitlement.planId));
  const planId = billed ? entitlement.planId : row.planId;
  // Asked just now, Razorpay names this plan and has nothing scheduled any more: the change has happened.
  const happened = seen.eventType === FETCHED && seen.hasScheduledChanges === false && seen.linkarPlanId === row.planId && seen.interval === row.interval;
  if (happened && billedPlanRank(row.planId) >= billedPlanRank(planId)) return row;
  const length = currentPeriodStart && currentPeriodEnd && currentPeriodEnd.getTime() - currentPeriodStart.getTime();
  return { ...row, planId, interval: length ? (length > MONTHLY_PERIOD_MAX_MS ? "ANNUAL" : "MONTHLY") : row.interval };
}

/**
 * Writes the plan that is paid for (or Free, once nothing is) and applies its
 * limits. A plan the owner had given by hand is kept beside it, and the owner's
 * custom limits keep their meaning when the plan under them changes. Nothing is
 * written while the plan stays the same.
 */
export async function setBilledPlan(
  transaction: Prisma.TransactionClient,
  input: { workspaceId: string; planId: string; hadSubscription: boolean; newSubscription?: boolean; now: Date },
): Promise<{ before: string; after: string }> {
  const { workspaceId, planId, now } = input;
  const entitlement = await transaction.workspaceEntitlement.findUnique({ where: { workspaceId }, include: { plan: true, grantPlan: true } });
  if (!entitlement) {
    await transaction.workspaceEntitlement.create({ data: { workspaceId, planId } });
    return { before: FREE_PLAN_ID, after: planId };
  }
  const before = entitlement.planId;
  const given = before !== FREE_PLAN_ID && !entitlement.grantPlanId && (
    !BILLED_PLAN_IDS.has(before)
    || !input.hadSubscription
    || ((before !== planId || input.newSubscription === true) && await ownerChosePlan(transaction, workspaceId, before))
  );
  if (before === planId && !given) return { before, after: planId };

  const overrides = parseStoredOverrides(entitlement.overrides);
  const custom = overrides.success ? overrides.data : {};
  const setApart = Object.keys(custom).length > 0 && entitlement.overrideFloors === null && before !== planId;
  await withPlanLimits(transaction, workspaceId, now, () => transaction.workspaceEntitlement.update({
    where: { workspaceId },
    data: {
      planId,
      ...(given ? { grantPlanId: before } : {}),
      ...(setApart ? { overrideFloors: customExtras(bestOfPlans(entitlement.plan, [entitlement.grantPlan]), custom) } : {}),
      version: { increment: 1 },
    },
  }));
  return { before, after: planId };
}
