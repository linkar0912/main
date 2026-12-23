import type { OutboundEmail } from "../mailer";
import { sendEmail } from "../mailer";
import { MetaApiError } from "../meta/client";
import type { LeadDeliveryJob } from "../queue";
import type { AutomationRepository, OutboundDeliveryRecord } from "../repository";
import {
  postJsonToSafeOutboundTarget,
  UnansweredRequestError,
  UnsafeOutboundTargetError,
  type OutboundLookup,
} from "../security/outbound-url";
import { executeOutboundDelivery, type DeliveryExecutionResult } from "./outbound-delivery";

type LeadEmailPayload = OutboundEmail;
type LeadWebhookPayload = { url: string; body: Record<string, unknown> };

export type LeadDeliveryOptions = {
  lookup?: OutboundLookup;
  mailer?: typeof sendEmail;
  claimLeaseMs?: number;
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;
const ANSWER_TIMEOUT_MS = 10_000;
/** After this long a redirect is not followed any more, so that a webhook always fits in its claim. */
const REDIRECTS_TIMEOUT_MS = 15_000;

/**
 * A server that took the lead but never said so may well have it. It gets the
 * lead three times and not for a day: an address that is always too slow
 * would otherwise receive every lead a dozen times.
 */
const MAX_UNANSWERED_TRIES = 3;

/**
 * Webhook addresses that just used up their time, and until when they are left
 * alone. Leads and broadcasts go out one after another, so an address that is
 * down may hold them up once a minute, but not once for every lead that waits.
 */
const silentUntil = new Map<string, number>();
const SLOW_FAILURE_MS = 2_500;
const SILENT_FOR_MS = 60_000;

function isSilent(url: string): boolean {
  if ((silentUntil.get(url) ?? 0) > Date.now()) return true;
  silentUntil.delete(url);
  return false;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function postWebhook(payload: LeadWebhookPayload, deliveryId: string, options: LeadDeliveryOptions): Promise<{ id?: string }> {
  const startedAt = Date.now();
  let target = payload.url;

  for (let redirects = 0; ; redirects += 1) {
    let answer: Awaited<ReturnType<typeof postJsonToSafeOutboundTarget>>;
    try {
      // Every address is looked up, checked and connected to as one step, the
      // ones it is passed on to included.
      answer = await postJsonToSafeOutboundTarget(target, payload.body, {
        lookup: options.lookup,
        timeoutMs: ANSWER_TIMEOUT_MS,
        // The same for every try, so the receiving system can tell a repeat.
        headers: { "idempotency-key": deliveryId },
      });
    } catch (error) {
      if (error instanceof UnsafeOutboundTargetError) throw new MetaApiError(error.message, 400, true);
      if (Date.now() - startedAt >= SLOW_FAILURE_MS) silentUntil.set(payload.url, Date.now() + SILENT_FOR_MS);
      if (error instanceof UnansweredRequestError) throw new MetaApiError(`Lead webhook did not answer: ${error.message}`, 0, false);
      // It never got there, which is as certain as a server that says 503.
      throw new MetaApiError(`Lead webhook could not be reached: ${errorMessage(error)}`, 503, true);
    }

    if (REDIRECT_STATUSES.has(answer.status)) {
      if (!answer.location) throw new MetaApiError("Lead webhook redirect omitted Location", 400, true);
      if (redirects >= MAX_REDIRECTS) throw new MetaApiError("Lead webhook exceeded three redirects", 400, true);
      if (Date.now() - startedAt >= REDIRECTS_TIMEOUT_MS) throw new MetaApiError("Lead webhook could not be reached: its redirects took too long", 503, true);
      target = new URL(answer.location, target).href;
      continue;
    }
    if (answer.status < 200 || answer.status > 299) {
      throw new MetaApiError(`Lead webhook returned HTTP ${answer.status}`, answer.status, true);
    }
    return {};
  }
}

/**
 * The mailer reports failures in its return value instead of throwing, so a
 * rejected or undeliverable email must be turned into a provider error here -
 * otherwise the ledger records SENT for a message that never left. Mirrors the
 * MetaApiError contract: provider 5xx/429 and network failures are retryable
 * (the Idempotency-Key makes a resend safe), 4xx and a missing configuration
 * are permanent.
 */
async function sendLeadEmail(
  payload: LeadEmailPayload,
  deliveryKey: string,
  mailer: typeof sendEmail,
): Promise<{ id?: string }> {
  const result = await mailer({ ...payload, idempotencyKey: payload.idempotencyKey ?? deliveryKey });
  if (result.delivered) return { id: result.id };
  if (result.reason === "not_configured") {
    throw new MetaApiError("Email delivery is not configured", 400, true, false);
  }
  if (result.reason === "network_error" || result.status === undefined || result.status < 400) {
    // No (or an unreadable) provider answer: classified as a network failure,
    // which lead deliveries treat as retryable.
    throw new MetaApiError("Email provider did not confirm the message", 0, false);
  }
  throw new MetaApiError(`Email provider rejected the message (HTTP ${result.status})`, result.status, true);
}

/**
 * Gives back a lead whose worker stopped in the middle, so that the next try
 * can send it. It may have arrived, just like a webhook nobody answered.
 */
export async function reopenInterruptedLead(record: OutboundDeliveryRecord, repository: AutomationRepository): Promise<boolean> {
  if (record.kind !== "LEAD_EMAIL" && record.kind !== "LEAD_WEBHOOK") return false;
  if (record.state !== "CLAIMED" || !record.claimOwner || !record.claimExpiresAt || Date.parse(record.claimExpiresAt) > Date.now()) return false;
  // An email carries a key that stops the provider from sending it twice.
  if (record.kind === "LEAD_WEBHOOK" && record.attemptCount >= MAX_UNANSWERED_TRIES) return false;
  return repository.failOutboundDelivery(record.deliveryKey, record.claimOwner, "Interrupted before it finished", true, "RETRYABLE_REJECTION");
}

export async function processLeadDelivery(
  job: LeadDeliveryJob,
  repository: AutomationRepository,
  options: LeadDeliveryOptions = {},
): Promise<DeliveryExecutionResult> {
  const record = await repository.getOutboundDelivery(job.deliveryKey);
  // Deleted with its contact, perhaps while it waited for the next try.
  if (!record) return { status: "FAILED", retryable: false, error: "Lead delivery no longer exists" };
  if (record.workspaceId !== job.workspaceId || record.kind !== job.kind) {
    throw new Error("Lead delivery does not belong to this workspace");
  }
  if (job.kind === "LEAD_WEBHOOK" && isSilent((record.payload as LeadWebhookPayload).url)) {
    return { status: "FAILED", retryable: true, error: "Lead webhook did not answer a moment ago" };
  }
  if (await repository.getWorkspaceStatus(job.workspaceId) !== "ACTIVE") {
    const owner = `lead_guard:${job.deliveryKey}`;
    const claim = await repository.claimOutboundDelivery(
      job.deliveryKey,
      owner,
      new Date(Date.now() + 30_000).toISOString(),
    );
    if (claim.claimed) {
      await repository.failOutboundDelivery(job.deliveryKey, owner, "Workspace is not active", false, "SUPPRESSED");
    }
    return { status: "FAILED", retryable: false, error: "Workspace is not active" };
  }
  await reopenInterruptedLead(record, repository);
  if (job.kind === "LEAD_EMAIL") {
    return executeOutboundDelivery({
      deliveryKey: record.deliveryKey,
      workspaceId: record.workspaceId,
      automationId: record.automationId,
      recipientId: record.recipientId,
      kind: record.kind,
      payload: record.payload as LeadEmailPayload,
      claimLeaseMs: options.claimLeaseMs ?? 30_000,
      repository,
      networkFailuresAreRetryable: true,
    }, (payload) => sendLeadEmail(payload, record.deliveryKey, options.mailer ?? sendEmail));
  }
  return executeOutboundDelivery({
    deliveryKey: record.deliveryKey,
    workspaceId: record.workspaceId,
    automationId: record.automationId,
    recipientId: record.recipientId,
    kind: record.kind,
    payload: record.payload as LeadWebhookPayload,
    claimLeaseMs: options.claimLeaseMs ?? 30_000,
    repository,
    networkFailuresAreRetryable: record.attemptCount + 1 < MAX_UNANSWERED_TRIES,
  }, (payload) => postWebhook(payload, record.id, options));
}
