import type { AutomationRepository, ExecutionRecord, WebhookEventRecord } from "../repository";
import { facebookReplyDeliveryKey } from "../facebook/runner";
import { lastInboundDmAt } from "./last-inbound-dm";
import { deliveryKeys } from "./outbound-delivery";
import { replyIdOf } from "./turn-order";

/**
 * How long past its claim lease a PROCESSING execution must sit before the
 * sweep takes it up. The queue gives an interrupted job to another worker,
 * which goes on once the lease is over, and deferred sends (quiet hours, rate
 * windows) release their claim, so nothing live holds a claim this long.
 */
export const STALE_EXECUTION_AFTER_MS = 10 * 60 * 1_000;
/** A run that began longer ago is given up: whatever stops the worker on it won't change. */
const GIVEN_UP_AFTER_MS = 2 * 60 * 60 * 1_000;

export const INTERRUPTED_BEFORE_SENDING = "Interrupted before sending";
export const INTERRUPTED_WHILE_SENDING = "Interrupted while sending - the reply may have gone out";
export const INTERRUPTED_UNKNOWN = "Interrupted before it finished";

/** Classic flows send their actions in order, so this bounds the probe. */
export const MAX_CLASSIC_ACTIONS = 20;

/**
 * The outbound-ledger keys this execution would have written, in send order,
 * or null when they cannot be derived from the execution alone.
 */
export function ledgerKeysFor(execution: Pick<ExecutionRecord, "dedupeKey" | "automationId" | "externalEventId">): ((index: number) => string | null) | null {
  const campaign = /^campaign:([^:]+):(.+)$/.exec(execution.dedupeKey);
  if (campaign) {
    const [, participantId, action] = campaign;
    return (index) => (index === 0 ? deliveryKeys.campaignAction(participantId, action) : null);
  }
  const id = replyIdOf(execution);
  return id ? (index) => deliveryKeys.classicAction(execution.automationId, id, index) : null;
}

function reachedMeta(state: string | undefined): boolean {
  return state === "SENT" || state === "UNKNOWN" || state === "CLAIMED";
}

/** "A few more seconds, please": worth nothing later, and not in the ledger. */
function isShortNotice(execution: ExecutionRecord): boolean {
  return /^campaign:[^:]+:cooldown_notice:/.test(execution.dedupeKey);
}

/** Whether the answer to a tap on a campaign's button went out, though its run was never closed. */
async function tapWasAnswered(repository: AutomationRepository, execution: ExecutionRecord): Promise<boolean> {
  const participantId = /^campaign:([^:]+):(?:follow_check|direct_delivery):/.exec(execution.dedupeKey)?.[1];
  if (!participantId) return false;
  const answers = await Promise.all(["final_delivery", `follow_prompt:${execution.externalEventId}`].map((action) =>
    repository.getOutboundDelivery(deliveryKeys.campaignAction(participantId, action))));
  return answers.some((answer) => answer?.state === "SENT");
}

/** The event of a run that is still worth an answer, or null. */
async function eventToTryAgain(repository: AutomationRepository, execution: ExecutionRecord, nowMs: number): Promise<WebhookEventRecord | null> {
  if (isShortNotice(execution) || nowMs - Date.parse(execution.createdAt) > GIVEN_UP_AFTER_MS) return null;
  const event = await repository.findWebhookEvent(execution.workspaceId, execution.externalEventId);
  // Handled to the end since, and this run was left as it is: nothing is due any more.
  if (!event || (event.processedAt && event.processedAt > execution.createdAt)) return null;
  // Whoever wrote again got the answer to that. An old message now would repeat
  // it, or count as the answer to a question asked in the meantime.
  const { accountId, recipientId } = event.payload;
  const written = (event.eventType === "message.received" || event.eventType === "quick_reply.received")
    && !execution.dedupeKey.startsWith("campaign:");
  if (written && typeof accountId === "string" && typeof recipientId === "string") {
    const latest = await lastInboundDmAt(repository, execution.workspaceId, accountId, recipientId);
    if (latest && latest > event.receivedAt) return null;
  }
  return event;
}

