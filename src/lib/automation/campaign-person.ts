import { deliveryKeys } from "./outbound-delivery";
import type { AutomationParticipantRecord, AutomationRepository, CreateParticipantInput } from "../repository";

/** Why a comment got no reply; owners read it in the run history. */
export const ALREADY_REPLIED_REASON = "This automation replies once per person, and this person already got its message";

/** A new comment's first message is on its way for about this long. Later it is waiting for something, or stuck. */
const ON_ITS_WAY_MS = 2 * 60_000;

/**
 * Starts a comment in a campaign that replies once per person, or returns null
 * when the person already had their turn. The unique key decides between two
 * comments that arrive together. A record whose message never reached the
 * person gives the turn back, so whoever got nothing may simply comment again.
 */
export async function startOncePerPerson(
  repository: AutomationRepository,
  input: CreateParticipantInput,
  personId: string,
): Promise<{ created: boolean; record: AutomationParticipantRecord } | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const started = await repository.createParticipant({ ...input, oncePerPersonKey: `${input.automationId}:${personId}` });
    const { created, record: holder } = started;
    if (created || holder.sourceCommentId === input.sourceCommentId) return started;
    if (await hasHadTheirTurn(holder, repository)) return null;
    // One that still waits is closed with it: the new comment gets the message.
    await repository.transitionParticipant(holder.id, [holder.state], {
      ...(holder.state === "COMMENT_MATCHED"
        ? { state: "EXPIRED" as const, openingStatus: "SKIPPED", openingError: "They commented again, and this message went there" }
        : {}),
      oncePerPersonKey: null,
    });
  }
  return null;
}

async function hasHadTheirTurn(holder: AutomationParticipantRecord, repository: AutomationRepository): Promise<boolean> {
  if (holder.openingStatus === "SENT") return true;
  if (holder.state !== "COMMENT_MATCHED" || holder.openingStatus !== "PENDING") return false;
  if (Date.now() - Date.parse(holder.createdAt) < ON_ITS_WAY_MS) return true;
  const opening = await repository.getOutboundDelivery(deliveryKeys.campaignAction(holder.id, "opening_reply"));
  return opening?.state === "CLAIMED" || opening?.state === "SENT";
}
