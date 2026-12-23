import { featureKeys, limitKeys, type EntitlementOverrides, type PlanEntitlements } from "./types";

// Launch catalog order. A plan outside it (an admin-defined custom plan) is
// compared by monthly delivery capacity, with null meaning unlimited.
const PLAN_RANK: Record<string, number> = { free: 0, creator: 1, growth: 2, agency: 3 };

function planCapacity(plan: PlanEntitlements): number {
  return plan.monthlyDeliveryLimit ?? Number.POSITIVE_INFINITY;
}

/** The higher of the paid/base plan and an invite plan; ties keep the base plan. */
export function higherPlan(base: PlanEntitlements, premium: PlanEntitlements): PlanEntitlements {
  const baseRank = PLAN_RANK[base.key];
  const premiumRank = PLAN_RANK[premium.key];
  if (baseRank !== undefined && premiumRank !== undefined) return premiumRank > baseRank ? premium : base;
  return planCapacity(premium) > planCapacity(base) ? premium : base;
}

type PlanValues = Omit<PlanEntitlements, "key" | "name">;
type CustomKey = (typeof limitKeys)[number] | (typeof featureKeys)[number];
const customKeys: readonly CustomKey[] = [...limitKeys, ...featureKeys];

/** Null is unlimited. */
function higherLimit(left: number | null, right: number | null): number | null {
  return left === null || right === null ? null : Math.max(left, right);
}

function lowerLimit(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  return right === null ? left : Math.min(left, right);
}

/**
 * What a workspace gets from several plans at once: the one it pays for, one
 * the owner gave it, one from an invite code. Each limit is the highest of
 * them, and the plan is called by the name of the highest one. One plan without
 * Linkar's line under messages is enough to be rid of it.
 */
export function bestOfPlans(base: PlanEntitlements, others: Array<PlanEntitlements | null | undefined>): PlanEntitlements {
  return others.reduce<PlanEntitlements>((best, other) => {
    if (!other) return best;
    const { key, name } = higherPlan(best, other);
    const limits = Object.fromEntries(limitKeys.map((limit) => [limit, higherLimit(best[limit], other[limit])]));
    const features = Object.fromEntries(featureKeys.map((feature) => [feature, best[feature] || other[feature]]));
    const linkarLineEnabled = best.linkarLineEnabled !== false && other.linkarLineEnabled !== false;
    return { ...limits, ...features, linkarLineEnabled, key, name } as PlanEntitlements;
  }, base);
}

/** The custom limits that give at least what the plan gives: extras, not restrictions. */
export function customExtras(plan: PlanValues, overrides: EntitlementOverrides): CustomKey[] {
  return customKeys.filter((key) => {
    const custom = overrides[key];
    if (custom === undefined) return false;
    if (typeof custom === "boolean") return custom;
    const planLimit = plan[key] as number | null;
    return custom === null || (planLimit !== null && custom >= planLimit);
  });
}

export function parseCustomExtras(value: unknown): readonly string[] | null {
  return Array.isArray(value) && value.every((key) => typeof key === "string") ? value : null;
}

/**
 * The owner's custom limits on top of the plan. An extra counts as "at least",
 * so it never holds back a customer who moves to a bigger plan; a restriction
 * counts as "at most". Without a list of extras (rows saved before it existed)
 * a custom limit replaces the plan's value, as it always did.
 */
export function withCustomLimits<T extends PlanValues>(plan: T, overrides: EntitlementOverrides, extras: readonly string[] | null): T {
  if (!extras) return { ...plan, ...overrides };
  const values: Record<string, number | boolean | null> = {};
  for (const key of customKeys) {
    const custom = overrides[key];
    if (custom === undefined) continue;
    const extra = extras.includes(key);
    if (typeof custom === "boolean") values[key] = extra ? plan[key] === true || custom : plan[key] === true && custom;
    else values[key] = (extra ? higherLimit : lowerLimit)(plan[key] as number | null, custom);
  }
  return { ...plan, ...values };
}

/** The custom limits that leave a workspace with less than its plan gives. */
export function customRestrictions(plan: PlanValues, overrides: EntitlementOverrides, extras: readonly string[] | null): CustomKey[] {
  const limited = withCustomLimits(plan, overrides, extras);
  return customKeys.filter((key) => typeof plan[key] === "boolean" ? plan[key] && !limited[key]
    : higherLimit(plan[key] as number | null, limited[key] as number | null) !== limited[key]);
}
