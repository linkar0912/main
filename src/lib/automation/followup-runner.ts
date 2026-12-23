import type { AutomationRepository, OutboundDeliveryResultCode } from "../repository";
import { unsealSecret } from "../security/secrets";
import type { MetaConnection } from "../meta/types";
import { MetaApiError } from "../meta/client";
import { logger } from "../logger";
import type { FlowFollowUpJob } from "../queue";
import { executeOutboundDelivery } from "./outbound-delivery";
import { isQuietNow, isWithinMessagingWindow, msUntilQuietEnd, msUntilWindowCloses } from "../messaging-window";
import { checkSendRateLimit } from "./send-rate-limiter";
import { SendDeferredError } from "./send-deferral";
import { lastInboundDmAt } from "./last-inbound-dm";
import { contactAutomationsPaused } from "./manual-reply";
import { ACCOUNT_OVER_LIMIT } from "../entitlements/error";
import { currentReminder } from "./reminder";

export type FlowFollowUpRunnerOptions = {
  client?: {
    sendDirectMessage: (
      connection: MetaConnection,
      recipientId: string,
      message: FlowFollowUpJob["message"],
    ) => Promise<unknown>;
  };
  tokenEncryptionKey?: string;
  finalAttempt?: boolean;
  claimLeaseMs?: number;
  /** When the reminder was scheduled (ms). Someone who wrote after that has replied. */
  queuedAt?: number;
};

async function markKnownOutcome(
  repository: AutomationRepository,
  job: FlowFollowUpJob,
  error: string,
  resultCode: Extract<OutboundDeliveryResultCode, "SUPPRESSED" | "WINDOW_CLOSED" | "PROVIDER_REJECTED">,
  ensureLedgerRow = true,
): Promise<void> {
  // The ledger row may not exist yet - skips can happen on the very first
  // processing pass, so ensure it before claiming. Not for a recipient whose
  // contact is gone (deleted on request): recreating a row would put their
  // identifier back into the ledger, and there is nothing left to deliver.
  if (ensureLedgerRow) {
    await repository.ensureOutboundDelivery({
      deliveryKey: job.deliveryKey,
      workspaceId: job.workspaceId,
      automationId: job.automationId,
      instagramAccountId: job.instagramAccountId,
      recipientId: job.recipientId,
      kind: "FLOW_FOLLOWUP",
      payload: { ...job.message },
    });
  } else if (!await repository.getOutboundDelivery(job.deliveryKey)) {
    return;
  }
  const owner = `followup_guard:${job.deliveryKey}`;
  const claim = await repository.claimOutboundDelivery(
    job.deliveryKey,
    owner,
    new Date(Date.now() + 30_000).toISOString(),
  );
  if (claim.claimed) {
    await repository.failOutboundDelivery(job.deliveryKey, owner, error, false, resultCode);
  }
}

/**
 * Delivers one scheduled flow follow-up through its ledger row. Skips - never
 * retries - when the automation was paused/deleted, the owner removed the
 * reminder, the person replied or opted out, a teammate took over the chat, or
 * the 24-hour messaging window closed while the nudge waited in the queue.
 */
