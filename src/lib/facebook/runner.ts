import type { FacebookNormalizedEvent } from "./types";
import { createHash } from "node:crypto";
import { FacebookClient, FacebookApiError, facebookAccountSignal } from "./client";
import { unsealSecret } from "../security/secrets";
import { logger } from "../logger";
import { createId } from "../id";
import { notifyWorkspaceManagers } from "../notifications";
import { withinSchedule, type FlowDefinitionV1 } from "../automation/types";
import type { AutomationRecord, AutomationRepository, FacebookPageConnectionRecord } from "../repository";
import { isAbandonedExecutionClaim } from "../repository";
import {
  reserveDailySendSlots,
  releaseDailySendSlots,
  type SendLimitReservation,
} from "../automation/send-limits";
import { evaluateTrigger, resolveReplyForMedia, type TriggerMatch } from "../automation/match";
import { inTurnOrder } from "../automation/turn-order";
import { OUTSIDE_SCHEDULE_REASON } from "../automation/engine";
import { cutText } from "../automation/cut-text";
import { waitForClaim } from "../automation/held-claim";
import { validateDefinitionForTarget } from "../automation/channels/registry";
import type { DeliveryTimingObserver } from "../automation/delivery-timing";
import type { EventStoredListener } from "../automation/event-job";
import { admitPublicReply } from "../automation/send-rate-limiter";
import {
  checkAccountSendGate,
  pauseAccountAfterBlock,
  recordAccountThrottle,
  type SendPauseTarget,
} from "../automation/account-pause";
import { currentPeriodStart, markUnknown, notifyMonthlyLimitReached } from "../automation/outbound-delivery";
import { SendDeferredError } from "../automation/send-deferral";
import { storableText } from "../automation/incoming-event";

/**
 * Result shape parallel to the Instagram runner's RunnerResult so the
 * webhook/worker plumbing can treat both channels uniformly.
 */
export type FacebookRunnerResult = {
  matched: number;
  sent: number;
  skipped: number;
  failed: number;
};

export type FacebookRunnerClient = FacebookClient;

export type FacebookRunnerOptions = {
  client?: FacebookClient;
  tokenEncryptionKey?: string;
  timingObserver?: DeliveryTimingObserver;
  /** Outbound-ledger claim lease for one public reply. */
  claimLeaseMs?: number;
  onEventStored?: EventStoredListener;
};

const REPLY_CLAIM_LEASE_MS = 5 * 60 * 1_000;
const DEFAULT_DELIVERY_CLAIM_LEASE_MS = 30_000;

/**
 * Execution reason (an Activity code) for a reply Meta refused because it has
 * blocked the Page from posting, and for each reply skipped while that pause
 * runs (see account-pause.ts).
 */
const PAGE_LIMITED_REASON = "page_limited";
// Logged with the parked job; nothing is recorded for a reply that waits.
const PAGE_THROTTLED_MESSAGE = "Facebook asked Linkar to slow down, so replies from this Page are waiting a few minutes.";
const PAGE_RECOVERING_MESSAGE = "Linkar is replying slowly from this Page while it recovers from a Facebook limit.";

export class RetryableFacebookError extends Error {
  readonly retryable = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RetryableFacebookError";
  }
}

export function isRetryableFacebookError(error: unknown): error is RetryableFacebookError {
  return error instanceof RetryableFacebookError;
}

function retryableFacebookError(error: unknown): RetryableFacebookError {
  if (error instanceof RetryableFacebookError) return error;
  return new RetryableFacebookError(
    error instanceof Error ? error.message : String(error),
    { cause: error },
  );
}

function pageConnection(page: FacebookPageConnectionRecord, key: string): { pageId: string; accessToken: string } {
  return { pageId: page.pageId, accessToken: unsealSecret(page.accessTokenEncrypted, key) };
}

/** Replace personalization tokens in a Facebook reply string, as on Instagram.
 * Facebook only ships the comment author name, not a dedicated handle.
 * Unknown tokens are left untouched (same convention as IG). */
function buildTemplateVars(event: FacebookNormalizedEvent): Record<string, string> {
  return {
    username: event.senderName ?? "there",
    keyword: "",
    media: "your post",
  };
}

function stableVariantIndex(key: string, length: number): number {
  const digest = createHash("sha256").update(key).digest();
  return digest.readUInt32BE(0) % length;
}

