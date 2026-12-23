import "server-only";

import { Prisma } from "@prisma/client";
import { z } from "zod";

import { withPlanLimits } from "@/src/lib/billing/plan-limits";
import { planAccess } from "@/src/lib/billing/subscription-state";
import { bestOfPlans, customExtras, customRestrictions, parseCustomExtras } from "@/src/lib/entitlements/effective";
import { readWorkspaceEntitlement } from "@/src/lib/entitlements/repository";
import { effectiveEntitlements, getEntitlementService } from "@/src/lib/entitlements/service";
import { createId } from "@/src/lib/id";
import { prisma } from "@/src/lib/prisma";
import { EntitlementOverridesSchema, featureKeys, limitKeys, NullableLimit, parseStoredOverrides, type EffectiveEntitlements, type PlanEntitlements } from "@/src/lib/entitlements/types";
import { AdminWorkspaceError } from "./workspace-service";

export const PlanValuesSchema = z.object({
  name: z.string().trim().min(1).max(80),
  memberLimit: NullableLimit,
  automationLimit: NullableLimit,
  instagramConnectionLimit: NullableLimit,
  facebookConnectionLimit: NullableLimit,
  sequenceLimit: NullableLimit,
  monthlyBroadcastLimit: NullableLimit,
  monthlyDeliveryLimit: NullableLimit,
  sequencesEnabled: z.boolean(),
  broadcastsEnabled: z.boolean(),
  trackedLinksEnabled: z.boolean(),
  teamEnabled: z.boolean(),
  facebookEnabled: z.boolean(),
  exportsEnabled: z.boolean(),
  // A console page opened before this switch existed sends the rest without it.
  linkarLineEnabled: z.boolean().optional().describe("Whether automatic messages on this plan end with \"Need automation like this? Visit linkar.in\". Left out, a plan keeps what it has and a new plan has it on."),
}).strict();

const planSelect = {
  id: true, key: true, name: true, isActive: true, version: true,
  memberLimit: true, automationLimit: true, instagramConnectionLimit: true,
  facebookConnectionLimit: true, sequenceLimit: true, monthlyBroadcastLimit: true,
  monthlyDeliveryLimit: true, sequencesEnabled: true, broadcastsEnabled: true,
  trackedLinksEnabled: true, teamEnabled: true, facebookEnabled: true, exportsEnabled: true, linkarLineEnabled: true,
  createdAt: true, updatedAt: true, _count: { select: { workspaceEntitlements: true, entitlementGrants: true } },
} as const;

function planKey(value: string): string {
  const key = value.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{1,39}$/.test(key)) throw new AdminWorkspaceError(422, "invalid_plan_key");
  return key;
}

function serialize<T extends { createdAt: Date; updatedAt: Date; _count: { workspaceEntitlements: number; entitlementGrants: number } }>(plan: T) {
  const { _count, createdAt, updatedAt, ...values } = plan;
  return { ...values, workspaceCount: _count.workspaceEntitlements + _count.entitlementGrants, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() };
}

export async function listAdminPlans() {
  return (await prisma.planDefinition.findMany({ orderBy: [{ isActive: "desc" }, { key: "asc" }], select: planSelect })).map(serialize);
}

export async function createAdminPlan(input: z.infer<typeof PlanValuesSchema> & { key: string }) {
  const { key, ...raw } = input;
  const values = PlanValuesSchema.parse(raw);
  try {
    return serialize(await prisma.planDefinition.create({ data: { id: createId("plan"), key: planKey(key), ...values }, select: planSelect }));
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") throw new AdminWorkspaceError(409, "plan_key_conflict");
    throw error;
  }
}

export async function updateAdminPlan(planId: string, input: z.infer<typeof PlanValuesSchema> & { version: number }) {
  const { version, ...raw } = input;
  const values = PlanValuesSchema.parse(raw);
  const changed = await prisma.planDefinition.updateMany({ where: { id: planId, version }, data: { ...values, version: { increment: 1 } } });
  if (changed.count !== 1) {
    const exists = await prisma.planDefinition.count({ where: { id: planId } });
    throw new AdminWorkspaceError(exists ? 409 : 404, exists ? "stale_version" : "plan_not_found");
  }
  return serialize(await prisma.planDefinition.findUniqueOrThrow({ where: { id: planId }, select: planSelect }));
}

