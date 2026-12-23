import { notifyWorkspaceManagers } from "../notifications";
import type { AutomationRepository } from "../repository";
import { reopenInterruptedLead } from "./lead-delivery";

const EXPIRED_CLAIM_REASON = "Delivery claim expired before confirmation";

/** The Automations page lists them too; the email reaches an owner who isn't looking. */
async function tellOwners(workspaceId: string, count: number): Promise<void> {
  const one = count === 1;
  await notifyWorkspaceManagers(
    workspaceId,
    `interrupted-sends:${workspaceId}`,
    one ? "1 message may not have arrived" : `${count} messages may not have arrived`,
    `Linkar was interrupted while it was sending ${one ? "a message" : `${count} messages`}, and can't tell whether ${one ? "it" : "they"} arrived. Linkar won't send ${one ? "it" : "them"} again, so that nobody gets the same message twice. You can see ${one ? "it" : "them"} on the Automations page, under Delivery issues. If someone is still waiting for an answer, write to them from the Inbox.`,
  );
}

export async function reconcileExpiredDeliveryClaims(
  repository: AutomationRepository,
  nowIso: string,
  limit: number,
): Promise<{ unknown: number }> {
  const expired = await repository.listExpiredDeliveryClaims(nowIso, limit);
  let unknown = 0;
  const byWorkspace = new Map<string, number>();
  const broadcasts = new Map<string, { workspaceId: string; broadcastId: string }>();
  for (const delivery of expired) {
    // Expired claims are terminal, so their usage reservation must not outlive them.
    await repository.releaseOutboundDeliveryReservation(delivery.deliveryKey).catch(() => false);
    // A lead is still wanted: its job is waiting to try again.
    if (await reopenInterruptedLead(delivery, repository)) continue;
    const marked = await repository.markOutboundDeliveryUnknown(
      delivery.deliveryKey,
      undefined,
      EXPIRED_CLAIM_REASON,
    );
    if (marked) {
      unknown += 1;
      byWorkspace.set(delivery.workspaceId, (byWorkspace.get(delivery.workspaceId) ?? 0) + 1);
    }
    if (marked && delivery.broadcastId) {
      broadcasts.set(`${delivery.workspaceId}:${delivery.broadcastId}`, {
        workspaceId: delivery.workspaceId,
        broadcastId: delivery.broadcastId,
      });
    }
  }
  // The worker that held the claim died before settling its recipient, so no
  // one else will update this broadcast's progress - without this it would
  // show RUNNING forever.
  for (const { workspaceId, broadcastId } of broadcasts.values()) {
    await repository.reconcileBroadcastCounters(workspaceId, broadcastId).catch(() => undefined);
  }
  for (const [workspaceId, count] of byWorkspace) await tellOwners(workspaceId, count);
  return { unknown };
}