export function selectFacebookReplyText(definition: FlowDefinitionV1, commentId: string): string | null {
  const action = definition.actions.find((candidate) => candidate.type === "private_reply");
  if (!action || action.type !== "private_reply") return null;
  const replies = [action.text, ...(action.textVariants ?? [])].map((text) => text.trim()).filter(Boolean);
  return replies.length > 0 ? replies[stableVariantIndex(commentId, replies.length)]! : null;
}

function classifyFacebookFailure(error: unknown): string {
  if (!(error instanceof FacebookApiError)) return "facebook_delivery_failed";
  // Before the permission check: Meta sometimes sends #2022 with a
  // permission-style code or a 403, and it must not read as either.
  if (facebookAccountSignal(error) === "account_blocked") return PAGE_LIMITED_REASON;
  if (error.graphCode === 10 || error.graphCode === 200 || error.graphCode === 299 || error.status === 403) {
    return "permission_missing";
  }
  if (error.graphCode === 190 || error.status === 401) return "connection_unhealthy";
  return "facebook_api_error";
}

function renderFacebookText(text: string, vars: Record<string, string>): string {
  return text.replace(/\{(username|keyword|media)\}/g, (match, key: string) => vars[key] ?? "");
}

export function facebookReplyDeliveryKey(automationId: string, eventId: string): string {
  return `facebook:${automationId}:event:${eventId}:reply`;
}

/**
 * A rejection Meta answered with a retryable status - the comment was not
 * posted, so trying again is safe. A transport failure or an unreadable
 * response (status 0) is NOT: the public reply may already be live, and a
 * retry would post it twice.
 */
function isKnownNotPostedRetryable(error: unknown): error is FacebookApiError {
  return error instanceof FacebookApiError && error.retryable && error.responseReceived && error.status > 0;
}

type PublicReplyDelivery = { status: "SENT"; providerMessageId?: string } | { status: "UNKNOWN" } | { status: "OVER_PLAN" };

/**
 * Posts the public reply through the outbound ledger so the same reply can
 * never be posted twice: a SENT row is reused on retry, an in-flight claim
 * defers to its holder, and an ambiguous provider outcome is recorded UNKNOWN
 * and never retried. Each reply counts as one of the plan's messages this
 * month, like an Instagram one, and is given back when nothing was posted.
 */
async function deliverPublicReply(
  repository: AutomationRepository,
  request: {
    deliveryKey: string;
    workspaceId: string;
    automationId: string;
    recipientId?: string;
    commentId: string;
    text: string;
    claimLeaseMs: number;
    /** The Page, for the account pause a block or throttle from Meta starts. */
    pauseTarget: SendPauseTarget;
  },
  post: (text: string) => Promise<{ id?: string }>,
  timingObserver?: DeliveryTimingObserver,
): Promise<PublicReplyDelivery> {
  const { getEntitlementService } = await import("../entitlements/service");
  const now = new Date();
  const monthlyLimit = await getEntitlementService().getMonthlyDeliveryLimit(request.workspaceId).catch(() => {
    throw new RetryableFacebookError("Delivery usage could not be reserved");
  });
  const owner = createId("delivery_claim");
  const claim = await repository.prepareOutboundDelivery({
    deliveryKey: request.deliveryKey,
    workspaceId: request.workspaceId,
    automationId: request.automationId,
    ...(request.recipientId ? { recipientId: request.recipientId } : {}),
    kind: "CLASSIC_ACTION",
    payload: { type: "facebook_comment_reply", commentId: request.commentId, text: request.text },
    owner,
    leaseUntil: new Date(now.getTime() + request.claimLeaseMs).toISOString(),
    periodStart: currentPeriodStart(now),
    monthlyLimit,
  }).catch((error: unknown) => { throw retryableFacebookError(error); });
  if (claim.status === "QUOTA_REJECTED") {
    void notifyMonthlyLimitReached(request.workspaceId, monthlyLimit);
    return { status: "OVER_PLAN" };
  }
  if (claim.status !== "CLAIMED") {
    const record = claim.record;
    if (record.state === "SENT") return { status: "SENT", providerMessageId: record.providerMessageId };
    if (record.state === "UNKNOWN") return { status: "UNKNOWN" };
    if (record.state === "CLAIMED") throw new RetryableFacebookError("Facebook reply is already in progress");
    throw new Error(record.lastError ?? "facebook_delivery_failed");
  }

  const text = typeof claim.record.payload.text === "string" ? claim.record.payload.text : request.text;
  const providerStartedAt = performance.now();
  timingObserver?.providerStarted();
  let sendResult: { id?: string };
  let posted = false;
  try {
    sendResult = await post(text);
    posted = true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof FacebookApiError && error.responseReceived && error.status > 0) {
      // What Meta's answer says about the whole Page, handled as for an
      // Instagram send: a block pauses every reply from the Page (and is never
      // retried, which would only add refused attempts to its record), and a
      // throttle counts toward a short cool-down for the Page.
      const signal = facebookAccountSignal(error);
      const retryable = signal !== "account_blocked" && isKnownNotPostedRetryable(error);
      // The pause reason carries its length, which Home reads back from this
      // row to say when replies restart.
      const reason = signal === "account_blocked"
        ? (await pauseAccountAfterBlock(repository, request.pauseTarget)).reason
        : message;
      if (signal === "rate_limited") await recordAccountThrottle(request.pauseTarget, { usage: error.usage });
      await repository.releaseOutboundDeliveryReservation(request.deliveryKey).catch(() => false);
      await repository.failOutboundDelivery(
        request.deliveryKey,
        owner,
        reason,
        retryable,
        retryable ? "RETRYABLE_REJECTION" : "PROVIDER_REJECTED",
      ).catch(() => false);
      throw error;
    }
    await markUnknown(repository, request.deliveryKey, owner, message);
    return { status: "UNKNOWN" };
  } finally {
    timingObserver?.providerFinished(performance.now() - providerStartedAt, posted);
  }
  const completed = await repository.completeOutboundDelivery(
    request.deliveryKey,
    owner,
    sendResult.id,
    new Date().toISOString(),
  ).catch(() => false);
  if (!completed) {
    // The reply is live but the ledger missed it; UNKNOWN keeps it from being posted again.
    await markUnknown(repository, request.deliveryKey, owner, "Facebook accepted the reply but it could not be recorded");
  }
  return { status: "SENT", providerMessageId: sendResult.id };
}