export async function processFlowFollowUp(
  job: FlowFollowUpJob,
  repository: AutomationRepository,
  options: FlowFollowUpRunnerOptions,
): Promise<void> {
  const persisted = await repository.getOutboundDelivery(job.deliveryKey);
  if (persisted && (persisted.workspaceId !== job.workspaceId || persisted.automationId !== job.automationId)) {
    throw new Error("Flow follow-up record does not match the job");
  }

  const skip = async (
    error: string,
    resultCode: "SUPPRESSED" | "WINDOW_CLOSED" | "PROVIDER_REJECTED",
    ensureLedgerRow = true,
  ) => {
    await markKnownOutcome(repository, job, error, resultCode, ensureLedgerRow);
    logger.info("Flow follow-up skipped", {
      workspaceId: job.workspaceId,
      automationId: job.automationId,
      reason: resultCode,
    });
  };

  if (await repository.getWorkspaceStatus(job.workspaceId) !== "ACTIVE") {
    await skip("Workspace is not active", "SUPPRESSED");
    return;
  }

  const automation = await repository.getAutomation(job.workspaceId, job.automationId);
  if (!automation || automation.status !== "ACTIVE") {
    await skip("Automation is not active", "SUPPRESSED");
    return;
  }
  const { definition } = automation;
  const message = currentReminder(job, definition.version === 1 ? definition.followUps ?? [] : []);
  if (!message) {
    await skip("The reminder was changed or removed", "SUPPRESSED");
    return;
  }

  const contact = await repository.getContact(job.workspaceId, job.instagramAccountId, job.recipientId);
  if (contact?.suppressedAt) {
    await skip("Recipient is suppressed", "SUPPRESSED");
    return;
  }
  if (!contact) {
    await skip("Recipient no longer exists", "WINDOW_CLOSED", false);
    return;
  }
  if (contactAutomationsPaused(contact, Date.now())
    || await repository.hasPausedParticipant(job.workspaceId, job.instagramAccountId, job.recipientId)) {
    await skip("A teammate has taken over this chat", "SUPPRESSED");
    return;
  }
  // The window runs from the person's last inbound DM; with none on record it
  // counts as closed.
  const lastInboundAt = await lastInboundDmAt(repository, job.workspaceId, job.instagramAccountId, job.recipientId);
  const answeredAt = job.answeredAt ?? options.queuedAt;
  if (answeredAt && lastInboundAt && Date.parse(lastInboundAt) > answeredAt) {
    await skip("They replied, so the reminder was not needed", "SUPPRESSED");
    return;
  }
  if (!isWithinMessagingWindow(lastInboundAt)) {
    await skip("The 24-hour messaging window has closed", "WINDOW_CLOSED");
    return;
  }

  if (!options.client || !options.tokenEncryptionKey) {
    await skip("Meta delivery is disabled", "PROVIDER_REJECTED");
    return;
  }

  const mapping = await repository.findWorkspaceByInstagramAccount(job.instagramAccountId);
  if (!mapping || mapping.workspaceId !== job.workspaceId) {
    await skip("Instagram account mapping is unavailable", "PROVIDER_REJECTED");
    return;
  }
  if (mapping.connection.planLimitedAt) {
    await skip(ACCOUNT_OVER_LIMIT, "SUPPRESSED");
    return;
  }

  // Quiet hours and the account's send window defer the nudge (the worker
  // parks the job without spending an attempt). A nudge that could only go
  // out after the 24-hour window closes is settled as WINDOW_CLOSED instead.
  const defer = async (reason: string, delayMs: number): Promise<void> => {
    const closesInMs = msUntilWindowCloses(lastInboundAt);
    if (delayMs >= closesInMs) {
      await skip("The 24-hour messaging window closes before the nudge could go out", "WINDOW_CLOSED");
      return;
    }
    throw new SendDeferredError(reason, delayMs, Math.random, closesInMs - 60_000);
  };
  const messagingWindow = await repository.getMessagingWindow(job.workspaceId);
  const now = new Date();
  if (messagingWindow && isQuietNow(now, messagingWindow)) {
    await defer("Quiet hours are active for this workspace", msUntilQuietEnd(now, messagingWindow));
    return;
  }

  const rateLimit = await checkSendRateLimit(mapping.connection.igUserId, "direct_message");
  if (!rateLimit.allowed) {
    await defer("Send rate limit reached for this Instagram account", rateLimit.retryAfterMs);
    return;
  }

  const connection: MetaConnection = {
    igUserId: mapping.connection.igUserId,
    accessToken: unsealSecret(mapping.connection.accessTokenEncrypted, options.tokenEncryptionKey),
  };
  const delivery = await executeOutboundDelivery({
    deliveryKey: job.deliveryKey,
    workspaceId: job.workspaceId,
    automationId: job.automationId,
    instagramAccountId: job.instagramAccountId,
    recipientId: job.recipientId,
    kind: "FLOW_FOLLOWUP",
    payload: { ...message },
    claimLeaseMs: options.claimLeaseMs ?? 30_000,
    repository,
  }, async (payload) => {
    const response = await options.client!.sendDirectMessage(connection, job.recipientId, payload as FlowFollowUpJob["message"]);
    const messageId = typeof response === "object" && response !== null
      && "message_id" in response && typeof response.message_id === "string"
      ? response.message_id
      : undefined;
    return { id: messageId };
  });

  if (delivery.status === "FAILED" && delivery.retryable && !options.finalAttempt) {
    throw new MetaApiError(delivery.error, 503, true);
  }
  if (delivery.status === "FAILED" || delivery.status === "UNKNOWN") {
    logger.warn("Flow follow-up did not complete", {
      automationId: job.automationId,
      status: delivery.status,
    });
  }
}
