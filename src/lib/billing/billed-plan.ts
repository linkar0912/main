import { Prisma } from "@prisma/client";

import { customExtras } from "@/src/lib/entitlements/effective";
import { readWorkspaceEntitlement } from "@/src/lib/entitlements/repository";
import { EntitlementOverridesSchema } from "@/src/lib/entitlements/types";
import { BILLING_PLANS } from "./catalog";
import { withPlanLimits } from "./plan-limits";
import { FREE_PLAN_ID } from "./subscription-state";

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
 * Writes the plan that is paid for (or Free, once nothing is) and applies its
 * limits. A plan the owner had given by hand is kept beside it, and the owner's
 * custom limits keep their meaning when the plan under them changes. Nothing is
 * written while the plan stays the same.
 */
export async function setBilledPlan(
  transaction: Prisma.TransactionClient,
  input: { workspaceId: string; planId: string; hadSubscription: boolean; now: Date },
): Promise<{ before: string; after: string }> {
  const { workspaceId, planId, now } = input;
  const entitlement = await transaction.workspaceEntitlement.findUnique({ where: { workspaceId } });
  if (!entitlement) {
    await transaction.workspaceEntitlement.create({ data: { workspaceId, planId } });
    return { before: FREE_PLAN_ID, after: planId };
  }
  const before = entitlement.planId;
  const given = before !== FREE_PLAN_ID && !entitlement.grantPlanId && (
    !BILLED_PLAN_IDS.has(before)
    || !input.hadSubscription
    || (before !== planId && await ownerChosePlan(transaction, workspaceId, before))
  );
  if (before === planId && !given) return { before, after: planId };

  const overrides = EntitlementOverridesSchema.safeParse(entitlement.overrides);
  const custom = overrides.success ? overrides.data : {};
  const current = Object.keys(custom).length && entitlement.overrideFloors === null && before !== planId
    ? await readWorkspaceEntitlement(transaction, workspaceId, now)
    : null;
  await withPlanLimits(transaction, workspaceId, now, () => transaction.workspaceEntitlement.update({
    where: { workspaceId },
    data: {
      planId,
      ...(given ? { grantPlanId: before } : {}),
      ...(current ? { overrideFloors: customExtras(current.plan, custom) } : {}),
      version: { increment: 1 },
    },
  }));
  return { before, after: planId };
}
