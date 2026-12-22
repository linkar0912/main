import { getEntitlementService } from "@/src/lib/entitlements/service";

/** How many people the workspace's plan has room for, its owner included; null for no limit. */
export async function teamSeatLimit(workspaceId: string): Promise<number | null> {
  const { teamEnabled, memberLimit } = await getEntitlementService().getEffectiveEntitlements(workspaceId);
  return teamEnabled ? memberLimit : 1;
}
