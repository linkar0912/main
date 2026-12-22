import type { ServerEnv } from "@/src/lib/env";
import type { BillingCatalogPlan, BillingInterval, BillingPlanKey } from "./types";

export const FREE_BILLING_PLAN = {
  key: "free",
  name: "Free",
  monthlyPaise: 0,
  annualPaise: 0,
  memberLimit: 1,
  automationLimit: 5,
  instagramConnectionLimit: 1,
  facebookConnectionLimit: 1,
  sequenceLimit: 0,
  monthlyBroadcastLimit: 0,
  monthlyDeliveryLimit: 1_000,
  features: ["Core automations", "Instagram and Facebook"],
} as const;

export const BILLING_PLANS = {
  creator: {
    key: "creator",
    name: "Creator",
    monthlyPaise: 19_900,
    annualPaise: 199_000,
    memberLimit: 2,
    automationLimit: 20,
    instagramConnectionLimit: 2,
    facebookConnectionLimit: 2,
    sequenceLimit: 10,
    monthlyBroadcastLimit: 0,
    monthlyDeliveryLimit: 5_000,
    features: ["Sequences", "Tracked links", "2 team seats"],
  },
  growth: {
    key: "growth",
    name: "Growth",
    monthlyPaise: 49_900,
    annualPaise: 499_000,
    memberLimit: 5,
    automationLimit: 50,
    instagramConnectionLimit: 5,
    facebookConnectionLimit: 5,
    sequenceLimit: 25,
    monthlyBroadcastLimit: 10,
    monthlyDeliveryLimit: 25_000,
    features: ["Broadcasts", "Exports", "5 team seats"],
  },
  agency: {
    key: "agency",
    name: "Agency",
    monthlyPaise: 99_900,
    annualPaise: 999_000,
    memberLimit: 10,
    automationLimit: 100,
    instagramConnectionLimit: 10,
    facebookConnectionLimit: 10,
    sequenceLimit: 50,
    monthlyBroadcastLimit: 25,
    monthlyDeliveryLimit: 50_000,
    features: ["All launch features", "10 team seats"],
  },
} as const satisfies Record<BillingPlanKey, BillingCatalogPlan>;

export function getBillingPlan(value: unknown): BillingCatalogPlan | null {
  if (typeof value !== "string" || !(value in BILLING_PLANS)) return null;
  return BILLING_PLANS[value as BillingPlanKey];
}

export function resolveRazorpayPlanId(
  plan: BillingPlanKey,
  interval: BillingInterval,
  env: Pick<ServerEnv, "razorpay">,
): string {
  const providerPlanId = env.razorpay.planIds[plan][interval];
  if (!providerPlanId) throw new Error("razorpay_plan_not_configured");
  return providerPlanId;
}

export function resolveLinkarPlanFromRazorpayId(
  providerPlanId: string,
  env: Pick<ServerEnv, "razorpay">,
): { plan: BillingPlanKey; planId: string; interval: BillingInterval } | null {
  for (const plan of Object.keys(BILLING_PLANS) as BillingPlanKey[]) {
    for (const interval of ["MONTHLY", "ANNUAL"] as const) {
      if (env.razorpay.planIds[plan][interval] === providerPlanId) {
        return { plan, planId: `plan_${plan}`, interval };
      }
    }
  }
  const retired = env.razorpay.retiredPlans?.find((candidate) => candidate.id === providerPlanId);
  return retired ? { plan: retired.plan, planId: `plan_${retired.plan}`, interval: retired.interval } : null;
}

export function catalogPrice(plan: BillingPlanKey, interval: BillingInterval): number {
  return interval === "MONTHLY" ? BILLING_PLANS[plan].monthlyPaise : BILLING_PLANS[plan].annualPaise;
}

/** What a customer on this Razorpay plan pays each time, in paise; null when Linkar does not know the plan. */
export function razorpayPlanPrice(providerPlanId: string, env: Pick<ServerEnv, "razorpay">): number | null {
  const retired = env.razorpay.retiredPlans?.find((candidate) => candidate.id === providerPlanId);
  if (retired) return retired.amountPaise;
  const known = resolveLinkarPlanFromRazorpayId(providerPlanId, env);
  return known && catalogPrice(known.plan, known.interval);
}
