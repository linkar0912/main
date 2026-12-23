import { z } from "zod";

export const limitKeys = [
  "memberLimit",
  "automationLimit",
  "instagramConnectionLimit",
  "facebookConnectionLimit",
  "sequenceLimit",
  "monthlyBroadcastLimit",
  "monthlyDeliveryLimit",
] as const;

export const featureKeys = [
  "sequencesEnabled",
  "broadcastsEnabled",
  "trackedLinksEnabled",
  "teamEnabled",
  "facebookEnabled",
  "exportsEnabled",
] as const;

/** The largest limit the database can count to. Whoever needs more gets "unlimited" (null). */
export const MAX_PLAN_LIMIT = 2_147_483_647;

export const NullableLimit = z.number().int().min(0).max(MAX_PLAN_LIMIT).nullable();

export const EntitlementOverridesSchema = z.object({
  memberLimit: NullableLimit.optional(),
  automationLimit: NullableLimit.optional(),
  instagramConnectionLimit: NullableLimit.optional(),
  facebookConnectionLimit: NullableLimit.optional(),
  sequenceLimit: NullableLimit.optional(),
  monthlyBroadcastLimit: NullableLimit.optional(),
  monthlyDeliveryLimit: NullableLimit.optional(),
  sequencesEnabled: z.boolean().optional(),
  broadcastsEnabled: z.boolean().optional(),
  trackedLinksEnabled: z.boolean().optional(),
  teamEnabled: z.boolean().optional(),
  facebookEnabled: z.boolean().optional(),
  exportsEnabled: z.boolean().optional(),
}).strict();

export type EntitlementOverrides = z.infer<typeof EntitlementOverridesSchema>;

/** Custom limits as they are stored. One saved before there was a maximum counts as the maximum. */
export function parseStoredOverrides(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return EntitlementOverridesSchema.safeParse(value);
  return EntitlementOverridesSchema.safeParse(Object.fromEntries(
    Object.entries(value).map(([key, limit]) => [key, typeof limit === "number" ? Math.min(limit, MAX_PLAN_LIMIT) : limit]),
  ));
}

export type PlanEntitlements = {
  key: string;
  name: string;
  memberLimit: number | null;
  automationLimit: number | null;
  instagramConnectionLimit: number | null;
  facebookConnectionLimit: number | null;
  sequenceLimit: number | null;
  monthlyBroadcastLimit: number | null;
  monthlyDeliveryLimit: number | null;
  sequencesEnabled: boolean;
  broadcastsEnabled: boolean;
  trackedLinksEnabled: boolean;
  teamEnabled: boolean;
  facebookEnabled: boolean;
  exportsEnabled: boolean;
  /** Automatic messages end with Linkar's line (../automation/linkar-line). Not a feature a customer gets, so not in `featureKeys`. */
  linkarLineEnabled: boolean;
};

export type EffectiveEntitlements = Omit<PlanEntitlements, "key" | "name"> & {
  planKey: string;
  planName: string;
};

export type EntitlementCapability =
  | "members"
  | "automations"
  | "instagram"
  | "facebook"
  | "sequences"
  | "broadcasts"
  | "tracked_links"
  | "exports";