/** New workspaces are created on this plan, so it can never be retired. */
export const DEFAULT_PLAN_KEY = "free";

export async function retireAdminPlan(planId: string, version: number) {
  const plan = await prisma.planDefinition.findUnique({ where: { id: planId }, select: { key: true } });
  if (!plan) throw new AdminWorkspaceError(404, "plan_not_found");
  if (plan.key === DEFAULT_PLAN_KEY) throw new AdminWorkspaceError(409, "default_plan_protected");
  const changed = await prisma.planDefinition.updateMany({ where: { id: planId, version, key: { not: DEFAULT_PLAN_KEY } }, data: { isActive: false, version: { increment: 1 } } });
  if (changed.count !== 1) throw new AdminWorkspaceError(409, "stale_version");
  return serialize(await prisma.planDefinition.findUniqueOrThrow({ where: { id: planId }, select: planSelect }));
}

/** Undoes a retirement: the plan can be sold and given out again. */
export async function bringBackAdminPlan(planId: string, version: number) {
  const changed = await prisma.planDefinition.updateMany({ where: { id: planId, version, isActive: false }, data: { isActive: true, version: { increment: 1 } } });
  if (changed.count !== 1) {
    const exists = await prisma.planDefinition.count({ where: { id: planId } });
    throw new AdminWorkspaceError(exists ? 409 : 404, exists ? "stale_version" : "plan_not_found");
  }
  return serialize(await prisma.planDefinition.findUniqueOrThrow({ where: { id: planId }, select: planSelect }));
}

/** The plan Razorpay is paid for at this moment, if any. The owner's choice is kept beside it, never in its place. */
async function paidPlan(client: Pick<Prisma.TransactionClient, "billingSubscription">, workspaceId: string, now: Date) {
  const subscription = await client.billingSubscription.findUnique({ where: { workspaceId }, include: { plan: true } });
  return subscription?.providerSubscriptionId && planAccess(subscription, now) === "paid" ? subscription.plan : null;
}

/**
 * The plan and custom limits the owner chooses for one workspace. For a paying
 * customer the plan is a gift beside the one they pay for: the higher limit
 * counts, and no renewal takes it away. A custom limit at or above the plan's is
 * an extra ("at least"), one below it a restriction ("at most").
 */
export async function updateAdminWorkspaceEntitlement(workspaceId: string, input: { planId: string; overrides: unknown; version: number }) {
  const overrides = EntitlementOverridesSchema.parse(input.overrides);
  const now = new Date();
  await prisma.$transaction((transaction) => withPlanLimits(transaction, workspaceId, now, async () => {
    const [plan, current, paid] = await Promise.all([
      transaction.planDefinition.findUnique({ where: { id: input.planId } }),
      transaction.workspaceEntitlement.findUnique({ where: { workspaceId }, select: { planId: true, grantPlanId: true } }),
      paidPlan(transaction, workspaceId, now),
    ]);
    if (!plan) throw new AdminWorkspaceError(404, "plan_not_found");
    if (!current) throw new AdminWorkspaceError(404, "workspace_entitlement_missing");
    // A workspace already on a retired plan keeps it: editing only its overrides
    // must not force a plan change. Assigning a retired plan anew is refused.
    if (!plan.isActive && plan.id !== current.planId && plan.id !== current.grantPlanId) throw new AdminWorkspaceError(409, "plan_retired");
    const base = paid ?? plan;
    const gift = plan.id === base.id ? null : plan;
    const changed = await transaction.workspaceEntitlement.updateMany({
      where: { workspaceId, version: input.version },
      data: {
        planId: base.id, grantPlanId: gift?.id ?? null,
        overrides: overrides as Prisma.InputJsonValue, overrideFloors: customExtras(bestOfPlans(base, [gift]), overrides),
        version: { increment: 1 },
      },
    });
    if (changed.count !== 1) throw new AdminWorkspaceError(409, "stale_version");
  }));
  getEntitlementService().invalidateWorkspace(workspaceId);
  return loadAdminWorkspaceEntitlement(workspaceId);
}

