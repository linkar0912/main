import { unsealSecret } from "../security/secrets";
import type { AutomationRepository, DueSequenceSend, MessagingWindow } from "../repository";
import type { MetaConnection } from "../meta/types";
import { logger } from "../logger";
import { isQuietNow, msUntilQuietEnd, msUntilWindowCloses } from "../messaging-window";
import { deliveryKeys, executeOutboundDelivery } from "./outbound-delivery";
import { checkSendRateLimit } from "./send-rate-limiter";
import { spreadWait } from "./send-deferral";
import { lastInboundDmAt } from "./last-inbound-dm";
import { contactAutomationsPaused } from "./manual-reply";
import { personalize } from "./personalize";

export type SequenceRunnerClient = {
  sendDirectMessage: (
    connection: MetaConnection,
    recipientId: string,
    message: { type: "text"; text: string },
  ) => Promise<unknown>;
};

export type SequenceRunnerOptions = {
  client?: SequenceRunnerClient;
  tokenEncryptionKey?: string;
  /** Max sends per sweep - keeps the scheduler polite on shared hosts. */
  batchSize?: number;
  claimLeaseMs?: number;
};

export const SEQUENCE_BATCH_SIZE = 25;
const SEQUENCE_RETRY_BACKOFF_MS = 2 * 60 * 1_000;
/**
 * How long a step waits when only the customer can clear the way: a teammate
 * who has the chat, an expired connection, the plan's limits, a connection
 * that cannot be read. Long enough that one customer's waiting steps never
 * crowd out everyone else's.
 */
const SEQUENCE_HOLD_MS = 15 * 60 * 1_000;

export type SequenceSweepResult = {
  /** Due rows this sweep read; equal to the batch size when more are waiting. */
  fetched: number;
  processed: number;
  sent: number;
  failed: number;
  cancelled: number;
};

/**
 * Delivers every sequence step that is due. Runs on a short interval from the worker:
 * for each ACTIVE enrollment whose nextSendAt has passed it DMs the next step, then
 * either schedules the one after it or completes the enrollment. A step that cannot
 * go out right now is held; the enrollment is cancelled when the contact opted out,
 * the 24-hour window closed, or Meta refused the message for good.
 */
