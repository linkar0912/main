import { unsealSecret } from "../security/secrets";
import type { AutomationRepository, MessagingWindow } from "../repository";
import type { MetaConnection } from "../meta/types";
import { logger } from "../logger";
import { isQuietNow, isWithinMessagingWindow, msUntilQuietEnd } from "../messaging-window";
import { deliveryKeys, executeOutboundDelivery } from "./outbound-delivery";
import { checkSendRateLimit } from "./send-rate-limiter";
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
const PLAN_LIMITED_HOLD_MS = 60 * 60 * 1_000;
/** How soon a step looks again while a teammate has the chat: they may hand it back any time. */
const TAKEOVER_HOLD_MS = 15 * 60 * 1_000;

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
 * for each ACTIVE enrollment whose nextSendAt has passed it DMs the current step, then
 * either schedules the next step or completes the enrollment. Suppressed contacts and
 * paused/deleted sequences are cancelled instead of messaged.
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
  if (!options.client || !options.tokenEncryptionKey) {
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

  for (const { enrollment, sequence, contact } of due) {
    if (await repository.getWorkspaceStatus(enrollment.workspaceId) !== "ACTIVE") continue;
    result.processed += 1;
    // Every move is a compare-and-set on the step this sweep read, so a
    // replica running the same sweep concurrently can never rewind (or
    // double-advance) the enrollment.
    const expectedStep = enrollment.currentStepIndex;

    // Quiet hours: hold the step (keep it due) until the window reopens.
    const messagingWindow = await messagingWindowFor(enrollment.workspaceId);
    if (messagingWindow && isQuietNow(new Date(), messagingWindow)) {
      await repository.advanceSequenceEnrollment(
        enrollment.id,
        enrollment.currentStepIndex,
        new Date(Date.now() + msUntilQuietEnd(new Date(), messagingWindow)).toISOString(),
        expectedStep,
      );
      continue;
    }

    if (contact.suppressedAt) {
      await repository.cancelEnrollmentsForContact(contact.id);
      result.cancelled += 1;
      continue;
    }

    // Meta's 24-hour messaging window. Sequence steps are scheduled in hours
    // (delayHours), so any step at 24h or beyond lands outside the window by
    // definition, and even a short step lands outside it whenever the contact
    // stopped replying. There is nothing to retry once the window shuts - the
    // enrollment is cancelled rather than held, so it cannot resume into a
    // policy-violating DM days later. The window runs from the person's last
    // inbound DM; with none on record it counts as closed.
    const lastInboundAt = await lastInboundDmAt(
      repository,
      enrollment.workspaceId,
      contact.instagramAccountId,
      contact.igScopedUserId,
    );
    if (!isWithinMessagingWindow(lastInboundAt)) {
      await repository.cancelEnrollmentsForContact(contact.id);
      logger.info("Sequence enrollment cancelled: 24-hour messaging window closed", {
        enrollmentId: enrollment.id,
        workspaceId: enrollment.workspaceId,
      });
      result.cancelled += 1;
      continue;
    }

    // A teammate has this chat: the step waits until it is Linkar's again, or
    // until the window above closes.
    if (contactAutomationsPaused(contact, Date.now())
      || await repository.hasPausedParticipant(enrollment.workspaceId, contact.instagramAccountId, contact.igScopedUserId)) {
      await repository.advanceSequenceEnrollment(
        enrollment.id,
        enrollment.currentStepIndex,
        new Date(Date.now() + TAKEOVER_HOLD_MS).toISOString(),
        expectedStep,
      );
      continue;
    }

    const step = sequence.steps[enrollment.currentStepIndex];
    if (!step) {
      await repository.advanceSequenceEnrollment(enrollment.id, sequence.steps.length, null, expectedStep);
      result.cancelled += 1;
      continue;
    }

    const mapping = await repository.findWorkspaceByInstagramAccount(contact.instagramAccountId);
    if (!mapping || mapping.workspaceId !== enrollment.workspaceId) {
      await repository.cancelEnrollmentsForContact(contact.id);
      result.cancelled += 1;
      continue;
    }

    // The plan has no room for this account: hold the step, like quiet hours
    // do. It ends by itself once the 24-hour window closes.
    if (mapping.connection.planLimitedAt) {
      await repository.advanceSequenceEnrollment(
        enrollment.id,
        enrollment.currentStepIndex,
        new Date(Date.now() + PLAN_LIMITED_HOLD_MS).toISOString(),
        expectedStep,
      );
      continue;
    }

    // Per-account send ceiling; hold the step (keep it due) rather than
    // burning it, so a busy account resumes the sequence instead of skipping.
    const rateLimit = await checkSendRateLimit(mapping.connection.igUserId, "direct_message");
    if (!rateLimit.allowed) {
      await repository.advanceSequenceEnrollment(
        enrollment.id,
        enrollment.currentStepIndex,
        new Date(Date.now() + rateLimit.retryAfterMs).toISOString(),
        expectedStep,
      );
      continue;
    }

    const connection: MetaConnection = {
      igUserId: mapping.connection.igUserId,
      accessToken: unsealSecret(mapping.connection.accessTokenEncrypted, options.tokenEncryptionKey),
    };
    const delivery = await executeOutboundDelivery({
      deliveryKey: deliveryKeys.sequenceStep(enrollment.id, step.id),
      workspaceId: enrollment.workspaceId,
      sequenceEnrollmentId: enrollment.id,
      instagramAccountId: contact.instagramAccountId,
      recipientId: contact.igScopedUserId,
      kind: "SEQUENCE_STEP",
      payload: { type: "text", text: personalize(step.text, { username: contact.instagramUsername ?? "there" }) },
      claimLeaseMs: options.claimLeaseMs ?? 30_000,
      repository,
    }, async (payload) => {
      const response = await options.client!.sendDirectMessage(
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
        await repository.advanceSequenceEnrollment(
          enrollment.id,
          enrollment.currentStepIndex,
          new Date(Date.now() + SEQUENCE_RETRY_BACKOFF_MS).toISOString(),
          expectedStep,
        );
      }
      continue;
    }

    result.sent += 1;
    const nextIndex = enrollment.currentStepIndex + 1;
    const nextStep = sequence.steps[nextIndex];
    if (!nextStep) {
      await repository.advanceSequenceEnrollment(enrollment.id, nextIndex, null, expectedStep);
      continue;
    }
    // Schedule relative to when this step was due (not wall-clock now) so a
    // late sweep does not stretch the gap after the next step.
    const baseMs = Number.isFinite(Date.parse(enrollment.nextSendAt ?? ""))
      ? Date.parse(enrollment.nextSendAt!)
      : Date.now();
    await repository.advanceSequenceEnrollment(
      enrollment.id,
      nextIndex,
      new Date(baseMs + nextStep.delayHours * 3_600_000).toISOString(),
      expectedStep,
    );
  }

  return result;
}
