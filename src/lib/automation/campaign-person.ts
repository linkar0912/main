import { deliveryKeys } from "./outbound-delivery";
import type { AutomationParticipantRecord, AutomationRepository, CreateParticipantInput, ParticipantState } from "../repository";

/** Why a comment got no reply; owners read it in the run history. */
export const ALREADY_REPLIED_REASON = "This automation replies once per person, and this person already got its message";

/** A comment's first message is on its way for about this long. Later it is waiting for something, or stuck. */
const ON_ITS_WAY_MS = 2 * 60_000;

/** The key of a person's one turn in a campaign; only one record at a time holds it. */
export function turnOf(automationId: string, personId: string): string {
  return `${automationId}:${personId}`;
}

/**
 * Who wrote the comment of a record, also when nothing has reached them yet.
 * Undefined when Instagram never said, null when Linkar no longer knows.
 */
export async function commenterOf(participant: AutomationParticipantRecord, repository: AutomationRepository): Promise<string | null | undefined> {
  if (participant.igScopedUserId) return participant.igScopedUserId;
  if (participant.oncePerPersonKey) return participant.oncePerPersonKey.slice(turnOf(participant.automationId, "").length);
  const comment = await repository.findWebhookEvent(participant.workspaceId, participant.sourceCommentId);
  if (!comment) return null;
  return typeof comment.payload.recipientId === "string" ? comment.payload.recipientId : undefined;
}

/** Whether nobody has written down that the first message arrived, and with whom. */
export function isWithoutFirstMessage(participant: { state: ParticipantState; openingStatus: string; igScopedUserId?: string | null }): boolean {
  return !participant.igScopedUserId
    && participant.openingStatus !== "SENT"
    && (participant.state === "COMMENT_MATCHED" || participant.state === "FAILED" || participant.state === "EXPIRED");
}

/** The record of another comment for which a person has this campaign's message already. */
export async function reachedElsewhere(
  participant: AutomationParticipantRecord,
  personId: string,
  repository: AutomationRepository,
): Promise<AutomationParticipantRecord | undefined> {
  const reached = await repository.listCommenterParticipants(participant.workspaceId, participant.instagramAccountId, participant.sourceCommentId, personId);
  return reached.find((other) => other.id !== participant.id && other.automationId === participant.automationId && other.openingStatus === "SENT");
}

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
    const started = await repository.createParticipant({ ...input, oncePerPersonKey: turnOf(input.automationId, personId) });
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
  // Counted from its last step: the owner may have sent it on its way again.
  if (Date.now() - Date.parse(holder.updatedAt) < ON_ITS_WAY_MS) return true;
  const opening = await repository.getOutboundDelivery(deliveryKeys.campaignAction(holder.id, "opening_reply"));
  return opening?.state === "CLAIMED" || opening?.state === "SENT";
}