/**
 * A campaign step that is given up shows on the person's record too: the owner
 * finds it under Failed, and whoever comments or taps again starts anew.
 */
async function failCampaignStep(repository: AutomationRepository, execution: ExecutionRecord, reason: string): Promise<void> {
  const [, participantId, step] = /^campaign:([^:]+):(opening_reply|final_delivery)$/.exec(execution.dedupeKey) ?? [];
  if (step === "opening_reply") {
    await repository.transitionParticipant(participantId, ["COMMENT_MATCHED"], { state: "FAILED", openingStatus: "FAILED", openingError: reason });
  } else if (step === "final_delivery") {
    await repository.transitionParticipant(participantId, ["FOLLOW_VERIFIED"], { state: "FAILED", finalDeliveryStatus: "FAILED", finalDeliveryError: reason });
  }
}

async function interruptionReason(repository: AutomationRepository, execution: ExecutionRecord): Promise<string> {
  const keyAt = ledgerKeysFor(execution);
  if (!keyAt || isShortNotice(execution)) return INTERRUPTED_UNKNOWN;
  // Facebook Page replies share the classic dedupe key shape but keep their
  // own ledger row.
  if (execution.dedupeKey === `${execution.automationId}:${execution.externalEventId}`) {
    const pageReply = await repository.getOutboundDelivery(
      facebookReplyDeliveryKey(execution.automationId, execution.externalEventId),
    );
    if (pageReply) return reachedMeta(pageReply.state) ? INTERRUPTED_WHILE_SENDING : INTERRUPTED_BEFORE_SENDING;
  }
  for (let index = 0; index < MAX_CLASSIC_ACTIONS; index += 1) {
    const key = keyAt(index);
    if (!key) break;
    const delivery = await repository.getOutboundDelivery(key);
    if (!delivery) break;
    // Anything that reached (or may have reached) Meta.
    if (reachedMeta(delivery.state)) return INTERRUPTED_WHILE_SENDING;
  }
  return INTERRUPTED_BEFORE_SENDING;
}

/**
 * Takes up executions a worker claimed and nobody finished: after a restart or
 * crash mid-event the queue's own retry goes on with them, so here its job is
 * gone too, or it stopped the worker twice. `queueAgain` gives the event to a
 * worker once more; the send ledger still decides what goes out, so nothing
 * that reached the person, or may have, is repeated.
 *
 * What is not worth another try is marked FAILED with the reason. A FAILED
 * execution can no longer be claimed, so a late redelivery of the same event
 * cannot send twice either.
 */
export async function reconcileStaleExecutions(
  repository: AutomationRepository,
  nowIso: string,
  limit: number,
  queueAgain: (event: WebhookEventRecord) => Promise<boolean>,
): Promise<{ answered: number; queued: number; failed: number }> {
  const nowMs = Date.parse(nowIso);
  const cutoffIso = new Date(nowMs - STALE_EXECUTION_AFTER_MS).toISOString();
  const stale = await repository.listStaleExecutionClaims(cutoffIso, limit);
  const settled = { answered: 0, queued: 0, failed: 0 };
  for (const execution of stale) {
    if (await tapWasAnswered(repository, execution)) {
      await repository.completeExecution(execution.workspaceId, execution.dedupeKey, { status: "SENT" });
      settled.answered += 1;
      continue;
    }
    const event = await eventToTryAgain(repository, execution, nowMs);
    if (event && await queueAgain(event)) {
      settled.queued += 1;
      continue;
    }
    const reason = await interruptionReason(repository, execution);
    if (!await repository.failStaleExecutionClaim(execution.id, cutoffIso, reason)) continue;
    settled.failed += 1;
    await failCampaignStep(repository, execution, reason);
  }
  return settled;
}
