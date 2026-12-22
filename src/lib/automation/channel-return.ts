import { getEntitlementService } from "../entitlements/service";
import { logger } from "../logger";
import type { AutomationRepository } from "../repository";
import { getRepository } from "../repository-provider";

export type ReturningChannel =
  | { provider: "INSTAGRAM"; instagramAccountId: string }
  | { provider: "FACEBOOK"; facebookPageId: string };

/**
 * An Instagram account or Facebook Page is connected again. Whatever went off
 * only because it was gone (pause reason `channel_disconnected`) comes back on,
 * oldest first and up to the plan's limit; the rest waits for a bigger plan.
 * What a person switched off stays off.
 *
 * Call it after the connection is stored. A failure is logged and never undoes
 * the connect: the automations can still be switched on by hand.
 */
export async function restoreChannelAutomations(
  workspaceId: string,
  channel: ReturningChannel,
  repository: AutomationRepository = getRepository(),
): Promise<{ restored: number; overLimit: number }> {
  const result = { restored: 0, overLimit: 0 };
  try {
    const automations = await repository.listAutomations(workspaceId);
    const waiting = automations
      .filter((automation) => automation.status === "PAUSED"
        && automation.pausedReason === "channel_disconnected"
        && (channel.provider === "FACEBOOK"
          ? automation.facebookPageId === channel.facebookPageId
          : automation.instagramAccountId === channel.instagramAccountId))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    if (waiting.length === 0) return result;

    const { automationLimit } = await getEntitlementService().getEffectiveEntitlements(workspaceId);
    let live = automations.filter((automation) => automation.status === "ACTIVE").length;
    for (const automation of waiting) {
      const fits = automationLimit === null || live < automationLimit;
      const updated = await repository.updateAutomation(workspaceId, automation.id, fits
        ? { status: "ACTIVE" }
        : { status: "PAUSED", pausedReason: "plan_limit" });
      if (!updated) continue;
      if (fits) { live += 1; result.restored += 1; } else result.overLimit += 1;
    }
  } catch (error) {
    logger.warn("Automations could not be switched back on after a reconnect", {
      workspaceId,
      provider: channel.provider,
      ...result,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return result;
}
