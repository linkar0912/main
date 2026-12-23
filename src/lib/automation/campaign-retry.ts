import { createId } from "../id";
import { logger } from "../logger";
import { MESSAGING_WINDOW_MS } from "../messaging-window";
import type { AutomationParticipantRecord, AutomationRecord, AutomationRepository, ParticipantPatch, ParticipantState } from "../repository";
import {
  automationIsLive,
  mayHaveArrived,
  OPEN_STATES,
  PRIVATE_REPLY_EXPIRED_ERROR,
  PRIVATE_REPLY_WINDOW_MS,
  processExistingCampaignParticipant,
  processPendingCampaignInteraction,
  reopenForTap,
  reopenStep,
  type CampaignMapping,
  type CampaignRunnerOptions,
} from "./campaign-runner";
import { commenterOf, hadTheMessage, MAX_RECHECKS, reachedElsewhere, turnOf } from "./campaign-person";
import { lastInboundDmAt } from "./last-inbound-dm";
import { contactAutomationsPaused } from "./manual-reply";
import { deliveryKeys } from "./outbound-delivery";
import { createInteractionPayload } from "./postback";
import { findSendDeferral } from "./send-deferral";
import type { NormalizedEvent } from "./types";

/** What became of the owner's "Retry delivery", with a sentence for them. */
export type RetryResult = {
  /** `refused`: nothing was tried, and nothing changed. `pending`: the person tapped just now, and that goes first. */
  outcome: "sent" | "failed" | "refused" | "pending";
  message: string;
};

const MAY_HAVE_ARRIVED = "Instagram may have delivered this message already, so Linkar won't send it twice.";
const COMMENT_BRINGS_IT = `${MAY_HAVE_ARRIVED} If they comment again, they get it again.`;
const TAP_BRINGS_IT = `${MAY_HAVE_ARRIVED} If they tap the button in their chat again, they get it again.`;
const OVER_PLAN = "Your plan has room for fewer accounts, so this one doesn't reply for now. Upgrade or disconnect another account, then retry.";
const TEAM_HAS_THE_CHAT = "Your team is handling this conversation, so automated messages are paused for this person. Resume automations for them in the inbox, then retry.";
const ALREADY_RETRYING = "This delivery is being retried already.";
const HAS_THE_MESSAGE = "This automation replies once per person, and this person has its message already, for another comment.";
const NEWER_COMMENT_COUNTS = "This automation replies once per person, and this person commented again since. If that comment failed too, retry it instead.";
const COMMENTER_UNKNOWN = "Linkar no longer knows who wrote this comment, so it can't tell whether they have the message already.";

/**
 * Sends the step a person's campaign failed on once more, now, and says how it
 * went. It is one attempt: whatever does not go out is Failed again, with the
 * reason, so the owner sees the truth and can press the button again. Steps
 * that arrived, or may have, are never repeated.
 */
