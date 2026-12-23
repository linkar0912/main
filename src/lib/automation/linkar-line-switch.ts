type PlanLookup = { getLinkarLineEnabled?(workspaceId: string): Promise<boolean> };

/**
 * Whether the workspace's plan puts Linkar's line under automatic messages.
 * It comes with the plan every send looks up anyway (kept for 30 seconds), so
 * no message waits for it. When it cannot be read the line stays on: a setting
 * is never a reason for a message not to go out.
 */
export async function linkarLineOn(workspaceId: string, service?: PlanLookup): Promise<boolean> {
  try {
    const lookup: PlanLookup = service ?? (await import("../entitlements/service")).getEntitlementService();
    return await lookup.getLinkarLineEnabled?.(workspaceId) !== false;
  } catch {
    return true;
  }
}
