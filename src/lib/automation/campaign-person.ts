import { deliveryKeys } from "./outbound-delivery";
import type { AutomationParticipantRecord, AutomationRepository, CreateParticipantInput, ParticipantPatch, ParticipantState } from "../repository";

/** Why a comment got no reply; owners read it in the run history. */
export const ALREADY_REPLIED_REASON = "This automation replies once per person, and this person already got its message";

/** A comment's first message is on its way for about this long. Later it is waiting for something, or stuck. */
const ON_ITS_WAY_MS = 2 * 60_000;

/** How often a campaign looks again whether someone follows by now. After that, their taps get no answer. */
export const MAX_RECHECKS = 10;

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

/**
 * Whether a person who comments once more has had this campaign's message.
 * Where it failed on the way from there to the link, or their taps get no
 * answer any more, they start anew.
 */
export function hadTheMessage(record: Pick<AutomationParticipantRecord, "state" | "openingStatus" | "recheckCount">): boolean {
  const checkedOut = record.recheckCount >= MAX_RECHECKS && (record.state === "FOLLOW_REQUIRED" || record.state === "EXPIRED");
  return record.openingStatus === "SENT" && record.state !== "FAILED" && !checkedOut;
}

/** The records of other comments for which this campaign's first message reached a person, newest first. */
export async function reachedElsewhere(
  participant: AutomationParticipantRecord,
  personId: string,
  repository: AutomationRepository,
): Promise<AutomationParticipantRecord[]> {
  const reached = await repository.listCommenterParticipants(participant.workspaceId, participant.instagramAccountId, participant.sourceCommentId, personId);
  return reached.filter((other) => other.id !== participant.id && other.automationId === participant.automationId && other.openingStatus === "SENT");
}

/**
 * Starts a comment in a campaign that replies once per person, or returns null
 * when the person already had their turn. The unique key decides between two
 * comments that arrive together. A record that failed gives the turn back, so
 * whoever did not get the link may simply comment again.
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
    await giveTurnBack(holder, "They commented again, and this message went there", repository);
  }
  return null;
}

/** Ends the turn of a record that led nowhere. One that still waits to be sent is closed with it. */
async function giveTurnBack(holder: AutomationParticipantRecord, reason: string, repository: AutomationRepository): Promise<void> {
  await repository.transitionParticipant(holder.id, [holder.state], {
    ...(holder.state === "COMMENT_MATCHED" ? { state: "EXPIRED" as const, openingStatus: "SKIPPED", openingError: reason } : {}),
    oncePerPersonKey: null,
  });
}

/**
 * Moves the record of an earlier comment on for someone who tapped the button
 * in its message, though they may have commented again since. Both buttons stand
 * for the same link: when the newer message reached them too, the tap counts
 * for that one, whose record this returns. Otherwise the turn comes back to the
 * message they have. Null when the record is somewhere else by now.
 */
export async function continueEarlierComment(
  participant: AutomationParticipantRecord,
  personId: string,
  arrived: ParticipantPatch,
  repository: AutomationRepository,
): Promise<AutomationParticipantRecord | null> {
  const [newer] = await reachedElsewhere(participant, personId, repository);
  if (newer) return newer;
  const turn = turnOf(participant.automationId, personId);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const moved = await repository.transitionParticipant(participant.id, [participant.state], { ...arrived, oncePerPersonKey: turn });
    if (moved) return moved;
    const holder = await repository.findTurnHolder(turn);
    if (holder?.id === participant.id) return null;
    if (!holder) continue;
    if (holder.openingStatus === "SENT") return holder;
    // Its message is going out right now: they get that one as well.
    if (await hasHadTheirTurn(holder, repository)) return repository.transitionParticipant(participant.id, [participant.state], arrived);
    await giveTurnBack(holder, "They answered the message for an earlier comment", repository);
  }
  return null;
}

async function hasHadTheirTurn(holder: AutomationParticipantRecord, repository: AutomationRepository): Promise<boolean> {
  if (hadTheMessage(holder)) return true;
  if (holder.state !== "COMMENT_MATCHED" || holder.openingStatus !== "PENDING") return false;
  // Counted from its last step: the owner may have sent it on its way again.
  if (Date.now() - Date.parse(holder.updatedAt) < ON_ITS_WAY_MS) return true;
  const opening = await repository.getOutboundDelivery(deliveryKeys.campaignAction(holder.id, "opening_reply"));
  return opening?.state === "CLAIMED" || opening?.state === "SENT";
}