const valueKeys = [...limitKeys, ...featureKeys, "linkarLineEnabled"] as const;

function valuesOf(plan: PlanEntitlements | EffectiveEntitlements) {
  return Object.fromEntries(valueKeys.map((key) => [key, plan[key]])) as Record<(typeof valueKeys)[number], number | boolean | null>;
}

/** What a workspace may use and where it comes from, worked out by the same function that enforces it. */
export async function loadAdminWorkspaceEntitlement(workspaceId: string) {
  const now = new Date();
  const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [record, inForce, usage, premium, paid] = await Promise.all([
    prisma.workspaceEntitlement.findUnique({ where: { workspaceId }, include: { plan: true, grantPlan: true } }),
    readWorkspaceEntitlement(prisma, workspaceId, now),
    prisma.workspaceUsagePeriod.findUnique({ where: { workspaceId_periodStart: { workspaceId, periodStart } } }),
    prisma.premiumInviteRedemption.findFirst({
      where: { workspaceId, startsAt: { lte: now }, expiresAt: { gt: now } },
      orderBy: { expiresAt: "desc" }, include: { plan: true },
    }),
    paidPlan(prisma, workspaceId, now),
  ]);
  if (!record || !inForce) throw new AdminWorkspaceError(404, "workspace_entitlement_missing");
  const stored = parseStoredOverrides(record.overrides);
  if (!stored.success) throw stored.error;
  const overrides = stored.data;
  const named = ({ id, key, name }: { id: string; key: string; name: string }) => ({ id, key, name });
  const effective = effectiveEntitlements(inForce);
  const ownPlan = bestOfPlans(record.plan, [record.grantPlan]);
  return {
    workspaceId,
    plan: named(record.plan),
    /** What the owner gave beside it; for each limit the higher one counts. */
    grantPlan: record.grantPlan && named(record.grantPlan),
    /** What the customer pays for at Razorpay. */
    paidPlan: paid && named(paid),
    defaults: valuesOf(ownPlan),
    overrides,
    /** Custom limits that give less than the plan: they hold the customer back. */
    restrictions: customRestrictions(ownPlan, overrides, parseCustomExtras(record.overrideFloors)),
    effective: valuesOf(effective),
    effectivePlan: named([record.plan, record.grantPlan, premium?.plan].find((plan) => plan?.key === effective.planKey) ?? record.plan),
    /** Set while an invite code is active, whether or not it adds anything. */
    premiumPlan: premium ? named(premium.plan) : null,
    premiumExpiresAt: premium?.expiresAt.toISOString() ?? null,
    version: record.version,
    usage: { deliveriesReserved: usage?.deliveriesReserved ?? 0, broadcastsCreated: usage?.broadcastsCreated ?? 0, periodStart: periodStart.toISOString() },
  };
}

/**
 * Ends a redeemed premium invite early by moving its access end to now. The
 * workspace falls back to its assigned plan on its next entitlement read.
 */
export async function endAdminPremiumAccess(codeId: string) {
  const now = new Date();
  const ended = await prisma.premiumInviteRedemption.updateMany({ where: { codeId, expiresAt: { gt: now } }, data: { expiresAt: now } });
  if (ended.count !== 1) {
    const exists = await prisma.premiumInviteRedemption.count({ where: { codeId } });
    throw new AdminWorkspaceError(exists ? 409 : 404, exists ? "premium_access_already_ended" : "premium_redemption_not_found");
  }
  const redemption = await prisma.premiumInviteRedemption.findUniqueOrThrow({ where: { codeId }, select: { workspaceId: true, expiresAt: true } });
  return { codeId, workspaceId: redemption.workspaceId, endedAt: redemption.expiresAt.toISOString() };
}