export async function processDueSequences(
  repository: AutomationRepository,
  options: SequenceRunnerOptions,
): Promise<SequenceSweepResult> {
  const result: SequenceSweepResult = { fetched: 0, processed: 0, sent: 0, failed: 0, cancelled: 0 };
  const due = await repository.listDueSequenceSends(new Date().toISOString(), options.batchSize ?? SEQUENCE_BATCH_SIZE);
  result.fetched = due.length;
  if (due.length === 0) return result;

  // Without Meta credentials there is nothing to deliver - leave everything as-is
  // so a configured deployment picks the work up instead of failing it here.
  const { client, tokenEncryptionKey } = options;
  if (!client || !tokenEncryptionKey) {
    logger.warn("Sequence sweep skipped: Meta client is not configured");
    return result;
  }

  // A sweep spans every workspace with due steps, so the window must be resolved per
  // workspace - reusing one tenant's window would either DM through another tenant's
  // quiet hours or hold a tenant that has none. Cached for the length of the sweep.
  const windowCache = new Map<string, MessagingWindow | null>();
  const messagingWindowFor = async (workspaceId: string): Promise<MessagingWindow | null> => {
    const cached = windowCache.get(workspaceId);
    if (cached !== undefined) return cached;
    const resolved = await repository.getMessagingWindow(workspaceId).catch(() => null);
    windowCache.set(workspaceId, resolved);
    return resolved;
  };

  for (const send of due) {
    try {
      if (await repository.getWorkspaceStatus(send.enrollment.workspaceId) !== "ACTIVE") continue;
      result.processed += 1;
      await deliverDueStep(send, { repository, client, tokenEncryptionKey, claimLeaseMs: options.claimLeaseMs, messagingWindowFor, result });
    } catch (error) {
      // One person's step must never stop everyone behind it. It goes to the
      // back of the line, where the 24-hour check ends it if nothing changes.
      const { enrollment } = send;
      result.failed += 1;
      logger.warn("Sequence step held after an error", {
        enrollmentId: enrollment.id,
        workspaceId: enrollment.workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
      await repository.advanceSequenceEnrollment(
        enrollment.id,
        enrollment.currentStepIndex,
        new Date(Date.now() + SEQUENCE_HOLD_MS).toISOString(),
        enrollment.currentStepIndex,
      ).catch(() => false);
    }
  }

  return result;
}

/**
 * The steps this person already got. The stored position only tells while the
 * steps are the ones they joined with; after an edit the ledger knows, so a
 * removed or moved step never makes anyone miss a message.
 */
async function sentStepIds(repository: AutomationRepository, { enrollment, sequence }: DueSequenceSend): Promise<Set<string>> {
  if (enrollment.currentStepIndex === 0) return new Set();
  if (sequence.updatedAt < enrollment.enrolledAt) {
    return new Set(sequence.steps.slice(0, enrollment.currentStepIndex).map((step) => step.id));
  }
  const deliveries = await Promise.all(sequence.steps.map(async (step) => ({
    id: step.id,
    delivery: await repository.getOutboundDelivery(deliveryKeys.sequenceStep(enrollment.id, step.id)),
  })));
  return new Set(deliveries.filter(({ delivery }) => delivery?.state === "SENT").map(({ id }) => id));
}

async function deliverDueStep(send: DueSequenceSend, context: {
  repository: AutomationRepository;
  client: SequenceRunnerClient;
  tokenEncryptionKey: string;
  claimLeaseMs?: number;
  messagingWindowFor: (workspaceId: string) => Promise<MessagingWindow | null>;
  result: SequenceSweepResult;
}): Promise<void> {
  const { enrollment, sequence } = send;
  const { repository, client, result } = context;
  // Read again: a STOP may have come in while the people before this one got their message.
  const contact = await repository.getContact(enrollment.workspaceId, send.contact.instagramAccountId, send.contact.igScopedUserId);
  if (!contact) return;
  if (contact.suppressedAt) {
    await repository.cancelEnrollmentsForContact(contact.id);
    result.cancelled += 1;
    return;
  }

  // Meta's 24-hour messaging window, from the person's last inbound DM; with
  // none on record it counts as closed. There is nothing to retry once it
  // shuts, so this enrollment ends rather than resuming into a
  // policy-violating DM days later. The contact's other sequences get the same
  // check when their own steps are due: the person may have written by then.
  const closesInMs = msUntilWindowCloses(await lastInboundDmAt(
    repository,
    enrollment.workspaceId,
    contact.instagramAccountId,
    contact.igScopedUserId,
  ));
  if (closesInMs === 0) {
    await repository.cancelSequenceEnrollment(enrollment.id);
    logger.info("Sequence enrollment cancelled: 24-hour messaging window closed", {
      enrollmentId: enrollment.id,
      workspaceId: enrollment.workspaceId,
    });
    result.cancelled += 1;
    return;
  }

  // Every move is a compare-and-set on the position this sweep read, so a
  // replica running the same sweep concurrently can never rewind (or
  // double-advance) the enrollment.
  const position = enrollment.currentStepIndex;
  const hold = (nextSendAtMs: number) =>
    repository.advanceSequenceEnrollment(enrollment.id, position, new Date(nextSendAtMs).toISOString(), position);
  const holdFor = (waitMs: number) => hold(Date.now() + spreadWait(waitMs, closesInMs - 60_000));

  // Quiet hours: hold the step (keep it due) until the window reopens.
  const messagingWindow = await context.messagingWindowFor(enrollment.workspaceId);
  if (messagingWindow && isQuietNow(new Date(), messagingWindow)) {
    await holdFor(msUntilQuietEnd(new Date(), messagingWindow));
    return;
  }

  // A teammate has this chat: the step waits until it is Linkar's again, or
  // until the window above closes.
  if (contactAutomationsPaused(contact, Date.now())
    || await repository.hasPausedParticipant(enrollment.workspaceId, contact.instagramAccountId, contact.igScopedUserId)) {
    await holdFor(SEQUENCE_HOLD_MS);
    return;
  }

  const sent = await sentStepIds(repository, send);
  const [step, nextStep] = sequence.steps.filter((candidate) => !sent.has(candidate.id));
  if (!step) {
    await repository.advanceSequenceEnrollment(enrollment.id, position, null, position);
    result.cancelled += 1;
    return;
  }

  // An expired or disconnected account: the step waits for the reconnect. One
  // the plan has no room for waits the same way.
  const mapping = await repository.findWorkspaceByInstagramAccount(contact.instagramAccountId);
  if (!mapping || mapping.workspaceId !== enrollment.workspaceId || mapping.connection.planLimitedAt) {
    await holdFor(SEQUENCE_HOLD_MS);
    return;
  }

  // Per-account send ceiling; hold the step (keep it due) rather than
  // burning it, so a busy account resumes the sequence instead of skipping.
  const rateLimit = await checkSendRateLimit(mapping.connection.igUserId, "direct_message");
  if (!rateLimit.allowed) {
    await holdFor(rateLimit.retryAfterMs);
    return;
  }

  const connection: MetaConnection = {
    igUserId: mapping.connection.igUserId,
    accessToken: unsealSecret(mapping.connection.accessTokenEncrypted, context.tokenEncryptionKey),
  };
  const delivery = await executeOutboundDelivery({
    deliveryKey: deliveryKeys.sequenceStep(enrollment.id, step.id),
    workspaceId: enrollment.workspaceId,
    sequenceEnrollmentId: enrollment.id,
    instagramAccountId: contact.instagramAccountId,
    recipientId: contact.igScopedUserId,
    kind: "SEQUENCE_STEP",
    payload: { type: "text", text: personalize(step.text, { username: contact.instagramUsername ?? "there" }) },
    claimLeaseMs: context.claimLeaseMs ?? 30_000,
    repository,
  }, async (payload) => {
    const response = await client.sendDirectMessage(
      connection,
      contact.igScopedUserId,
      payload as { type: "text"; text: string },
    );
    const messageId = typeof response === "object" && response !== null
      && "message_id" in response && typeof response.message_id === "string"
      ? response.message_id
      : undefined;
    return { id: messageId };
  });
  if (delivery.status === "FAILED" && delivery.reason === "QUOTA_REJECTED") {
    // The plan's monthly limit: an upgrade lets the step out.
    result.failed += 1;
    await holdFor(SEQUENCE_HOLD_MS);
    return;
  }
  if (delivery.status !== "SENT") {
    if (delivery.status === "FAILED" || delivery.status === "UNKNOWN") {
      logger.warn("Sequence step delivery did not complete", {
        enrollmentId: enrollment.id,
        status: delivery.status,
      });
      // Terminal outcomes would otherwise leave the enrollment stuck re-reading
      // the same dead delivery on every sweep - cancel this enrollment. The
      // contact's other sequences have their own steps and stay untouched.
      if (delivery.status === "UNKNOWN" || !delivery.retryable) {
        await repository.cancelSequenceEnrollment(enrollment.id);
      }
      result.failed += 1;
    }
    if (delivery.status === "BUSY" || (delivery.status === "FAILED" && delivery.retryable)) {
      // Back the step off briefly instead of leaving it at the head of the due
      // queue, where it would be retried immediately and crowd out steps
      // that can actually go out.
      await hold(Date.now() + SEQUENCE_RETRY_BACKOFF_MS);
    }
    return;
  }

  result.sent += 1;
  if (!nextStep) {
    await repository.advanceSequenceEnrollment(enrollment.id, position + 1, null, position);
    return;
  }
  // Schedule relative to when this step was due (not wall-clock now) so a
  // late sweep does not stretch the gap after the next step.
  const baseMs = Number.isFinite(Date.parse(enrollment.nextSendAt ?? ""))
    ? Date.parse(enrollment.nextSendAt!)
    : Date.now();
  // After a long pause the missed steps would otherwise follow each other within minutes.
  const delayMs = nextStep.delayHours * 3_600_000;
  await repository.advanceSequenceEnrollment(
    enrollment.id,
    position + 1,
    new Date(Math.max(baseMs + delayMs, Date.now() + delayMs / 2)).toISOString(),
    position,
  );
}