export async function retryCampaignParticipant(
  participant: AutomationParticipantRecord,
  automation: AutomationRecord,
  mapping: CampaignMapping,
  repository: AutomationRepository,
  options: CampaignRunnerOptions & { interactionSecret: string },
): Promise<RetryResult> {
  const refused = (message: string): RetryResult => ({ outcome: "refused", message });
  if (participant.state !== "FAILED") return refused("Only failed deliveries can be retried.");
  if (!automationIsLive(automation)) return refused("Turn this automation on, then retry.");
  if (mapping.connection.planLimitedAt) return refused(OVER_PLAN);
  const { workspaceId, instagramAccountId, igScopedUserId } = participant;
  const person = await commenterOf(participant, repository);
  const [contact, holds] = person
    ? await Promise.all([
      repository.getContact(workspaceId, instagramAccountId, person),
      repository.getPersonHolds(workspaceId, instagramAccountId, person),
    ])
    : [null, null];
  if (contact?.suppressedAt || holds?.optedOut) return refused("This person asked not to get automated messages.");
  if (holds?.paused || contactAutomationsPaused(contact, Date.now())) return refused(TEAM_HAS_THE_CHAT);

  const attempt = { ...options, activeAutomations: [automation], finalAttempt: true, ownerRetry: true };
  const { definition } = automation;
  const oncePerPerson = person && definition.version === 2 && definition.trigger.replyOncePerUser !== false ? person : undefined;
  if (participant.openingStatus !== "SENT") {
    if (Date.now() - Date.parse(participant.createdAt) > PRIVATE_REPLY_WINDOW_MS) return refused(`${PRIVATE_REPLY_EXPIRED_ERROR}.`);
    if (person === null) return refused(COMMENTER_UNKNOWN);
    if (oncePerPerson && (await reachedElsewhere(participant, oncePerPerson, repository)).length > 0) return refused(HAS_THE_MESSAGE);
    if (!await reopenStep(participant, "opening_reply", repository)) return refused(COMMENT_BRINGS_IT);
    const publicReplyAgain = participant.publicReplyStatus === "FAILED" && await reopenStep(participant, "public_reply", repository);
    // Their turn goes with it, so that a comment that comes in right now can't start a second message.
    const turn = oncePerPerson && turnOf(automation.id, oncePerPerson);
    const rearmed = await repository.transitionParticipant(participant.id, ["FAILED"], {
      state: "COMMENT_MATCHED",
      openingStatus: "PENDING",
      openingError: undefined,
      ...(publicReplyAgain ? { publicReplyStatus: "PENDING", publicReplyError: undefined } : {}),
      ...(turn ? { oncePerPersonKey: turn } : {}),
    });
    if (!rearmed) {
      const now = await repository.getParticipantById(participant.id);
      if (!oncePerPerson || now?.oncePerPersonKey === turn) return refused(ALREADY_RETRYING);
      return refused((await reachedElsewhere(participant, oncePerPerson, repository)).length > 0 ? HAS_THE_MESSAGE : NEWER_COMMENT_COUNTS);
    }
    return attemptOnce(
      rearmed,
      ["COMMENT_MATCHED"],
      repository,
      () => processExistingCampaignParticipant(rearmed, mapping, repository, { ...attempt, requireActiveAutomation: true }, automation),
      (reason) => ({ state: "FAILED", openingStatus: "FAILED", openingError: reason }),
    );
  }

  // They have the first message, so it failed after a tap: that tap is answered again.
  if (!igScopedUserId || !participant.messagingWindowExpiresAt) {
    return refused("This person has the first message. The next one goes out when they tap its button.");
  }
  if (oncePerPerson && (await reachedElsewhere(participant, oncePerPerson, repository)).some(hadTheMessage)) return refused(HAS_THE_MESSAGE);
  const final = await repository.getOutboundDelivery(deliveryKeys.campaignAction(participant.id, "final_delivery"));
  if ((final && final.state !== "FAILED") || mayHaveArrived(participant.finalDeliveryError)) return refused(TAP_BRINGS_IT);
  const tappedAt = Date.parse(participant.messagingWindowExpiresAt) - MESSAGING_WINDOW_MS;
  const wroteAt = Date.parse(await lastInboundDmAt(repository, workspaceId, instagramAccountId, igScopedUserId) ?? "");
  const openedAt = Number.isFinite(wroteAt) ? Math.max(tappedAt, wroteAt) : tappedAt;
  if (Date.now() >= openedAt + MESSAGING_WINDOW_MS) {
    return refused("Instagram only lets Linkar write to someone within 24 hours of their last message or tap. The button in their chat still works: when they tap it, the link goes out.");
  }
  if (participant.recheckCount >= MAX_RECHECKS) {
    return refused(`Linkar checked ${MAX_RECHECKS} times whether this person follows you, and stops there. If they comment again, they start anew.`);
  }
  const action = participant.followStatus === undefined ? "opt_in" : "recheck";
  const tap: NormalizedEvent = {
    id: createId("evt"),
    accountId: instagramAccountId,
    type: "postback.received",
    text: "",
    recipientId: igScopedUserId,
    interactionPayload: createInteractionPayload({ participantId: participant.id, action }, options.interactionSecret),
    timestamp: openedAt,
  };
  const reopened = await reopenForTap(participant, tap, repository, action);
  if (!reopened) return refused(ALREADY_RETRYING);
  return attemptOnce(
    reopened,
    OPEN_STATES,
    repository,
    () => processPendingCampaignInteraction(tap, mapping, repository, attempt),
    (reason) => ({ state: "FAILED", finalDeliveryError: reason }),
  );
}

async function attemptOnce(
  participant: AutomationParticipantRecord,
  /** Where the record is until the step went out. */
  before: ParticipantState[],
  repository: AutomationRepository,
  send: () => Promise<unknown>,
  failure: (reason: string) => ParticipantPatch,
): Promise<RetryResult> {
  try {
    await send();
  } catch (error) {
    const deferral = findSendDeferral(error);
    const minutes = deferral ? Math.ceil(deferral.delayMs / 60_000) : 0;
    const reason = deferral
      ? `${sentence(deferral.message)} Try again in about ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`
      : "Something went wrong on our side";
    const failed = await repository.transitionParticipant(participant.id, before, failure(reason));
    if (failed && !deferral) throw error;
    if (failed) return { outcome: "failed", message: `It didn't go out: ${reason}` };
    // The message did go out. What did not is the public reply next to it.
    logger.warn("A campaign message went out on retry, but not everything next to it", {
      participantId: participant.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const after = await repository.getParticipantById(participant.id) ?? participant;
  switch (after.state) {
    case "LINK_SENT":
      return { outcome: "sent", message: "Sent. They have the link now." };
    case "OPENING_SENT":
      return { outcome: "sent", message: "Sent. They have the first message now." };
    case "FOLLOW_REQUIRED":
      return { outcome: "sent", message: "They don't follow you yet, so Linkar asked them to follow first." };
    case "FAILED": {
      const reason = after.openingStatus === "SENT" ? after.finalDeliveryError ?? after.followCheckError : after.openingError;
      return { outcome: "failed", message: `It didn't go out: ${sentence(reason ?? "Something went wrong on our side")}` };
    }
    default:
      return { outcome: "pending", message: "It's on its way. Refresh in a minute to see how it went." };
  }
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
