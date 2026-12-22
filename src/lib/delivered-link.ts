import { deliveryKeys } from "./automation/outbound-delivery";
import type { FlowDefinition } from "./automation/types";
import type { AutomationRepository } from "./repository";

/**
 * States of a send in which the DM may be in the person's chat. UNKNOWN and
 * CLAIMED count: Meta can accept a message and our call still time out, and a
 * tap on the link is itself the proof that it arrived.
 */
const MAY_HAVE_ARRIVED: ReadonlySet<string> = new Set(["SENT", "UNKNOWN", "CLAIMED"]);
/** Newest versions looked through for one with a link; the newest nearly always has it. */
const VERSIONS_TO_SEARCH = 10;

export type DeliveredLink = {
  workspaceId: string;
  automationId: string;
  /** Undefined once the automation is deleted. */
  automationStatus?: string;
  targetUrl: string;
};

function linkIn(definition: FlowDefinition | undefined): string | undefined {
  return definition?.version === 2 ? definition.delivery.url || undefined : undefined;
}

/**
 * Where the link in a campaign DM leads, for as long as the workspace exists.
 *
 * The person's own record goes after 90 days or together with its automation,
 * and says "failed" about a message whose outcome we never heard. The send
 * ledger and the automation's saved versions outlive all of that. An automation
 * that still exists decides with its current link, so a corrected link also
 * corrects messages already sent.
 */
export async function findDeliveredLink(
  repository: AutomationRepository,
  participantId: string,
): Promise<DeliveredLink | null> {
  const participant = await repository.getParticipantById(participantId);
  let sent = participant?.state === "LINK_SENT"
    ? { workspaceId: participant.workspaceId, automationId: participant.automationId }
    : null;
  if (!sent) {
    const delivery = await repository.getOutboundDelivery(deliveryKeys.campaignAction(participantId, "final_delivery"));
    if (!delivery?.automationId || !MAY_HAVE_ARRIVED.has(delivery.state)) return null;
    sent = { workspaceId: delivery.workspaceId, automationId: delivery.automationId };
  }

  // A suspended or deletion-pending workspace stops serving its links, the
  // same rule /r/[slug] applies.
  const [workspaceStatus, automation] = await Promise.all([
    repository.getWorkspaceStatus(sent.workspaceId),
    repository.getAutomation(sent.workspaceId, sent.automationId),
  ]);
  if (workspaceStatus !== "ACTIVE") return null;
  let targetUrl = linkIn(automation?.definition);
  if (!targetUrl) {
    const versions = await repository.listAutomationVersions(sent.workspaceId, sent.automationId, VERSIONS_TO_SEARCH);
    targetUrl = versions.map((version) => linkIn(version.definition)).find(Boolean);
  }
  return targetUrl ? { ...sent, automationStatus: automation?.status, targetUrl } : null;
}
