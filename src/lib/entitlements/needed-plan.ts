import { BILLING_PLANS } from "@/src/lib/billing/catalog";
import type { BillingCatalogPlan, BillingPlanKey } from "@/src/lib/billing/types";
import type { EntitlementCapability } from "./types";

type Refused = EntitlementCapability | "deliveries";

const COUNTED: Partial<Record<Refused, keyof BillingCatalogPlan & `${string}Limit`>> = {
  members: "memberLimit",
  automations: "automationLimit",
  instagram: "instagramConnectionLimit",
  facebook: "facebookConnectionLimit",
  sequences: "sequenceLimit",
  broadcasts: "monthlyBroadcastLimit",
  deliveries: "monthlyDeliveryLimit",
};
const INCLUDED_FROM: Partial<Record<Refused, BillingPlanKey>> = { tracked_links: "creator", exports: "growth" };

/**
 * The smallest plan on sale that has room for this, given the limit that was
 * reached (left out when the plan does not include it at all). Null when no
 * plan has more, so nobody is told to upgrade to something that isn't there.
 */
export function neededPlan(capability: Refused, reached?: number): { key: BillingPlanKey; name: string } | null {
  // Every plan includes Facebook, so a workspace without it was restricted by hand.
  if (capability === "facebook" && reached === undefined) return null;
  const plans: BillingCatalogPlan[] = Object.values(BILLING_PLANS);
  const counted = COUNTED[capability];
  const plan = counted
    ? plans.find((candidate) => candidate[counted] > (reached ?? 0))
    : plans.find((candidate) => candidate.key === INCLUDED_FROM[capability]);
  return plan ? { key: plan.key, name: plan.name } : null;
}
