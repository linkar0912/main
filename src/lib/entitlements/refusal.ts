import { BILLING_PLANS } from "@/src/lib/billing/catalog";
import type { EffectiveEntitlements, EntitlementCapability } from "./types";

/** What the plan lets a workspace do. The app gets it when it starts, so a screen can say no before any work is done. */
export type WorkspaceLimits = Omit<EffectiveEntitlements, "planKey" | "planName">;

/** What the server answers when the plan is in the way (see ./http). */
export type Refusal = {
  error: "entitlement_required" | "limit_reached";
  capability: EntitlementCapability | "deliveries";
  used?: number;
  limit?: number;
};

type LimitKey = { [Key in keyof WorkspaceLimits]: WorkspaceLimits[Key] extends boolean ? never : Key }[keyof WorkspaceLimits];
type FeatureKey = Exclude<keyof WorkspaceLimits, LimitKey>;

type Rule = {
  /** Same switches and limits as `capabilityRules` in ./service. */
  feature?: FeatureKey;
  limit?: LimitKey;
  /** The smallest plan that has it. */
  plan?: keyof typeof BILLING_PLANS;
  name: string;
  /** "1 sequence", "10 sequences". */
  counted?: [one: string, many: string];
  /** What frees a place without another plan. */
  makeRoom?: string;
  /** Counted per month, so a full count starts again. */
  monthly?: boolean;
};

const RULES: Record<Refusal["capability"], Rule> = {
  members: { feature: "teamEnabled", limit: "memberLimit", plan: "creator", name: "Teammates", counted: ["person", "people"], makeRoom: "revoke an invitation" },
  automations: { limit: "automationLimit", name: "Automations", counted: ["automation", "automations"], makeRoom: "delete one you no longer need" },
  instagram: { limit: "instagramConnectionLimit", name: "Instagram accounts", counted: ["Instagram account", "Instagram accounts"], makeRoom: "disconnect one first" },
  facebook: { feature: "facebookEnabled", limit: "facebookConnectionLimit", name: "Facebook Pages", counted: ["Facebook Page", "Facebook Pages"], makeRoom: "disconnect one first" },
  sequences: { feature: "sequencesEnabled", limit: "sequenceLimit", plan: "creator", name: "Sequences", counted: ["sequence", "sequences"], makeRoom: "delete one you no longer need" },
  broadcasts: { feature: "broadcastsEnabled", limit: "monthlyBroadcastLimit", plan: "growth", name: "Broadcasts", counted: ["broadcast", "broadcasts"], monthly: true },
  tracked_links: { feature: "trackedLinksEnabled", plan: "creator", name: "Tracked links" },
  exports: { feature: "exportsEnabled", plan: "growth", name: "CSV exports" },
  deliveries: { limit: "monthlyDeliveryLimit", name: "Messages", counted: ["message", "messages"], monthly: true },
};

/** The answer the server would give, worked out beforehand; null when nothing is in the way. */
export function refusalFor(limits: WorkspaceLimits, capability: EntitlementCapability, used = 0): Refusal | null {
  const rule = RULES[capability];
  if (rule.feature && !limits[rule.feature]) return { error: "entitlement_required", capability };
  const limit = rule.limit ? limits[rule.limit] : null;
  return limit !== null && used >= limit ? { error: "limit_reached", capability, used, limit } : null;
}

/** Reads an API answer; null when it is about something else. */
export function readRefusal(answer: { error?: unknown; capability?: unknown; used?: unknown; limit?: unknown }): Refusal | null {
  const { error, capability, used, limit } = answer;
  if (error !== "entitlement_required" && error !== "limit_reached") return null;
  if (typeof capability !== "string" || !Object.hasOwn(RULES, capability)) return null;
  return {
    error,
    capability: capability as Refusal["capability"],
    ...(typeof used === "number" ? { used } : {}),
    ...(typeof limit === "number" ? { limit } : {}),
  };
}

const count = (value: number, [one, many]: [string, string]) => `${value.toLocaleString("en-IN")} ${value === 1 ? one : many}`;

const isLimit = (refusal: Refusal) => refusal.error === "limit_reached" && refusal.limit !== 0;

function nextPlan(refusal: Refusal) {
  const { limit: key, plan } = RULES[refusal.capability];
  if (!isLimit(refusal)) return plan && BILLING_PLANS[plan];
  return Object.values(BILLING_PLANS).find((candidate) => key && refusal.limit !== undefined && candidate[key] > refusal.limit);
}

/** The smallest plan that would allow it ("Growth"); null when none does or it is not known. */
export function planNeeded(refusal: Refusal): string | null {
  return nextPlan(refusal)?.name ?? null;
}

/** What is in the way, in one sentence. */
export function refusalReason(refusal: Refusal): string {
  const { name, counted, monthly } = RULES[refusal.capability];
  const { used, limit } = refusal;
  if (isLimit(refusal) && counted) {
    if (monthly) return `You have used all ${limit === undefined ? `the ${counted[1]}` : count(limit, counted)} your plan includes this month.`;
    if (limit === undefined) return `Your plan has no room for another ${counted[0]}.`;
    const have = used === undefined ? "" : `, and you have ${used.toLocaleString("en-IN")}${refusal.capability === "members" ? ", counting open invitations" : ""}`;
    return `Your plan allows ${count(limit, counted)}${have}.`;
  }
  const plan = planNeeded(refusal);
  return plan ? `${name} come with the ${plan} plan and above.` : `${name} are not part of your plan.`;
}

/** What helps: a new month, a bigger plan (`upgrade`, and what the next one allows), or freeing a place. */
export function refusalHelp(refusal: Refusal): { again?: string; upgrade: boolean; bigger?: string; makeRoom?: string } {
  const { limit: key, monthly, makeRoom } = RULES[refusal.capability];
  const next = nextPlan(refusal);
  if (!isLimit(refusal)) return { upgrade: next !== undefined };
  return {
    ...(monthly ? { again: "The count starts again next month." } : {}),
    upgrade: refusal.limit === undefined || next !== undefined,
    ...(next && key ? { bigger: `The ${next.name} plan allows ${next[key].toLocaleString("en-IN")}` } : {}),
    ...(makeRoom ? { makeRoom } : {}),
  };
}

const sentence = (words: string) => `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;

/** All of it for an error line. The word Billing in it is a link wherever it is shown (see ErrorText). */
export function refusalMessage(refusal: Refusal): string {
  const { again, upgrade, bigger, makeRoom } = refusalHelp(refusal);
  const plan = bigger ? `${bigger}: see Billing` : "See Billing";
  return [
    refusalReason(refusal),
    again,
    upgrade ? `${plan}${makeRoom ? `, or ${makeRoom}` : ""}.` : makeRoom && sentence(makeRoom),
  ].filter(Boolean).join(" ");
}