/**
 * True when an earlier attempt already handed this reply to Meta (a crashed
 * worker, or another worker still holding the claim). Its outcome must be
 * reused or waited for, never recorded as skipped: the reply may be live.
 */
async function replyAlreadyDispatched(repository: AutomationRepository, deliveryKey: string): Promise<boolean> {
  const ledger = await repository.getOutboundDelivery(deliveryKey);
  return ledger?.state === "SENT" || ledger?.state === "UNKNOWN" || ledger?.state === "CLAIMED";
}

/** Graph code 190: the Page token is invalid. Stop using the Page and ask owners to reconnect. */
async function expireFacebookPage(
  repository: AutomationRepository,
  workspaceId: string,
  page: FacebookPageConnectionRecord,
): Promise<void> {
  try {
    // Connected again while this reply was on its way: the new access is fine.
    if (!await repository.updateFacebookPageStatus(page.id, "EXPIRED", page.accessTokenEncrypted)) return;
    await notifyWorkspaceManagers(
      workspaceId,
      `facebook-token-expired:${page.id}`,
      `Action needed: reconnect ${page.pageName}`,
      `The Facebook Page connection for ${page.pageName} expired, so its automations cannot reply right now. Reconnect the Page from Settings to resume.`,
    );
  } catch (error) {
    logger.warn("Could not mark Facebook Page expired", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Process a normalized Facebook Page feed event against the workspace's
 * pinned automations. v1 only supports comment triggers: a keyword match
 * causes a public reply, posted as a nested comment under the original.
 *
 * The runner mirrors the Instagram processNormalizedEvent's filtering order
 * (active status, channel-scoped to the page, turn order, reply-once-per
 * check, schedule check) but does NOT share the IG engine - the action model
 * is intentionally tiny because Facebook comment-reply is a one-shot flow.
 */
export async function processNormalizedFacebookEvent(
  event: FacebookNormalizedEvent,
  repository: AutomationRepository,
  options: FacebookRunnerOptions = {},
): Promise<FacebookRunnerResult> {
  const mapping = await repository.findWorkspaceByFacebookPage(event.pageId);
  if (!mapping) return { matched: 0, sent: 0, skipped: 0, failed: 0 };
  // Status and the automation list are independent reads; fetch them together
  // so the first reply isn't queued behind two serial round trips.
  const [workspaceStatus, pageAutomations] = await Promise.all([
    repository.getWorkspaceStatus(mapping.workspaceId),
    repository.listAutomationsForFacebookPage(mapping.workspaceId, event.pageId),
  ]);
  if (workspaceStatus !== "ACTIVE") {
    return { matched: 0, sent: 0, skipped: 0, failed: 0 };
  }

  // The comment itself, for the activity inbox. The reply does not wait for
  // this write; see the end of this function.
  const storing = repository.recordWebhookEvent(mapping.workspaceId, {
    providerEventId: event.id,
    eventType: "facebook.comment.created",
    receivedAt: new Date().toISOString(),
    payload: {
      pageId: event.pageId,
      postId: event.postId,
      commentId: event.commentId,
      ...(event.senderId ? { senderId: event.senderId } : {}),
      ...(event.senderName ? { senderName: storableText(event.senderName) } : {}),
      text: storableText(event.text ?? ""),
        replayVersion: 1,
        timestamp: event.timestamp,
    },
  }).then(() => null, retryableFacebookError);
  options.onEventStored?.(mapping.workspaceId, storing);

  // More Pages than the plan allows: this one answers nobody until the plan has room.
  const automations = inTurnOrder((mapping.page.planLimitedAt ? [] : pageAutomations)
    .filter(
      (automation) =>
        automation.status === "ACTIVE"
        && (automation.facebookPageId === undefined || automation.facebookPageId === event.pageId),
    )
    .sort((a, b) => a.name.localeCompare(b.name)));

  const result: FacebookRunnerResult = { matched: 0, sent: 0, skipped: 0, failed: 0 };
  let winnerSelected = false;
  const pageTarget: SendPauseTarget = { channel: "facebook", accountId: mapping.page.pageId };

  for (const automation of automations) {
    const channelIssues = validateDefinitionForTarget(automation.definition, { provider: "FACEBOOK", surface: "COMMENT" });
    if (channelIssues.length > 0) {
      const invalidDedupeKey = `${automation.id}:${event.id}`;
      if (!(await repository.hasExecution(mapping.workspaceId, invalidDedupeKey))) {
        await repository.recordExecution({
          workspaceId: mapping.workspaceId,
          automationId: automation.id,
          externalEventId: event.id,
          dedupeKey: invalidDedupeKey,
          status: "FAILED",
          reason: "invalid_channel_definition",
        });
        result.failed += 1;
      }
      continue;
    }
    if (automation.definition.version !== 1) continue;
    const definition = automation.definition as FlowDefinitionV1;
    const triggerMatch = matchesFacebookTrigger(definition, event, automation.id);
    if (!triggerMatch.matched) continue;
    if (winnerSelected) continue;
    const dedupeKey = `${automation.id}:${event.id}`;
    // Outside its dates an automation does not take the comment: the next one gets its turn.
    if (!withinSchedule(definition.schedule, new Date(event.timestamp))) {
      const { created } = await repository.recordExecution({
        workspaceId: mapping.workspaceId,
        automationId: automation.id,
        externalEventId: event.id,
        dedupeKey,
        status: "SKIPPED",
        reason: OUTSIDE_SCHEDULE_REASON,
      });
      if (created) result.skipped += 1;
      continue;
    }
    winnerSelected = true;

    result.matched += 1;
    // Already handled - unless a worker died holding the claim, in which case
    // claimExecution below takes it over (the reply ledger prevents a repost).
    const existingExecution = await repository.getExecution(mapping.workspaceId, dedupeKey);
    if (existingExecution && !isAbandonedExecutionClaim(existingExecution)) {
      if (existingExecution.status === "PROCESSING") throw waitForClaim(existingExecution);
      result.skipped += 1;
      continue;
    }

    // The same account gate Instagram sends pass (account-pause.ts), checked
    // before any claim or slot so a hold has nothing to give back. While Meta
    // has the Page blocked, the reply is skipped with a plain reason, like a
    // held Instagram send: a public reply posted a day late reads as spam. A
    // cool-down or the slow restart after a block parks the job instead, so
    // the reply still goes out once the Page may send. A reply an earlier
    // attempt already handed to Meta carries on, to reuse or wait for its outcome.
    const deliveryKey = facebookReplyDeliveryKey(automation.id, event.id);
    const pageGate = await checkAccountSendGate(pageTarget);
    if (pageGate.status !== "open" && !(await replyAlreadyDispatched(repository, deliveryKey))) {
      if (pageGate.status === "blocked") {
        await repository.recordExecution({
          workspaceId: mapping.workspaceId,
          automationId: automation.id,
          externalEventId: event.id,
          dedupeKey,
          status: "SKIPPED",
          reason: PAGE_LIMITED_REASON,
        });
        result.skipped += 1;
        continue;
      }
      throw pageGate.status === "throttled"
        ? new SendDeferredError(PAGE_THROTTLED_MESSAGE, pageGate.until - Date.now())
        : new SendDeferredError(PAGE_RECOVERING_MESSAGE, pageGate.retryAfterMs);
    }

    const replyOnce = definition.trigger.type === "comment"
      && definition.trigger.replyOncePerUser
      && event.senderId
      ? { pageId: event.pageId, senderId: event.senderId }
      : null;
    let replyRecipientClaimed = false;
    if (replyOnce) {
      const claimedAt = new Date();
      replyRecipientClaimed = await repository.claimFacebookReplyRecipient({
        automationId: automation.id,
        pageId: replyOnce.pageId,
        senderId: replyOnce.senderId,
        eventId: event.id,
        claimedAt: claimedAt.toISOString(),
        claimExpiresAt: new Date(claimedAt.getTime() + REPLY_CLAIM_LEASE_MS).toISOString(),
      });
      if (!replyRecipientClaimed) {
        await repository.recordExecution({
          workspaceId: mapping.workspaceId,
          automationId: automation.id,
          externalEventId: event.id,
          dedupeKey,
          status: "SKIPPED",
          reason: "replyOncePerUser is set and this sender already received a reply",
        });
        result.skipped += 1;
        continue;
      }
    }

    const reserved = await reserveSlots(repository, automation, event.senderId);
    if (!reserved.allowed) {
      if (replyOnce && replyRecipientClaimed) {
        await repository.releaseFacebookReplyRecipient(automation.id, replyOnce.pageId, replyOnce.senderId, event.id);
      }
      await repository.recordExecution({
        workspaceId: mapping.workspaceId,
        automationId: automation.id,
        externalEventId: event.id,
        dedupeKey,
        status: "SKIPPED",
        reason: "daily_send_limit",
      });
      result.skipped += 1;
      continue;
    }

    const claimed = await repository.claimExecution({
      workspaceId: mapping.workspaceId,
      automationId: automation.id,
      externalEventId: event.id,
      dedupeKey,
    });
    if (!claimed) {
      await releaseSlots(repository, automation.id, reserved);
      if (replyOnce && replyRecipientClaimed) {
        await repository.releaseFacebookReplyRecipient(automation.id, replyOnce.pageId, replyOnce.senderId, event.id);
      }
      result.skipped += 1;
      continue;
    }

    let sent = false;
    try {
      const trigger = definition.trigger.type === "comment" ? definition.trigger : null;
      const selectedReply = trigger ? resolveReplyForMedia(trigger, event.postId) ?? selectFacebookReplyText(definition, event.commentId) : null;
      if (!selectedReply) {
        await repository.completeExecution(mapping.workspaceId, dedupeKey, {
          status: "SKIPPED",
          reason: "no public reply configured",
        });
        result.skipped += 1;
        continue;
      }
      if (!options.client || !options.tokenEncryptionKey) {
        await repository.completeExecution(mapping.workspaceId, dedupeKey, {
          status: "SKIPPED",
          reason: "Facebook delivery is disabled in demo mode",
        });
        result.skipped += 1;
        continue;
      }
      // Per-Page public-reply budget. Meta throttles Pages dynamically off
      // engagement, so a public reply storm on a viral post is a real
      // restriction risk. Past half the hourly budget a shrinking share of
      // comments get a reply; once it is used up the rest are skipped, not
      // deferred, because posting them later would still add to the burst.
      const admission = await admitPublicReply(mapping.page.pageId, event.commentId);
      if (!admission.allowed && !(await replyAlreadyDispatched(repository, deliveryKey))) {
        await repository.completeExecution(mapping.workspaceId, dedupeKey, {
          status: "SKIPPED",
          reason: admission.reason,
        });
        result.skipped += 1;
        continue;
      }
      const vars = buildTemplateVars(event);
      // The keyword the trigger check matched, in the trigger's own mode.
      if (trigger?.match === "keyword") vars.keyword = triggerMatch.keyword ?? "";
      const text = renderFacebookText(selectedReply, vars);
      const connection = pageConnection(mapping.page, options.tokenEncryptionKey);
      const delivery = await deliverPublicReply(repository, {
        deliveryKey,
        workspaceId: mapping.workspaceId,
        automationId: automation.id,
        ...(event.senderId ? { recipientId: event.senderId } : {}),
        commentId: event.commentId,
        text,
        claimLeaseMs: options.claimLeaseMs ?? DEFAULT_DELIVERY_CLAIM_LEASE_MS,
        pauseTarget: pageTarget,
      }, (payloadText) => options.client!.postCommentReply(connection, event.commentId, payloadText), options.timingObserver);
      if (delivery.status === "OVER_PLAN") {
        await repository.completeExecution(mapping.workspaceId, dedupeKey, { status: "FAILED", reason: "monthly_limit" });
        result.failed += 1;
        continue;
      }
      // The reply is public, or may be: the slot and reply-once claim stay consumed.
      sent = true;
      if (replyOnce) {
        await repository.completeFacebookReplyRecipient(
          automation.id,
          replyOnce.pageId,
          replyOnce.senderId,
          event.id,
          new Date().toISOString(),
        );
      }

      if (delivery.status === "SENT") {
        await repository.completeExecution(mapping.workspaceId, dedupeKey, {
          status: "SENT",
          reason: `reply:${cutText(text, 160)}`,
          ...(delivery.providerMessageId ? { providerMessageId: delivery.providerMessageId } : {}),
        });
      } else {
        // The reply may already be public: record the outcome and never post
        // it again.
        await repository.completeExecution(mapping.workspaceId, dedupeKey, {
          status: "FAILED",
          reason: "facebook_delivery_ambiguous",
        });
      }
      if (delivery.status === "SENT") result.sent += 1;
      else result.failed += 1;
    } catch (error) {
      // Only writing it down failed: a retry finds the reply in the ledger and
      // does not post it again.
      if (sent) {
        await repository.releaseExecutionClaim(mapping.workspaceId, dedupeKey);
        throw retryableFacebookError(error);
      }
      // Retry only when nothing was posted: Meta rejected the call with a
      // retryable answer, or another worker holds the reply's ledger claim.
      // Never into a block, even one Meta marks as transient: the Page is
      // paused, and the gate above skips the reply on any later attempt.
      const blocked = facebookAccountSignal(error) === "account_blocked";
      if (!blocked && (isKnownNotPostedRetryable(error) || isRetryableFacebookError(error))) {
        await repository.releaseExecutionClaim(mapping.workspaceId, dedupeKey);
        throw retryableFacebookError(error);
      }
      if (error instanceof FacebookApiError && error.graphCode === 190) {
        await expireFacebookPage(repository, mapping.workspaceId, mapping.page);
      }
      await repository.completeExecution(mapping.workspaceId, dedupeKey, {
        status: "FAILED",
        reason: classifyFacebookFailure(error),
      });
      result.failed += 1;
    } finally {
      if (!sent) {
        await releaseSlots(repository, automation.id, reserved);
        if (replyOnce && replyRecipientClaimed) {
          await repository.releaseFacebookReplyRecipient(automation.id, replyOnce.pageId, replyOnce.senderId, event.id);
        }
      }
    }
  }

  // A comment that could not be stored is tried again rather than lost. The
  // retry finds the reply it already posted and does not post another.
  const notStored = await storing;
  if (notStored) throw notStored;
  return result;
}

/** The shared trigger check on a Facebook comment, with the keyword it matched for {keyword}. */
function matchesFacebookTrigger(definition: FlowDefinitionV1, event: FacebookNormalizedEvent, automationId: string): TriggerMatch {
  return evaluateTrigger(definition, {
    id: event.id,
    accountId: event.pageId,
    type: "comment.created",
    text: event.text,
    commentId: event.commentId,
    mediaId: event.postId,
    senderUsername: event.senderName,
    timestamp: event.timestamp,
  }, { automationId });
}

async function reserveSlots(
  repository: AutomationRepository,
  automation: AutomationRecord,
  senderId: string | undefined,
): Promise<SendLimitReservation> {
  return reserveDailySendSlots(
    {
      automationId: automation.id,
      workspaceId: automation.workspaceId,
      repository,
      limit: automation.definition.dailySendLimit,
      lastReplyAt: async () => senderId
        ? repository.lastClassicReplyAt(automation.workspaceId, automation.id, null, senderId)
        : null,
    },
    1,
  );
}

async function releaseSlots(
  repository: AutomationRepository,
  automationId: string,
  reservation: SendLimitReservation,
): Promise<void> {
  await releaseDailySendSlots(
    { automationId, repository },
    reservation,
  );
}
