import { createHash, randomUUID } from "node:crypto";
import { matchCampaign, matchCampaignText, selectPublicReply } from "./campaign-match";
import { ALREADY_REPLIED_REASON, continueEarlierComment, hadTheMessage, isWithoutFirstMessage, MAX_RECHECKS, startOncePerPerson } from "./campaign-person";
import { cutText } from "./cut-text";
import { OUTSIDE_SCHEDULE_REASON } from "./engine";
import { waitForClaim } from "./held-claim";
import { isOnMedia } from "./match";
import { readPost } from "./post-details";
import { createInteractionPayload, decodeInteractionPayloadShape, readInteractionPayload } from "./postback";
import type { FlowDefinitionV2, MediaSnapshot, NormalizedEvent } from "./types";
import { withinSchedule } from "./types";
import { getServerEnv } from "../env";
import { MetaApiError, type MetaClient } from "../meta/client";
import type { MetaConnection, MetaMedia, MetaMessage, MetaSendResult } from "../meta/types";
import type {
  AutomationParticipantRecord,
  AutomationRecord,
  AutomationRepository,
  CreateParticipantInput,
  ExecutionRecord,
  InstagramConnectionRecord,
  ParticipantState,
} from "../repository";
import { executionClaimEndsAt, type ParticipantPatch } from "../repository";
import { unsealSecret } from "../security/secrets";
import { withLinkarLine } from "./linkar-line";
import { linkarLineOn } from "./linkar-line-switch";
import { personalize, personalizeAboveButton } from "./personalize";
import { releaseDailySendSlots, renderTemplate, reserveDailySendSlots } from "./send-limits";
import { deliveryKeys, executeOutboundDelivery, markUnknown, providerAccountSignal } from "./outbound-delivery";
import {
  checkAccountSendGate,
  pauseAccountAfterBlock,
  recordAccountThrottle,
  type SendPauseTarget,
} from "./account-pause";
import {
  admitPublicReply,
  checkSendRateLimit,
  publicReplySkipMessage,
  type SendRateLimitBucket,
} from "./send-rate-limiter";
import { MESSAGING_WINDOW_MS } from "../messaging-window";
import { ACCOUNT_RECOVERING_REASON } from "../meta/errors";
import { findSendDeferral, SendDeferredError } from "./send-deferral";
import { recordNotice } from "./sent-notice";
import { logger } from "../logger";
import type { DeliveryTimingObserver } from "./delivery-timing";

const RECHECK_COOLDOWN_MS = 10_000;

const DEFAULT_DISPATCH_LEASE_MS = 30_000;

/**
 * Meta only accepts a private reply within 7 days of the comment it answers
 * (docs: Instagram Platform > Private Replies), the same check the classic
 * runner makes. A drained backlog, a long outage or a replay can surface
 * older comments; sending those only adds rejected calls against the account.
 */
export const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
// Stored as the opening reply's reason, which owners read in Activity.
export const PRIVATE_REPLY_EXPIRED_ERROR = "Instagram only allows a private reply within 7 days of the comment";

const DAILY_LIMIT_REASON = "This automation reached its limit for the day";

/** Whether a step failed without a clear answer from Meta: the person may have the message. */
export function mayHaveArrived(reason: string | undefined): boolean {
  return reason?.includes("outcome is ambiguous") ?? false;
}

// Why a public reply held by the account gate was skipped. Owners read these
// in Activity after the "Skipped" status, like publicReplySkipMessage.
const PUBLIC_REPLY_THROTTLED_MESSAGE = "Instagram asked Linkar to slow down. Public replies are not posted late, to keep the account safe.";
const PUBLIC_REPLY_RECOVERING_MESSAGE = "Linkar is sending slowly while this account recovers from an Instagram limit. Public replies are not posted late, to keep it safe.";

const INTERACTION_EVENT_TYPES = new Set<NormalizedEvent["type"]>([
  "quick_reply.received",
  "postback.received",
  "optin.received",
  "referral.received",
]);

export const OPEN_STATES: ParticipantState[] = [
  "COMMENT_MATCHED",
  "OPENING_SENT",
  "OPTED_IN",
  "FOLLOW_REQUIRED",
  "FOLLOW_VERIFIED",
];

const PUBLIC_REPLY_ACTION_STATES: ParticipantState[] = [
  "COMMENT_MATCHED",
  "OPENING_SENT",
  "OPTED_IN",
  "FOLLOW_REQUIRED",
  "FOLLOW_VERIFIED",
  // The concurrently dispatched opening reply can fail first, or be skipped
  // because the comment is past Meta's 7-day private reply window, or be tapped
  // at once. The public reply still needs to persist its already-started
  // provider outcome.
  "FAILED",
  "EXPIRED",
  "LINK_SENT",
];

export type CampaignRunnerClient = Pick<
  MetaClient,
  | "replyToComment"
  | "sendPrivateReply"
  | "sendQuickReply"
  | "sendDirectMessage"
  | "getUserFollowStatus"
  | "getMedia"
> & {
  /**
   * Optional multi-chip quick replies used by classic flow actions; campaigns
   * never call it, so test stubs may omit it.
   */
  sendQuickReplies?(
    connection: MetaConnection,
    recipientId: string,
    text: string,
    replies: string[],
  ): Promise<{ message_id?: string }>;
};

export type CampaignRunnerOptions = {
  client?: CampaignRunnerClient;
  tokenEncryptionKey?: string;
  interactionSecret?: string;
  finalAttempt?: boolean;
  dispatchLeaseMs?: number;
  timingObserver?: DeliveryTimingObserver;
  /**
   * Automations the caller already loaded for this account. A participant's
   * campaign is resolved from here before falling back to a database read, so
   * the realtime path doesn't pay a round trip for a record it already holds.
   */
  activeAutomations?: AutomationRecord[];
  /**
   * The caller already looked up a participant for this comment and found none,
   * so processCampaignEvent can skip repeating that lookup for every campaign.
   */
  sourceParticipantChecked?: boolean;
  /**
   * When the source comment was made (epoch ms), used for Meta's 7-day private
   * reply window. Without it the participant's creation time is used, which
   * is never earlier than the comment itself.
   */
  sourceCommentTimestamp?: number;
  /**
   * Set by the comment paths only. A participant whose campaign has since been
   * paused or archived gets no public reply and no opening DM; it is left as
   * it is for the hourly sweep to expire. Opt-in and recheck taps do not set it.
   */
  requireActiveAutomation?: boolean;
  /**
   * Whether another automation already answered this comment when it came in
   * before. Asked only when this campaign is about to take the comment.
   */
  answeredElsewhere?: () => Promise<boolean>;
  /** Takes work nothing in this event waits for; the caller settles it before the job ends. */
  runAlongside?: (work: Promise<unknown>) => void;
  /** The commenter's participants whose first message went out, newest first, when the caller has read them. */
  reachedBefore?: AutomationParticipantRecord[];
  /** The record that the button of this tap names (tappedParticipantId), when the caller has read it. */
  tapped?: AutomationParticipantRecord | null;
  /** The owner asked for this person's step again: no daily limit, no pause between two taps. */
  ownerRetry?: boolean;
};

type FollowStatusRead =
  | { ok: true; response: Awaited<ReturnType<CampaignRunnerClient["getUserFollowStatus"]>> }
  | { ok: false; error: unknown };

async function loadParticipantAutomation(
  participant: AutomationParticipantRecord,
  repository: AutomationRepository,
  options: Pick<CampaignRunnerOptions, "activeAutomations">,
): Promise<AutomationRecord | null> {
  return options.activeAutomations?.find((automation) => automation.id === participant.automationId)
    ?? await repository.getAutomation(participant.workspaceId, participant.automationId);
}

/** Whether the owner still has this campaign switched on. Archiving switches it off too. */
export function automationIsLive(automation: AutomationRecord): boolean {
  return automation.status === "ACTIVE";
}

export type CampaignMapping = {
  workspaceId: string;
  connection: InstagramConnectionRecord;
};

export type CampaignRunnerResult = {
  handled: boolean;
  participantId?: string;
  matched: number;
  sent: number;
  skipped: number;
  failed: number;
};

export type PendingCampaignInteractionResult =
  | { handled: false }
  | { handled: true; result: CampaignRunnerResult };

function emptyResult(): CampaignRunnerResult {
  return { handled: false, matched: 0, sent: 0, skipped: 0, failed: 0 };
}

function handledResult(
  participantId: string | undefined,
  counts: Partial<Pick<CampaignRunnerResult, "sent" | "skipped" | "failed">> = {},
): CampaignRunnerResult {
  return {
    handled: true,
    ...(participantId ? { participantId } : {}),
    matched: 1,
    sent: counts.sent ?? 0,
    skipped: counts.skipped ?? 0,
    failed: counts.failed ?? 0,
  };
}

function metaConnection(
  connection: InstagramConnectionRecord,
  tokenEncryptionKey: string,
): MetaConnection {
  return {
    igUserId: connection.igUserId,
    accessToken: unsealSecret(connection.accessTokenEncrypted, tokenEncryptionKey),
  };
}

function instagramProfileUrl(connection: InstagramConnectionRecord): string {
  return `https://www.instagram.com/${encodeURIComponent(connection.username)}/`;
}

/**
 * Picks one message variant per participant, spread evenly across the
 * configured variants. The pick follows from the participant's id, so a retry
 * makes the same one and the label always names the text that went out.
 * `message` keeps the campaign's two tests apart: the draw for the link
 * message does not follow the one for the opening. The returned label ("A"
 * for the base text, "B"/"C"... for variants) is persisted per participant so
 * A/B performance can be reported later.
 */
function pickVariant(
  participantId: string,
  message: "opening" | "delivery",
  text: string,
  variants: string[] | undefined,
): { text: string; label: string } {
  const options = [text, ...(variants ?? [])].filter((candidate) => candidate.trim().length > 0);
  if (options.length <= 1) return { text, label: "A" };
  const index = createHash("sha256").update(`${message}:${participantId}`).digest().readUInt32BE(0) % options.length;
  return { text: options[index], label: String.fromCharCode(65 + Math.min(index, 25)) };
}

/** What the placeholders stand for in every message of a campaign, as in other automations. */
function templateVars(participant: AutomationParticipantRecord): Record<string, string | undefined> {
  return {
    username: participant.username ?? "there",
    keyword: participant.matchedKeyword,
    media: "your post",
    post_link: participant.sourceMediaSnapshot?.permalink,
  };
}

/** Instagram takes 20 characters on a button. A name filled in must not push it over that. */
const BUTTON_LABEL_LENGTH = 20;

function renderButtonLabel(label: string, vars: Record<string, string | undefined>): string {
  return cutText(renderTemplate(label, vars), Math.max(BUTTON_LABEL_LENGTH, label.length));
}

/** Wraps the delivery link through the click-tracking redirect. */
function trackedDeliveryUrl(participantId: string, targetUrl: string): string {
  try {
    return new URL(`/api/t/${participantId}`, getServerEnv().appUrl).toString();
  } catch {
    return targetUrl;
  }
}

function monthKey(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

function actionDedupeKey(participantId: string, action: string): string {
  return `campaign:${participantId}:${action}`;
}

function actionClaim(
  participant: AutomationParticipantRecord,
  repository: AutomationRepository,
  action: string,
  externalEventId: string,
): Promise<boolean> {
  return repository.claimExecution({
    workspaceId: participant.workspaceId,
    automationId: participant.automationId,
    externalEventId,
    dedupeKey: actionDedupeKey(participant.id, action),
  });
}

function completeAction(
  participant: AutomationParticipantRecord,
  repository: AutomationRepository,
  action: string,
  status: "SENT" | "FAILED",
  providerMessageId?: string,
  reason?: string,
  providerRecipientId?: string,
): Promise<void> {
  return repository.completeExecution(
    participant.workspaceId,
    actionDedupeKey(participant.id, action),
    { status, providerMessageId, providerRecipientId, reason },
  );
}

function releaseAction(
  participant: AutomationParticipantRecord,
  repository: AutomationRepository,
  action: string,
): Promise<void> {
  return repository.releaseExecutionClaim(
    participant.workspaceId,
    actionDedupeKey(participant.id, action),
  );
}

function completeOwnedAction(
  participant: AutomationParticipantRecord,
  repository: AutomationRepository,
  action: string,
  dispatchOwner: string,
  status: "SENT" | "FAILED",
  providerMessageId?: string,
  reason?: string,
  providerRecipientId?: string,
): Promise<boolean> {
  return repository.completeOwnedExecution(
    participant.workspaceId,
    actionDedupeKey(participant.id, action),
    dispatchOwner,
    { status, providerMessageId, providerRecipientId, reason },
  );
}

function releaseOwnedAction(
  participant: AutomationParticipantRecord,
  repository: AutomationRepository,
  action: string,
  dispatchOwner: string,
): Promise<boolean> {
  return repository.releaseOwnedExecutionClaim(
    participant.workspaceId,
    actionDedupeKey(participant.id, action),
    dispatchOwner,
  );
}

function getActionExecution(
  participant: AutomationParticipantRecord,
  repository: AutomationRepository,
  action: string,
): Promise<ExecutionRecord | null> {
  return repository.getExecution(
    participant.workspaceId,
    actionDedupeKey(participant.id, action),
  );
}

type PreparedDeliveryAction =
  | { kind: "send"; dispatchOwner: string }
  | { kind: "sent"; execution: ExecutionRecord }
  | { kind: "failed"; reason: string }
  | { kind: "in_flight"; execution: ExecutionRecord };

async function prepareDeliveryAction(
  participant: AutomationParticipantRecord,
  repository: AutomationRepository,
  action: string,
  externalEventId: string,
  dispatchLeaseMs: number,
  /** The step's row in the send ledger; null for the one step that has none before it is sent. */
  deliveryKey: string | null,
): Promise<PreparedDeliveryAction> {
  // Fast path: nothing is recorded for this action yet (a fresh participant's
  // first attempt), so claim it with a single insert. Any existing row - sent,
  // failed, in flight or historical - makes the insert refuse, and the loop
  // below inspects it exactly as before.
  const firstOwner = randomUUID();
  const firstStartedAt = Date.now();
  if (await repository.claimExecutionDispatch({
    workspaceId: participant.workspaceId,
    automationId: participant.automationId,
    externalEventId,
    dedupeKey: actionDedupeKey(participant.id, action),
    dispatchOwner: firstOwner,
    dispatchStartedAt: new Date(firstStartedAt).toISOString(),
    dispatchLeaseExpiresAt: new Date(firstStartedAt + dispatchLeaseMs).toISOString(),
  }, { onlyIfNew: true })) {
    return { kind: "send", dispatchOwner: firstOwner };
  }

  // Loop instead of recursing on contention so pathological claim races cannot
  // build up unbounded call stacks; each iteration re-reads current state.
  for (; ;) {
    const dedupeKey = actionDedupeKey(participant.id, action);
    const existing = await repository.getExecution(participant.workspaceId, dedupeKey);
    if (existing?.status === "SENT") return { kind: "sent", execution: existing };
    if (existing?.status === "FAILED") {
      return { kind: "failed", reason: existing.reason ?? "Meta delivery failed" };
    }
    if (existing?.status === "PROCESSING" && existing.dispatchStatus === "DISPATCHING") {
      const startedAt = existing.dispatchStartedAt ? Date.parse(existing.dispatchStartedAt) : Number.NaN;
      const leaseExpiresAt = existing.dispatchLeaseExpiresAt
        ? Date.parse(existing.dispatchLeaseExpiresAt)
        : Number.NaN;
      if (
        existing.dispatchOwner
        && Number.isFinite(startedAt)
        && Number.isFinite(leaseExpiresAt)
        && leaseExpiresAt > Date.now()
      ) return { kind: "in_flight", execution: existing };

      // Its worker stopped half-way. The ledger says how far it got.
      const owner = existing.dispatchOwner;
      if (owner && deliveryKey) {
        const delivery = await repository.getOutboundDelivery(deliveryKey);
        if (delivery?.state === "SENT") {
          const sent = { status: "SENT" as const, providerMessageId: delivery.providerMessageId, providerRecipientId: delivery.recipientId };
          if (await repository.completeOwnedExecution(participant.workspaceId, dedupeKey, owner, sent)) {
            return { kind: "sent", execution: { ...existing, ...sent, createdAt: delivery.sentAt ?? existing.createdAt } };
          }
          continue;
        }
        if (!delivery || delivery.state === "PENDING" || delivery.state === "FAILED") {
          // Meta never got it, so this worker takes the step from here.
          await repository.releaseOwnedExecutionClaim(participant.workspaceId, dedupeKey, owner);
          continue;
        }
      }

      const reason = "Meta delivery outcome is ambiguous after an abandoned dispatch lease";
      const failed = await repository.failAbandonedExecution(
        participant.workspaceId,
        dedupeKey,
        new Date().toISOString(),
        reason,
      );
      if (failed) return { kind: "failed", reason };
      continue;
    }
    if (existing?.status === "PROCESSING") {
      const reason = "Historical processing execution has no durable dispatch owner";
      await repository.completeExecution(participant.workspaceId, dedupeKey, { status: "FAILED", reason });
      return { kind: "failed", reason };
    }

    const dispatchStartedAt = Date.now();
    const dispatchOwner = randomUUID();
    const claimed = await repository.claimExecutionDispatch({
      workspaceId: participant.workspaceId,
      automationId: participant.automationId,
      externalEventId,
      dedupeKey,
      dispatchOwner,
      dispatchStartedAt: new Date(dispatchStartedAt).toISOString(),
      dispatchLeaseExpiresAt: new Date(dispatchStartedAt + dispatchLeaseMs).toISOString(),
    });
    if (claimed) return { kind: "send", dispatchOwner };
  }
}

function looksLikeCampaignInteractionPayload(value: string): boolean {
  const separator = value.indexOf(".");
  if (separator <= 0) return false;
  return decodeInteractionPayloadShape(value.slice(0, separator)) !== null;
}

/** The record that a tap on a campaign's button is about, before anybody checked the button's signature. */
export function tappedParticipantId(event: NormalizedEvent): string | undefined {
  if (!INTERACTION_EVENT_TYPES.has(event.type) || !event.interactionPayload) return undefined;
  return decodeInteractionPayloadShape(event.interactionPayload.split(".")[0])?.participantId;
}

async function currentParticipant(
  participant: AutomationParticipantRecord,
  repository: AutomationRepository,
): Promise<AutomationParticipantRecord> {
  return await repository.getParticipant(
    participant.workspaceId,
    participant.instagramAccountId,
    participant.id,
  ) ?? participant;
}

function mediaSnapshot(media: MetaMedia): MediaSnapshot {
  return {
    id: media.id,
    ...(media.caption !== undefined ? { caption: media.caption } : {}),
    mediaType: media.mediaType,
    ...(media.mediaProductType !== undefined ? { mediaProductType: media.mediaProductType } : {}),
    permalink: media.permalink,
    timestamp: media.timestamp,
  };
}

function boundDefinition(
  definition: FlowDefinitionV2,
  mediaId: string,
  snapshot?: MediaSnapshot,
): FlowDefinitionV2 {
  return {
    ...definition,
    trigger: {
      ...definition.trigger,
      source: "specific_media",
      mediaIds: [mediaId],
      mediaSnapshots: snapshot ? [snapshot] : [],
    },
  };
}

/**
 * Notes why this campaign could not answer a comment meant for it, and leaves
 * the comment to the next automation: outside its dates, or a post Meta does
 * not let Linkar read, count as "did not match".
 */
async function passOnWithReason(
  ...details: Parameters<typeof recordCampaignConfigurationResult>
): Promise<CampaignRunnerResult> {
  const { skipped, failed } = await recordCampaignConfigurationResult(...details);
  return { ...emptyResult(), skipped, failed };
}

async function recordCampaignConfigurationResult(
  event: NormalizedEvent,
  automation: AutomationRecord,
  repository: AutomationRepository,
  status: "SKIPPED" | "FAILED",
  reason: string,
): Promise<CampaignRunnerResult> {
  await repository.recordExecution({
    workspaceId: automation.workspaceId,
    automationId: automation.id,
    externalEventId: event.id,
    dedupeKey: `${automation.id}:${event.id}:campaign:configuration`,
    status,
    reason,
  });
  return handledResult(undefined, status === "SKIPPED" ? { skipped: 1 } : { failed: 1 });
}

async function resolveNextMedia(
  event: NormalizedEvent,
  automation: AutomationRecord & { definition: FlowDefinitionV2 },
  mapping: CampaignMapping,
  repository: AutomationRepository,
  options: CampaignRunnerOptions,
  /** Only watching for the post: a refused look-up is then nobody's failure, so it leaves no trace. */
  watching = false,
): Promise<
  | { automation: AutomationRecord & { definition: FlowDefinitionV2 }; snapshot?: MediaSnapshot }
  | CampaignRunnerResult
  | null
> {
  const mediaId = event.mediaId;
  if (event.type !== "comment.created" || !mediaId) return null;

  if (automation.boundMediaId) {
    if (!isOnMedia(event, [automation.boundMediaId])) return null;
    return {
      automation: {
        ...automation,
        definition: boundDefinition(automation.definition, automation.boundMediaId),
      },
    };
  }

  if (!options.client) {
    return recordCampaignConfigurationResult(
      event,
      automation,
      repository,
      "SKIPPED",
      "Meta delivery is disabled in demo mode",
    );
  }
  if (!options.tokenEncryptionKey) {
    return recordCampaignConfigurationResult(
      event,
      automation,
      repository,
      "FAILED",
      "Token encryption key is not configured",
    );
  }

  const connection = metaConnection(mapping.connection, options.tokenEncryptionKey);
  let media: MetaMedia;
  try {
    media = await readPost(repository, options.client, connection, mediaId);
  } catch (error) {
    // A throttled read counts toward the account's cool-down like a send does.
    await recordAccountSignal(repository, { channel: "instagram", accountId: event.accountId }, error);
    if (watching) return null;
    if (error instanceof MetaApiError && error.retryable && !options.finalAttempt) throw error;
    return passOnWithReason(
      event,
      automation,
      repository,
      "FAILED",
      "Meta media lookup failed",
    );
  }

  const publishedAt = Date.parse(media.timestamp);
  const activatedAt = automation.activatedAt ? Date.parse(automation.activatedAt) : Number.NaN;
  if (
    media.id !== mediaId
    || !Number.isFinite(publishedAt)
    || !Number.isFinite(activatedAt)
    || publishedAt <= activatedAt
  ) {
    return null;
  }

  const won = await repository.bindNextMedia(
    mapping.workspaceId,
    automation.id,
    mediaId,
    new Date(publishedAt).toISOString(),
  );
  if (!won) {
    const current = await repository.getAutomation(mapping.workspaceId, automation.id);
    if (!current || current.definition.version !== 2 || current.boundMediaId !== mediaId) return null;
    return {
      automation: {
        ...current,
        definition: boundDefinition(current.definition, mediaId, mediaSnapshot(media)),
      },
      snapshot: mediaSnapshot(media),
    };
  }

  const snapshot = mediaSnapshot(media);
  return {
    automation: {
      ...automation,
      boundMediaId: mediaId,
      definition: boundDefinition(automation.definition, mediaId, snapshot),
    },
    snapshot,
  };
}

/** Binds a waiting campaign when this comment is on its post. Nothing depends on it, so a failure only waits for the next comment. */
async function watchForNextMedia(
  event: NormalizedEvent,
  automation: AutomationRecord & { definition: FlowDefinitionV2 },
  mapping: CampaignMapping,
  repository: AutomationRepository,
  options: CampaignRunnerOptions,
): Promise<void> {
  if (!options.client || !options.tokenEncryptionKey) return;
  try {
    await resolveNextMedia(event, automation, mapping, repository, options, true);
  } catch (error) {
    logger.warn("Could not check a post for a campaign waiting for the next one", {
      automationId: automation.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Whether a comment is for this campaign, as far as Linkar knows without asking Meta. */
export function isForCampaign(automation: AutomationRecord, event: NormalizedEvent): boolean {
  const { definition, boundMediaId } = automation;
  if (definition.version !== 2 || !withinSchedule(definition.schedule, new Date(event.timestamp))) return false;
  return matchCampaign(definition.trigger.source === "next_media" && boundMediaId ? boundDefinition(definition, boundMediaId) : definition, event).matched;
}

// ---------------------------------------------------------------------------
// Guarded delivery
//
// Every outbound Meta action (public reply, opening DM, follow prompt, final
// delivery) shares the same crash-safe protocol: claim a dispatch lease, send,
// persist the outcome under the lease owner, and reconcile contention (another
// worker completed it, lease expired, ownership lost). The spec below captures
// what varies per action; guardedDelivery implements the shared protocol once.
// ---------------------------------------------------------------------------

type DeliveryContext = {
  client: CampaignRunnerClient;
  connection: MetaConnection;
  profileUrl: string;
  repository: AutomationRepository;
  interactionSecret: string;
  finalAttempt: boolean;
  dispatchLeaseMs: number;
  timingObserver?: DeliveryTimingObserver;
  sourceCommentTimestamp?: number;
  /** Called when a message went out, or may have: the person has their place in today's limit. */
  onReached?: () => void;
};

type GuardedDeliverySpec = {
  action: string;
  externalEventId: string;
  payload: Record<string, unknown>;
  allowedStates: ParticipantState[];
  /** Sends via Meta; throws on provider-side rejection or missing identifiers. */
  send: (payload: Record<string, unknown>) => Promise<{ messageId?: string; recipientId?: string }>;
  /** Patch applied when a previous attempt already recorded SENT for this action. */
  onRecordedSent: (execution: ExecutionRecord) => ParticipantPatch;
  /** When non-null, a recorded SENT execution missing identifiers is treated as a failure. */
  validateRecordedExecution?: (execution: ExecutionRecord) => string | null;
  /** Patch applied after this worker's own successful send. */
  onSuccess: (ids: { messageId?: string; recipientId?: string }) => ParticipantPatch;
  /** Patch applied when the action terminally fails (recorded or fresh). */
  onFailure: (reason: string) => ParticipantPatch;
  onLimit?: (reason: string) => ParticipantPatch;
  /**
   * Epoch ms after which Meta rejects this send outright. Past it the action
   * is not attempted and `onExpired` is applied instead.
   */
  sendDeadline?: number;
  onExpired?: (reason: string) => ParticipantPatch;
  expiredReason?: string;
  /** Patch applied before rethrowing a retryable error for BullMQ to redeliver. */
  onRetryablePending?: () => ParticipantPatch;
  /**
   * Patch applied when dispatch ownership was lost mid-send. Return null to skip
   * the transition (the winner of the claim owns the outcome).
   */
  onOwnershipLost: () => ParticipantPatch | null;
  ambiguousReason: string;
  failureReason: string;
};

/**
 * Which per-account send ceiling a campaign action counts against. Keyed off
 * the Graph call the action's `send` actually makes: public_reply posts a
 * comment reply, opening_reply uses the comments-to-private-reply endpoint
 * (the one documented 750/hour limit), and everything else is an ordinary DM.
 */
function actionRateLimitBucket(action: string): SendRateLimitBucket {
  if (action === "public_reply") return "comment_reply";
  if (action === "opening_reply") return "private_reply";
  return "direct_message";
}

async function guardedDelivery(
  participant: AutomationParticipantRecord,
  spec: GuardedDeliverySpec,
  ctx: Pick<DeliveryContext, "client" | "connection" | "repository" | "finalAttempt" | "dispatchLeaseMs" | "timingObserver" | "onReached">,
): Promise<AutomationParticipantRecord> {
  const { repository } = ctx;
  const deliveryKey = deliveryKeys.campaignAction(participant.id, spec.action);
  for (; ;) {
    // The ledger read doesn't depend on the dispatch claim, so it rides along
    // with it instead of adding a serial round trip before the Meta call. A
    // ledger row only ever moves forward (to SENT/FAILED/UNKNOWN), and
    // executeOutboundDelivery stays authoritative.
    const [prepared, ledgerBefore] = await Promise.all([
      prepareDeliveryAction(
        participant,
        repository,
        spec.action,
        spec.externalEventId,
        ctx.dispatchLeaseMs,
        deliveryKey,
      ),
      repository.getOutboundDelivery(deliveryKey),
    ]);

    if (prepared.kind === "in_flight") {
      if (prepared.execution.externalEventId === spec.externalEventId) throw waitForClaim(prepared.execution);
      return currentParticipant(participant, repository);
    }

    if (prepared.kind === "sent") {
      const invalidReason = spec.validateRecordedExecution?.(prepared.execution) ?? null;
      if (invalidReason) {
        const failed = await repository.transitionParticipant(
          participant.id,
          spec.allowedStates,
          spec.onFailure(invalidReason),
        );
        return failed ?? currentParticipant(participant, repository);
      }
      const updated = await repository.transitionParticipant(
        participant.id,
        spec.allowedStates,
        spec.onRecordedSent(prepared.execution),
      );
      return updated ?? currentParticipant(participant, repository);
    }

    if (prepared.kind === "failed") {
      const failed = await repository.transitionParticipant(
        participant.id,
        spec.allowedStates,
        spec.onFailure(prepared.reason),
      );
      return failed ?? currentParticipant(participant, repository);
    }

    // prepared.kind === "send": this worker owns the compatibility dispatch lease;
    // the shared ledger is authoritative for whether Meta may be called.
    const needsProviderAttempt = !ledgerBefore
      || ledgerBefore.state === "PENDING"
      || (ledgerBefore.state === "FAILED" && ledgerBefore.retryable);
    if (needsProviderAttempt && spec.sendDeadline !== undefined && Date.now() > spec.sendDeadline) {
      // Terminal: the deadline only gets further past. Nothing was reserved yet.
      await releaseOwnedAction(participant, repository, spec.action, prepared.dispatchOwner);
      const reason = spec.expiredReason ?? spec.failureReason;
      const expired = await repository.transitionParticipant(
        participant.id,
        spec.allowedStates,
        spec.onExpired?.(reason) ?? spec.onFailure(reason),
      );
      return expired ?? currentParticipant(participant, repository);
    }
    if (needsProviderAttempt && spec.action === "public_reply") {
      // Public replies on a busy post are tapered and then skipped, never
      // deferred: posting them an hour later would still add to the same
      // burst of identical public activity Meta's spam rules target.
      const admission = await admitPublicReply(ctx.connection.igUserId, spec.externalEventId);
      if (!admission.allowed) {
        await releaseOwnedAction(participant, repository, spec.action, prepared.dispatchOwner);
        const reason = publicReplySkipMessage(admission.reason);
        const skipped = await repository.transitionParticipant(
          participant.id,
          spec.allowedStates,
          spec.onLimit?.(reason) ?? spec.onFailure(reason),
        );
        return skipped ?? currentParticipant(participant, repository);
      }
    }
    try {
      // Per-account send ceiling, checked only when Meta is actually about to
      // be called (public replies were admitted above). Quiet hours
      // deliberately do not apply: every campaign send answers something the
      // person just did (a comment, a button tap), and quiet hours only hold
      // sends nobody is waiting for - sequences, broadcasts and follow-ups.
      if (needsProviderAttempt && spec.action !== "public_reply") {
        // Distinct from the automation's daily limit, which is a product
        // setting: this one exists to keep the connected account under Meta's own
        // throttling. The dispatch lease is released (in the catch below, as for
        // every hold) so the participant is retried rather than spending its budget.
        const rateLimit = await checkSendRateLimit(
          ctx.connection.igUserId,
          actionRateLimitBucket(spec.action),
        );
        if (!rateLimit.allowed) {
          throw new SendDeferredError("Send rate limit reached for this Instagram account", rateLimit.retryAfterMs);
        }
      }

      let sentIds: { messageId?: string; recipientId?: string } = {};
      const delivery = await executeOutboundDelivery({
        deliveryKey,
        workspaceId: participant.workspaceId,
        automationId: participant.automationId,
        participantId: participant.id,
        instagramAccountId: participant.instagramAccountId,
        // Everyone can read a public reply; it is no part of their conversation.
        recipientId: spec.action === "public_reply" ? undefined : participant.igScopedUserId,
        kind: "CAMPAIGN_ACTION",
        payload: spec.payload,
        claimLeaseMs: ctx.dispatchLeaseMs,
        repository,
        timingObserver: ctx.timingObserver,
      }, async (payload) => {
        sentIds = await spec.send(payload);
        return { id: sentIds.messageId, recipient_id: sentIds.recipientId };
      });

      if ((delivery.status === "SENT" || delivery.status === "UNKNOWN") && !delivery.reused) ctx.onReached?.();

      if (delivery.status === "BUSY") {
        await releaseOwnedAction(participant, repository, spec.action, prepared.dispatchOwner);
        return currentParticipant(participant, repository);
      }
      if (delivery.status === "FAILED" && delivery.retryable && !ctx.finalAttempt) {
        await releaseOwnedAction(participant, repository, spec.action, prepared.dispatchOwner);
        if (spec.onRetryablePending) {
          await repository.transitionParticipant(participant.id, spec.allowedStates, spec.onRetryablePending());
        }
        throw new MetaApiError(delivery.error, 503, true);
      }
      if (delivery.status === "FAILED" || delivery.status === "UNKNOWN") {
        // A known outcome keeps its own reason - the plan's monthly limit, or
        // Meta's rejection in plain English - instead of blaming Meta for a
        // send that was never attempted.
        const reason = delivery.status === "UNKNOWN"
          ? spec.ambiguousReason
          : delivery.error.trim() || spec.failureReason;
        await completeOwnedAction(
          participant,
          repository,
          spec.action,
          prepared.dispatchOwner,
          "FAILED",
          undefined,
          reason,
        );
        const failed = await repository.transitionParticipant(
          participant.id,
          spec.allowedStates,
          spec.onFailure(reason),
        );
        return failed ?? currentParticipant(participant, repository);
      }

      if (delivery.reused) {
        sentIds = { messageId: delivery.providerMessageId };
      }
      const completed = await completeOwnedAction(
        participant,
        repository,
        spec.action,
        prepared.dispatchOwner,
        "SENT",
        sentIds.messageId,
        undefined,
        sentIds.recipientId,
      );
      if (!completed) {
        if (await getActionExecution(participant, repository, spec.action)) continue;
        const patch = spec.onOwnershipLost();
        if (!patch) return currentParticipant(participant, repository);
        const failed = await repository.transitionParticipant(participant.id, spec.allowedStates, patch);
        return failed ?? currentParticipant(participant, repository);
      }

      const updated = await repository.transitionParticipant(
        participant.id,
        spec.allowedStates,
        spec.onSuccess(sentIds),
      );
      return updated ?? currentParticipant(participant, repository);
    } catch (error) {
      const deferral = findSendDeferral(error);
      if (deferral) {
        // A held send: the hourly ceiling above, or (from
        // executeOutboundDelivery) a cool-down or the slow restart after Meta
        // limited the account. Give the dispatch lease back first.
        await releaseOwnedAction(participant, repository, spec.action, prepared.dispatchOwner);
        if (spec.action === "public_reply") {
          // Skipped, never deferred, like one over the public-reply budget
          // above. A parked public reply could also stay pending forever:
          // once its DM sibling ends the flow (failed or expired),
          // processExistingCampaignParticipant returns before it.
          const reason = deferral.message === ACCOUNT_RECOVERING_REASON
            ? PUBLIC_REPLY_RECOVERING_MESSAGE
            : PUBLIC_REPLY_THROTTLED_MESSAGE;
          const skipped = await repository.transitionParticipant(
            participant.id,
            spec.allowedStates,
            spec.onLimit?.(reason) ?? spec.onFailure(reason),
          );
          return skipped ?? currentParticipant(participant, repository);
        }
        // Mark the step pending before the job is parked, so the retry can
        // claim it and send instead of finding it taken and dropping the DM.
        if (spec.onRetryablePending) {
          await repository.transitionParticipant(participant.id, spec.allowedStates, spec.onRetryablePending());
        }
      }
      throw error;
    }
  }
}

async function deliverPublicReply(
  participant: AutomationParticipantRecord,
  definition: FlowDefinitionV2,
  ctx: DeliveryContext,
): Promise<AutomationParticipantRecord> {
  const text = selectPublicReply(
    definition.publicReplies,
    participant.automationId,
    participant.sourceCommentId,
  );
  if (!text) {
    const skipped = await ctx.repository.transitionParticipant(
      participant.id,
      PUBLIC_REPLY_ACTION_STATES,
      { publicReplyStatus: "SKIPPED" },
    );
    return skipped ?? participant;
  }

  return guardedDelivery(
    participant,
    {
      action: "public_reply",
      externalEventId: participant.sourceCommentId,
      payload: { commentId: participant.sourceCommentId, text: personalize(text, templateVars(participant)) },
      allowedStates: PUBLIC_REPLY_ACTION_STATES,
      send: async (payload) => ({
        messageId: (await ctx.client.replyToComment(
          ctx.connection,
          String(payload.commentId),
          String(payload.text),
        )).id,
      }),
      onRecordedSent: (execution) => ({
        publicReplyStatus: "SENT",
        publicReplyProviderId: execution.providerMessageId,
        publicReplySentAt: execution.createdAt,
        publicReplyError: undefined,
      }),
      onSuccess: (ids) => ({
        publicReplyStatus: "SENT",
        publicReplyProviderId: ids.messageId,
        publicReplySentAt: new Date().toISOString(),
        publicReplyError: undefined,
      }),
      onFailure: (reason) => ({ publicReplyStatus: "FAILED", publicReplyError: reason }),
      onLimit: (reason) => ({ publicReplyStatus: "SKIPPED", publicReplyError: reason }),
      onRetryablePending: () => ({
        publicReplyStatus: "PENDING",
        publicReplyError: "Meta public reply temporarily failed",
      }),
      onOwnershipLost: () => ({
        publicReplyStatus: "FAILED",
        publicReplyError: "Meta public reply dispatch ownership was lost",
      }),
      ambiguousReason: "Meta public reply outcome is ambiguous; delivery was not retried",
      failureReason: "Meta public reply failed",
    },
    ctx,
  );
}

/**
 * The earliest known time for the source comment: the comment event's own
 * timestamp when the caller has it, otherwise the participant's creation
 * time, which can only be later than the comment. Either way an old comment
 * is never mistaken for a fresh one.
 */
function sourceCommentTime(
  participant: AutomationParticipantRecord,
  sourceCommentTimestamp: number | undefined,
): number | undefined {
  const known = [sourceCommentTimestamp, Date.parse(participant.createdAt)]
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return known.length > 0 ? Math.min(...known) : undefined;
}

async function deliverOpeningReply(
  participant: AutomationParticipantRecord,
  definition: FlowDefinitionV2,
  ctx: DeliveryContext,
): Promise<AutomationParticipantRecord> {
  const pickedOpening = pickVariant(participant.id, "opening", definition.openingMessage.text, definition.openingMessage.textVariants);
  const vars = templateVars(participant);
  const openingMessage = {
    text: personalizeAboveButton(pickedOpening.text, vars),
    buttons: [{
      type: "postback" as const,
      title: renderButtonLabel(definition.openingMessage.optInButtonLabel, vars),
      payload: createInteractionPayload(
        { participantId: participant.id, action: "opt_in" },
        ctx.interactionSecret,
      ),
    }],
  };
  const commentAt = sourceCommentTime(participant, ctx.sourceCommentTimestamp);
  return guardedDelivery(
    participant,
    {
      action: "opening_reply",
      externalEventId: participant.sourceCommentId,
      payload: { commentId: participant.sourceCommentId, message: openingMessage },
      allowedStates: ["COMMENT_MATCHED"],
      ...(commentAt !== undefined ? { sendDeadline: commentAt + PRIVATE_REPLY_WINDOW_MS } : {}),
      expiredReason: PRIVATE_REPLY_EXPIRED_ERROR,
      onExpired: (reason) => ({ state: "EXPIRED", openingStatus: "SKIPPED", openingError: reason }),
      send: async (payload) => {
        const response = await ctx.client.sendPrivateReply(
          ctx.connection,
          String(payload.commentId),
          payload.message as { text: string; buttons: [{ type: "postback"; title: string; payload: string }] },
        );
        if (!response.message_id || !response.recipient_id) {
          throw new Error("Meta accepted the opening reply without delivery identifiers");
        }
        return { messageId: response.message_id, recipientId: response.recipient_id };
      },
      onRecordedSent: (execution) => ({
        state: "OPENING_SENT",
        openingStatus: "SENT",
        openingProviderId: execution.providerMessageId,
        openingSentAt: execution.createdAt,
        openingError: undefined,
        igScopedUserId: execution.providerRecipientId,
        variantLabel: pickedOpening.label,
      }),
      validateRecordedExecution: (execution) =>
        !execution.providerMessageId || !execution.providerRecipientId
          ? "Recorded opening delivery success is missing provider identifiers"
          : null,
      onSuccess: (ids) => ({
        state: "OPENING_SENT",
        openingStatus: "SENT",
        openingProviderId: ids.messageId,
        openingSentAt: new Date().toISOString(),
        openingError: undefined,
        igScopedUserId: ids.recipientId,
        variantLabel: pickedOpening.label,
      }),
      onFailure: (reason) => ({ state: "FAILED", openingStatus: "FAILED", openingError: reason }),
      onRetryablePending: () => ({
        openingStatus: "PENDING",
        openingError: "Meta opening reply temporarily failed",
      }),
      onOwnershipLost: () => ({
        state: "FAILED",
        openingStatus: "FAILED",
        openingError: "Meta opening reply dispatch ownership was lost",
      }),
      ambiguousReason: "Meta opening reply outcome is ambiguous; delivery was not retried",
      failureReason: "Meta opening reply failed",
    },
    ctx,
  );
}

/** Where someone is after "please follow", which answers the follower check of `checkedAt`. */
function askedToFollow(checkedAt: number, recheckCount: number): ParticipantPatch {
  return {
    state: "FOLLOW_REQUIRED",
    followStatus: false,
    followCheckedAt: new Date(checkedAt).toISOString(),
    followCheckError: undefined,
    messagingWindowExpiresAt: new Date(checkedAt + MESSAGING_WINDOW_MS).toISOString(),
    recheckCount,
  };
}

async function promptForFollow(
  participant: AutomationParticipantRecord,
  definition: FlowDefinitionV2,
  event: NormalizedEvent,
  /** How many times they asked to be checked again, this one included. */
  recheckCount: number,
  ctx: DeliveryContext,
): Promise<AutomationParticipantRecord> {
  const vars = templateVars(participant);
  const followMessage: MetaMessage = {
    type: "button_template",
    text: personalizeAboveButton(definition.followGate.notFollowingMessage, vars),
    buttons: [
      { type: "web_url", title: "Visit Profile", url: ctx.profileUrl },
      {
        type: "postback",
        title: renderButtonLabel(definition.followGate.recheckButtonLabel, vars),
        payload: createInteractionPayload(
          { participantId: participant.id, action: "recheck" },
          ctx.interactionSecret,
          event.timestamp,
        ),
      },
    ],
  };
  return guardedDelivery(
    participant,
    {
      action: `follow_prompt:${event.id}`,
      externalEventId: event.id,
      payload: {
        recipientId: event.recipientId!,
        message: followMessage,
      },
      allowedStates: [participant.state],
      send: async (payload) => {
        const response = await ctx.client.sendDirectMessage(
          ctx.connection,
          String(payload.recipientId),
          payload.message as MetaMessage,
        );
        if (!response.message_id) {
          throw new Error("Meta accepted the follow prompt without a delivery identifier");
        }
        return { messageId: response.message_id };
      },
      onRecordedSent: () => askedToFollow(event.timestamp, recheckCount),
      onSuccess: () => askedToFollow(event.timestamp, recheckCount),
      onFailure: (reason) => ({ state: "FAILED", finalDeliveryError: reason }),
      onRetryablePending: undefined,
      // The worker that wins the re-claim owns the follow-prompt outcome; no
      // terminal transition is forced here (matches historical behavior).
      onOwnershipLost: () => null,
      ambiguousReason: "Meta follow prompt outcome is ambiguous; delivery was not retried",
      failureReason: "Meta follow prompt failed",
    },
    ctx,
  );
}

const COOLDOWN_NOTICE_TEXT = "Give it a few more seconds, then tap the button below again.";

/**
 * For the one campaign send that does not go through executeOutboundDelivery,
 * and for the reads a campaign makes (media and follow status), what that does
 * with Meta's refusal of any other send: a block pauses the whole account (its
 * plain reason is returned, to store on this send) and a throttle counts
 * toward the account's cool-down. Null for any other refusal. Never throws.
 */
async function recordAccountSignal(
  repository: AutomationRepository,
  target: SendPauseTarget,
  error: unknown,
): Promise<string | null> {
  const signal = providerAccountSignal(error);
  if (signal === "account_blocked") return (await pauseAccountAfterBlock(repository, target)).reason;
  if (signal === "rate_limited") {
    await recordAccountThrottle(target, { usage: error instanceof MetaApiError ? error.usage : null });
  }
  return null;
}

async function sendCooldownNotice(
  participant: AutomationParticipantRecord,
  definition: FlowDefinitionV2,
  event: NormalizedEvent,
  ctx: DeliveryContext,
): Promise<void> {
  const action = `cooldown_notice:${event.id}`;
  const prepared = await prepareDeliveryAction(
    participant,
    ctx.repository,
    action,
    event.id,
    ctx.dispatchLeaseMs,
    null,
  );
  if (prepared.kind !== "send") return;

  const pauseTarget: SendPauseTarget = { channel: "instagram", accountId: participant.instagramAccountId };
  const rateLimit = await checkSendRateLimit(ctx.connection.igUserId, "direct_message");
  if (!rateLimit.allowed) {
    await releaseOwnedAction(participant, ctx.repository, action, prepared.dispatchOwner);
    throw new SendDeferredError("Send rate limit reached for this Instagram account", rateLimit.retryAfterMs);
  }

  // The same account gate every other send passes in executeOutboundDelivery,
  // checked after the hourly ceiling as guardedDelivery does, so a notice the
  // ceiling holds never takes a slot of the slow restart's share. This notice
  // only means something right now, so while Meta has the account paused,
  // cooling down or restarting slowly it is skipped, not held.
  if ((await checkAccountSendGate(pauseTarget)).status !== "open") {
    await releaseOwnedAction(participant, ctx.repository, action, prepared.dispatchOwner);
    return;
  }

  const text = await linkarLineOn(participant.workspaceId) ? withLinkarLine(COOLDOWN_NOTICE_TEXT, "withButton") : COOLDOWN_NOTICE_TEXT;
  const providerStartedAt = performance.now();
  ctx.timingObserver?.providerStarted();
  try {
    const response = await ctx.client.sendDirectMessage(
      ctx.connection,
      event.recipientId!,
      {
        type: "button_template",
        text,
        buttons: [{
          type: "postback",
          title: renderButtonLabel(definition.followGate.recheckButtonLabel, templateVars(participant)),
          payload: createInteractionPayload(
            { participantId: participant.id, action: "recheck" },
            ctx.interactionSecret,
            event.timestamp,
          ),
        }],
      },
    );
    if (!response.message_id) throw new Error("Meta accepted the cooldown notice without a delivery identifier");
    await completeOwnedAction(participant, ctx.repository, action, prepared.dispatchOwner, "SENT", response.message_id);
    await recordNotice(ctx.repository, {
      deliveryKey: deliveryKeys.campaignAction(participant.id, action),
      workspaceId: participant.workspaceId,
      automationId: participant.automationId,
      participantId: participant.id,
      instagramAccountId: participant.instagramAccountId,
      recipientId: event.recipientId!,
      kind: "CAMPAIGN_ACTION",
      payload: { type: "text", text },
      providerMessageId: response.message_id,
    });
  } catch (error) {
    const reason = await recordAccountSignal(ctx.repository, pauseTarget, error) ?? "Meta cooldown notice failed";
    await completeOwnedAction(participant, ctx.repository, action, prepared.dispatchOwner, "FAILED", undefined, reason);
  } finally {
    ctx.timingObserver?.providerFinished(performance.now() - providerStartedAt);
  }
}

async function deliverFinalMessage(
  verified: AutomationParticipantRecord,
  definition: FlowDefinitionV2,
  event: NormalizedEvent,
  ctx: DeliveryContext,
): Promise<AutomationParticipantRecord> {
  const picked = pickVariant(verified.id, "delivery", definition.delivery.text, definition.delivery.textVariants);
  const vars = templateVars(verified);
  const deliveryText = personalizeAboveButton(picked.text, vars);
  // Deliveries point at the click-tracking redirect so link performance is
  // measurable per participant; the redirect forwards to the real target.
  const deliveryUrl = trackedDeliveryUrl(verified.id, definition.delivery.url);
  const message: MetaMessage = definition.delivery.buttonLabel
    ? {
      type: "button",
      text: deliveryText,
      buttonLabel: renderButtonLabel(definition.delivery.buttonLabel, vars),
      url: deliveryUrl,
    }
    : { type: "link", text: deliveryText, url: deliveryUrl };

  return guardedDelivery(
    verified,
    {
      action: "final_delivery",
      externalEventId: event.id,
      payload: { recipientId: event.recipientId!, message },
      allowedStates: ["FOLLOW_VERIFIED"],
      send: async (payload) => {
        const response = await ctx.client.sendDirectMessage(
          ctx.connection,
          String(payload.recipientId),
          payload.message as MetaMessage,
        );
        if (!response.message_id) {
          throw new Error("Meta accepted the final delivery without a delivery identifier");
        }
        return { messageId: response.message_id };
      },
      onRecordedSent: (execution) => ({
        state: "LINK_SENT",
        finalDeliveryStatus: "SENT",
        finalProviderId: execution.providerMessageId,
        finalDeliveredAt: execution.createdAt,
        finalDeliveryError: undefined,
        deliveryVariantLabel: picked.label,
      }),
      validateRecordedExecution: (execution) =>
        !execution.providerMessageId
          ? "Recorded final delivery success is missing provider identifier"
          : null,
      onSuccess: (ids) => ({
        state: "LINK_SENT",
        finalDeliveryStatus: "SENT",
        finalProviderId: ids.messageId,
        finalDeliveredAt: new Date().toISOString(),
        finalDeliveryError: undefined,
        deliveryVariantLabel: picked.label,
      }),
      onFailure: (reason) => ({
        state: "FAILED",
        finalDeliveryStatus: "FAILED",
        finalDeliveryError: reason,
      }),
      onRetryablePending: () => ({
        finalDeliveryStatus: "PENDING",
        finalDeliveryError: "Meta final delivery temporarily failed",
      }),
      onOwnershipLost: () => ({
        state: "FAILED",
        finalDeliveryStatus: "FAILED",
        finalDeliveryError: "Meta final delivery dispatch ownership was lost",
      }),
      ambiguousReason: "Meta final delivery outcome is ambiguous; delivery was not retried",
      failureReason: "Meta final delivery failed",
    },
    ctx,
  );
}

async function verifyAndDeliver(
  participant: AutomationParticipantRecord,
  definition: FlowDefinitionV2,
  event: NormalizedEvent,
  ctx: DeliveryContext,
): Promise<AutomationParticipantRecord> {
  const verified = await ctx.repository.transitionParticipant(
    participant.id,
    [participant.state],
    {
      state: "FOLLOW_VERIFIED",
      followStatus: true,
      followCheckedAt: new Date(event.timestamp).toISOString(),
      followCheckError: undefined,
      messagingWindowExpiresAt: new Date(event.timestamp + MESSAGING_WINDOW_MS).toISOString(),
      finalDeliveryStatus: "PENDING",
    },
  );
  if (!verified) return currentParticipant(participant, ctx.repository);
  return deliverFinalMessage(verified, definition, event, ctx);
}

/** Whether a public reply or first message went out for a comment, or may have, whatever its record says. */
async function hasBeenAnswered(participant: AutomationParticipantRecord, repository: AutomationRepository): Promise<boolean> {
  const sent = await Promise.all(["public_reply", "opening_reply"].map((action) =>
    repository.getOutboundDelivery(deliveryKeys.campaignAction(participant.id, action))));
  return sent.some((delivery) => delivery !== null && ["CLAIMED", "SENT", "UNKNOWN"].includes(delivery.state));
}

export async function processExistingCampaignParticipant(
  participant: AutomationParticipantRecord,
  mapping: CampaignMapping,
  repository: AutomationRepository,
  options: CampaignRunnerOptions,
  knownAutomation?: AutomationRecord,
): Promise<CampaignRunnerResult> {
  // A quick tap has the link before a public reply that needs a second try.
  const owesPublicReply = participant.state === "LINK_SENT" && participant.publicReplyStatus === "PENDING";
  if (["LINK_SENT", "EXPIRED", "FAILED"].includes(participant.state) && !owesPublicReply) {
    return handledResult(participant.id);
  }

  const automation = knownAutomation?.id === participant.automationId
    ? knownAutomation
    : await loadParticipantAutomation(participant, repository, options);
  if (!automation || automation.definition.version !== 2) {
    await repository.transitionParticipant(participant.id, [participant.state], {
      state: "FAILED",
      openingError: "Original campaign definition is unavailable",
    });
    return handledResult(participant.id, { failed: 1 });
  }
  // The owner's pause is a kill switch: a comment parked by an account
  // cool-down, or replayed, must not send after it. The participant is left
  // untouched (the hourly sweep expires it) so resuming changes nothing else.
  if (options.requireActiveAutomation && !automationIsLive(automation)) {
    logger.info("Campaign comment skipped: automation paused", {
      automationId: automation.id,
      participantId: participant.id,
    });
    return handledResult(participant.id, { skipped: 1 });
  }
  if (!options.client) {
    return handledResult(participant.id, { skipped: 1 });
  }
  if (!options.tokenEncryptionKey || !options.interactionSecret) {
    await repository.transitionParticipant(participant.id, [participant.state], {
      state: "FAILED",
      openingError: !options.tokenEncryptionKey
        ? "Token encryption key is not configured"
        : "Interaction signing secret is not configured",
    });
    return handledResult(participant.id, { failed: 1 });
  }

  let reached = false;
  const ctx: DeliveryContext = {
    client: options.client,
    connection: metaConnection(mapping.connection, options.tokenEncryptionKey),
    profileUrl: instagramProfileUrl(mapping.connection),
    repository,
    interactionSecret: options.interactionSecret,
    finalAttempt: options.finalAttempt === true,
    dispatchLeaseMs: options.dispatchLeaseMs ?? DEFAULT_DISPATCH_LEASE_MS,
    timingObserver: options.timingObserver,
    sourceCommentTimestamp: options.sourceCommentTimestamp,
    onReached: () => { reached = true; },
  };

  // The daily limit counts people: the public reply and the first DM share one
  // place, and whoever has had either of them may finish, today or later. An
  // owner who asks for one person by name is not held up by it.
  const dailySendLimit = options.ownerRetry ? undefined : automation.definition.dailySendLimit;
  const hasTheirPlace = participant.publicReplyStatus === "SENT" || participant.openingStatus === "SENT";
  const place = hasTheirPlace
    ? undefined
    : await reserveDailySendSlots({
      repository,
      automationId: participant.automationId,
      workspaceId: participant.workspaceId,
      limit: dailySendLimit,
      lastReplyAt: async () => options.reachedBefore?.find((reached) => reached.automationId === automation.id)?.openingSentAt,
    }, 1);
  // On a full day the place may be their own: whoever stopped after the first
  // of the two messages could not write that down any more.
  if (place && !place.allowed && !await hasBeenAnswered(participant, repository)) {
    const reason = DAILY_LIMIT_REASON;
    await repository.transitionParticipant(participant.id, ["COMMENT_MATCHED"], {
      publicReplyStatus: "SKIPPED",
      ...(automation.definition.publicReplies.length ? { publicReplyError: reason } : {}),
      openingStatus: "SKIPPED",
      openingError: reason,
    });
    return handledResult(participant.id, { skipped: 1 });
  }

  const deliveries: Promise<AutomationParticipantRecord>[] = [];
  if (participant.publicReplyStatus !== "SENT" && participant.publicReplyStatus !== "SKIPPED") {
    deliveries.push(deliverPublicReply(participant, automation.definition, ctx));
  }
  if (participant.openingStatus !== "SENT" && participant.state !== "FAILED") {
    deliveries.push(deliverOpeningReply(participant, automation.definition, ctx));
  }

  // These are distinct Meta operations with independent durable claims. Waiting
  // for both to settle avoids retrying the queue job while its sibling send is
  // still in flight, while removing the public-reply round trip from DM latency.
  const deliveryResults = await Promise.allSettled(deliveries);
  if (place && !reached) await releaseDailySendSlots({ repository, automationId: participant.automationId }, place);
  const failedDelivery = deliveryResults.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failedDelivery) throw failedDelivery.reason;

  participant = await currentParticipant(participant, repository);
  if (participant.openingStatus === "SENT") {
    return handledResult(participant.id, { sent: 1 });
  }
  if (participant.state === "FAILED" || participant.openingStatus === "FAILED") {
    return handledResult(participant.id, { failed: 1 });
  }
  if (participant.openingStatus === "SKIPPED") {
    return handledResult(participant.id, { skipped: 1 });
  }
  return handledResult(participant.id);
}

export async function processCampaignEvent(
  event: NormalizedEvent,
  automation: AutomationRecord,
  mapping: CampaignMapping,
  repository: AutomationRepository,
  options: CampaignRunnerOptions,
): Promise<CampaignRunnerResult> {
  if (event.type === "comment.created" && event.commentId && !options.sourceParticipantChecked) {
    const existing = await repository.findParticipantBySource(
      mapping.workspaceId,
      event.accountId,
      event.commentId,
    );
    if (existing) {
      return processExistingCampaignParticipant(
        existing,
        mapping,
        repository,
        { ...options, sourceCommentTimestamp: event.timestamp, requireActiveAutomation: true },
      );
    }
  }
  if (automation.definition.version !== 2) return emptyResult();
  let campaign = automation as AutomationRecord & { definition: FlowDefinitionV2 };
  let resolvedSnapshot: MediaSnapshot | undefined;

  if (campaign.definition.trigger.source === "next_media") {
    const inSchedule = withinSchedule(campaign.definition.schedule, new Date(event.timestamp));
    if (!campaign.boundMediaId && (!inSchedule || !matchCampaignText(campaign.definition, event).matched)) {
      // Not a comment to answer, so nothing waits for it. It may still be the
      // first sign of the post this campaign is waiting for.
      const endsAt = campaign.definition.schedule?.endsAt;
      if (event.type === "comment.created" && !(endsAt && Date.parse(endsAt) <= event.timestamp)) {
        const watching = watchForNextMedia(event, campaign, mapping, repository, options);
        if (options.runAlongside) options.runAlongside(watching);
        else await watching;
      }
      return emptyResult();
    }
    const resolved = await resolveNextMedia(event, campaign, mapping, repository, options);
    if (!resolved) return emptyResult();
    if ("handled" in resolved) return resolved;
    campaign = resolved.automation;
    resolvedSnapshot = resolved.snapshot;
  }

  const match = matchCampaign(campaign.definition, event);
  if (!match.matched) return emptyResult();

  if (!withinSchedule(campaign.definition.schedule, new Date(event.timestamp))) {
    return passOnWithReason(
      event,
      campaign,
      repository,
      "SKIPPED",
      OUTSIDE_SCHEDULE_REASON,
    );
  }

  if (!event.commentId || !event.mediaId) {
    return passOnWithReason(
      event,
      campaign,
      repository,
      "FAILED",
      "Campaign comments require comment and media IDs",
    );
  }

  // Someone who has this campaign's message keeps the comment here, as with
  // "reply once per person" elsewhere: it was answered, nobody else takes it.
  const oncePerPerson = campaign.definition.trigger.replyOncePerUser !== false ? event.recipientId : undefined;
  const alreadyReplied = () =>
    recordCampaignConfigurationResult(event, campaign, repository, "SKIPPED", ALREADY_REPLIED_REASON);
  if (oncePerPerson) {
    const reachedBefore = options.reachedBefore
      ?? await repository.listCommenterParticipants(mapping.workspaceId, event.accountId, event.commentId, oncePerPerson);
    if (reachedBefore.some((reached) => reached.automationId === campaign.id && hadTheMessage(reached))) {
      return alreadyReplied();
    }
  }

  if (!options.client) {
    return recordCampaignConfigurationResult(
      event,
      campaign,
      repository,
      "SKIPPED",
      "Meta delivery is disabled in demo mode",
    );
  }
  if (!options.tokenEncryptionKey) {
    return recordCampaignConfigurationResult(
      event,
      campaign,
      repository,
      "FAILED",
      "Token encryption key is not configured",
    );
  }
  if (!options.interactionSecret) {
    return recordCampaignConfigurationResult(
      event,
      campaign,
      repository,
      "FAILED",
      "Interaction signing secret is not configured",
    );
  }

  const connection = metaConnection(mapping.connection, options.tokenEncryptionKey);
  let snapshot = resolvedSnapshot
    ?? campaign.definition.trigger.mediaSnapshots.find((candidate) => candidate.id === event.mediaId);
  if (!snapshot) {
    try {
      const media = await readPost(repository, options.client, connection, event.mediaId);
      if (media.id !== event.mediaId) {
        return passOnWithReason(
          event,
          campaign,
          repository,
          "FAILED",
          "Meta media lookup did not match the comment media",
        );
      }
      snapshot = mediaSnapshot(media);
    } catch (error) {
      await recordAccountSignal(repository, { channel: "instagram", accountId: event.accountId }, error);
      if (error instanceof MetaApiError && error.retryable && !options.finalAttempt) throw error;
      return passOnWithReason(
        event,
        campaign,
        repository,
        "FAILED",
        "Meta media lookup failed",
      );
    }
  }

  if (await options.answeredElsewhere?.()) return emptyResult();

  const participant: CreateParticipantInput = {
    workspaceId: mapping.workspaceId,
    automationId: campaign.id,
    instagramAccountId: event.accountId,
    sourceCommentId: event.commentId,
    sourceMediaId: event.mediaId,
    sourceMediaSnapshot: snapshot,
    ...(event.senderUsername ? { username: event.senderUsername } : {}),
    ...(match.keyword ? { matchedKeyword: match.keyword } : {}),
  };
  const created = oncePerPerson
    ? await startOncePerPerson(repository, participant, oncePerPerson)
    : await repository.createParticipant(participant);
  if (!created) return alreadyReplied();
  return processExistingCampaignParticipant(
    created.record,
    mapping,
    repository,
    { ...options, sourceCommentTimestamp: event.timestamp, requireActiveAutomation: true },
    campaign,
  );
}

async function failInteractionParticipant(
  participant: AutomationParticipantRecord,
  repository: AutomationRepository,
  reason: string,
): Promise<CampaignRunnerResult> {
  await repository.transitionParticipant(participant.id, [participant.state], {
    state: "FAILED",
    followCheckError: reason,
  });
  return handledResult(participant.id, { failed: 1 });
}

/**
 * A tap can be faster than the note that the message with the button went out,
 * and when the worker stops at that moment, or Meta never answers, there is no
 * such note. The button is as good: Linkar signed it, and only that message has
 * it. So the record moves on to where the person is already, and whoever is
 * still writing it down finds it there.
 */
async function catchUpWithTap(
  participant: AutomationParticipantRecord,
  button: { action: "opt_in" | "recheck"; madeAt: number },
  definition: FlowDefinitionV2,
  event: NormalizedEvent,
  repository: AutomationRepository,
): Promise<AutomationParticipantRecord> {
  const moveOn = async (patch: ParticipantPatch) =>
    await repository.transitionParticipant(participant.id, [participant.state], patch) ?? currentParticipant(participant, repository);

  if (button.action === "opt_in" && isWithoutFirstMessage(participant)) {
    const personId = event.recipientId!;
    const { text, label } = pickVariant(participant.id, "opening", definition.openingMessage.text, definition.openingMessage.textVariants);
    const arrived: ParticipantPatch = {
      state: "OPENING_SENT",
      openingStatus: "SENT",
      openingSentAt: new Date(event.timestamp).toISOString(),
      openingError: undefined,
      igScopedUserId: personId,
      variantLabel: label,
    };
    if (participant.state === "COMMENT_MATCHED") return moveOn(arrived);

    // Given up, and shown to the owner as a message that may not have arrived.
    await recordNotice(repository, {
      deliveryKey: deliveryKeys.campaignAction(participant.id, "opening_reply"),
      workspaceId: participant.workspaceId,
      automationId: participant.automationId,
      participantId: participant.id,
      instagramAccountId: participant.instagramAccountId,
      recipientId: personId,
      kind: "CAMPAIGN_ACTION",
      payload: { type: "text", text },
    });
    if (participant.oncePerPersonKey || definition.trigger.replyOncePerUser === false) return moveOn(arrived);
    return await continueEarlierComment(participant, personId, arrived, repository) ?? currentParticipant(participant, repository);
  }

  // The button of "please follow" carries the time of its check. One of "give
  // it a few more seconds" is younger than the last check too, but by less
  // than it takes until the next.
  const checkedAt = participant.followCheckedAt ? Date.parse(participant.followCheckedAt) : 0;
  const isAhead = button.action === "recheck" && button.madeAt - checkedAt >= RECHECK_COOLDOWN_MS;
  if (isAhead && (participant.state === "OPTED_IN" || participant.state === "FOLLOW_REQUIRED")) {
    return moveOn(askedToFollow(button.madeAt, participant.state === "OPTED_IN" ? participant.recheckCount : participant.recheckCount + 1));
  }
  return participant;
}

/** Whether the 24 hours to answer someone had run out when they tapped. */
function tappedLate(participant: AutomationParticipantRecord, tappedAt: number): boolean {
  const windowEnd = participant.messagingWindowExpiresAt
    ? Date.parse(participant.messagingWindowExpiresAt)
    : Date.parse(participant.createdAt) + MESSAGING_WINDOW_MS;
  return participant.state === "EXPIRED" || tappedAt >= windowEnd;
}

/**
 * Opens a closed record again for someone who taps: one the hourly clean-up
 * ended after a day, or one that failed on the way. Null when there is nothing
 * left to send them. A link that may have reached them after all goes out once
 * more only when they ask again, which a double tap does not.
 */
export async function reopenForTap(
  participant: AutomationParticipantRecord,
  event: NormalizedEvent,
  repository: AutomationRepository,
  action: "opt_in" | "recheck",
): Promise<AutomationParticipantRecord | null> {
  if (participant.openingStatus !== "SENT" || participant.finalDeliveryStatus === "SENT") return null;
  const asksAgain = event.timestamp - Date.parse(participant.followCheckedAt ?? "") >= RECHECK_COOLDOWN_MS;
  if (participant.finalDeliveryStatus === "FAILED" && !await reopenStep(participant, "final_delivery", repository, asksAgain)) return null;
  return repository.transitionParticipant(participant.id, [participant.state], {
    state: action === "recheck" || participant.followStatus !== undefined ? "FOLLOW_REQUIRED" : "OPENING_SENT",
    messagingWindowExpiresAt: new Date(event.timestamp + MESSAGING_WINDOW_MS).toISOString(),
    finalDeliveryStatus: "PENDING",
    finalDeliveryError: undefined,
    followCheckError: undefined,
  });
}

/** Lets a step that never reached the person be tried again; false when it did, or may have (unless `evenIfUnsure`). */
export async function reopenStep(
  participant: AutomationParticipantRecord,
  action: string,
  repository: AutomationRepository,
  evenIfUnsure = false,
): Promise<boolean> {
  const deliveryKey = deliveryKeys.campaignAction(participant.id, action);
  if (evenIfUnsure) {
    // Left behind by a worker that stopped, and the clean-up has not been by yet.
    const delivery = await repository.getOutboundDelivery(deliveryKey);
    if (delivery?.state === "CLAIMED" && Date.parse(delivery.claimExpiresAt ?? "") <= Date.now()) {
      await markUnknown(repository, deliveryKey, delivery.claimOwner, "Interrupted while sending");
    }
  }
  return repository.clearUndeliveredStep(participant.workspaceId, deliveryKey, actionDedupeKey(participant.id, action), evenIfUnsure);
}

/**
 * Claims the answer to a tap: number 0 for the first, then one for every time
 * the person asks again. Two quick taps go for the same number, so one of them
 * answers. A number whose answer failed, or led nowhere because the person is
 * still where this tap found them, does not stand in the way of the next.
 */
async function claimTap(
  participant: AutomationParticipantRecord,
  repository: AutomationRepository,
  kind: "follow_check" | "direct_delivery",
  eventId: string,
): Promise<{ action: string; number: number } | null> {
  const first = participant.state === "OPTED_IN" ? participant.recheckCount : participant.recheckCount + 1;
  for (let number = first; number <= MAX_RECHECKS; number += 1) {
    const action = number === 0 ? `${kind}:opt_in` : `${kind}:recheck:${number}`;
    if (await actionClaim(participant, repository, action, eventId)) return { action, number };
    const [taken, now] = await Promise.all([
      getActionExecution(participant, repository, action),
      currentParticipant(participant, repository),
    ]);
    if (taken?.status === "PROCESSING" && taken.externalEventId === eventId) throw waitForClaim(taken);
    const hasMovedOn = now.state !== participant.state || now.followCheckedAt !== participant.followCheckedAt;
    if (!taken || taken.status === "PROCESSING" || hasMovedOn) return null;
  }
  return null;
}

export async function processPendingCampaignInteraction(
  event: NormalizedEvent,
  mapping: CampaignMapping,
  repository: AutomationRepository,
  options: CampaignRunnerOptions,
): Promise<PendingCampaignInteractionResult> {
  if (!INTERACTION_EVENT_TYPES.has(event.type) || event.interactionPayload === undefined || !event.recipientId) {
    return { handled: false };
  }

  const campaignPayload = looksLikeCampaignInteractionPayload(event.interactionPayload);

  if (!options.interactionSecret) {
    return campaignPayload
      ? { handled: true, result: handledResult(undefined, { failed: 1 }) }
      : { handled: false };
  }

  const payload = readInteractionPayload(event.interactionPayload, options.interactionSecret);
  if (!payload) {
    return campaignPayload
      ? { handled: true, result: handledResult(undefined, { failed: 1 }) }
      : { handled: false };
  }

  let participant = options.tapped?.id === payload.participantId
    ? options.tapped
    : await repository.getParticipant(mapping.workspaceId, event.accountId, payload.participantId);
  // Until the first message is written down, only its button says who has it.
  if (!participant || (participant.igScopedUserId !== event.recipientId && !(payload.action === "opt_in" && isWithoutFirstMessage(participant)))) {
    return { handled: true, result: handledResult(undefined, { failed: 1 }) };
  }

  const automation = await loadParticipantAutomation(participant, repository, options);
  if (!automation || automation.definition.version !== 2) {
    return { handled: true, result: handledResult(participant.id, { failed: 1 }) };
  }
  const definition = automation.definition;

  // Meta takes an answer to a tap for 24 hours. A tap that waited longer than
  // that, on the way here or in the queue, is over; the next one starts anew.
  if (Date.now() >= event.timestamp + MESSAGING_WINDOW_MS) {
    await repository.transitionParticipant(participant.id, OPEN_STATES, {
      state: "EXPIRED",
      finalDeliveryError: "Messaging window expired",
    });
    return { handled: true, result: handledResult(participant.id, { failed: 1 }) };
  }
  if (!options.ownerRetry) participant = await catchUpWithTap(participant, payload, definition, event, repository);
  if (participant.igScopedUserId !== event.recipientId) {
    return { handled: true, result: handledResult(participant.id, { failed: 1 }) };
  }
  // Someone in the middle of a campaign may finish after the owner switches it
  // off. One who comes back days later finds it off.
  if (tappedLate(participant, event.timestamp) && !automationIsLive(automation)) {
    return { handled: true, result: handledResult(participant.id, { skipped: 1 }) };
  }
  if (participant.state === "EXPIRED" || participant.state === "FAILED") {
    // The second half of a double tap, and a tap after the last check, get no
    // answer. The record goes on saying what went wrong before.
    const again = event.timestamp - Date.parse(participant.followCheckedAt ?? "") < RECHECK_COOLDOWN_MS;
    if (again || participant.recheckCount >= MAX_RECHECKS) return { handled: true, result: handledResult(participant.id) };
    const reopened = await reopenForTap(participant, event, repository, payload.action);
    if (!reopened) return { handled: true, result: handledResult(participant.id) };
    participant = reopened;
  }

  // Asking Meta whether the person follows is a read with no side effects, and
  // it is the slowest step before the final DM. For an opt-in tap, start it now
  // so it overlaps the OPTED_IN transition and the claim below instead of
  // running after them. The result is only acted on once the claim is won,
  // exactly as before; a lost claim just discards it.
  let followStatusRead: Promise<FollowStatusRead> | undefined;
  const startFollowStatusRead = (): Promise<FollowStatusRead> => {
    followStatusRead ??= options.client!
      .getUserFollowStatus(
        metaConnection(mapping.connection, options.tokenEncryptionKey!),
        event.recipientId!,
      )
      .then(
        (response) => ({ ok: true as const, response }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    return followStatusRead;
  };
  const followCheckNeeded = definition.followGate.required !== false;
  const canCallMeta = Boolean(options.client && options.tokenEncryptionKey);
  if (
    payload.action === "opt_in"
    && followCheckNeeded
    && canCallMeta
    && (participant.state === "OPENING_SENT" || participant.state === "OPTED_IN")
  ) {
    startFollowStatusRead();
  }

  const verifiedAt = participant.followCheckedAt ? Date.parse(participant.followCheckedAt) : Number.NaN;
  if (
    participant.state === "FOLLOW_VERIFIED"
    && participant.finalDeliveryStatus === "PENDING"
    && Number.isFinite(verifiedAt)
    && verifiedAt === event.timestamp
  ) {
    if (!options.client) {
      return {
        handled: true,
        result: await failInteractionParticipant(
          participant,
          repository,
          "Meta delivery is disabled in demo mode",
        ),
      };
    }
    if (!options.tokenEncryptionKey) {
      return {
        handled: true,
        result: await failInteractionParticipant(
          participant,
          repository,
          "Token encryption key is not configured",
        ),
      };
    }
    const resumed = await deliverFinalMessage(participant, definition, event, {
      client: options.client,
      connection: metaConnection(mapping.connection, options.tokenEncryptionKey),
      profileUrl: instagramProfileUrl(mapping.connection),
      repository,
      interactionSecret: options.interactionSecret,
      finalAttempt: options.finalAttempt === true,
      dispatchLeaseMs: options.dispatchLeaseMs ?? DEFAULT_DISPATCH_LEASE_MS,
      timingObserver: options.timingObserver,
    });
    if (resumed.state === "LINK_SENT") {
      return { handled: true, result: handledResult(resumed.id, { sent: 1 }) };
    }
    if (resumed.state === "FAILED") {
      return { handled: true, result: handledResult(resumed.id, { failed: 1 }) };
    }
    return { handled: true, result: handledResult(resumed.id) };
  }

  if (participant.state === "OPENING_SENT") {
    // Only the first message's own button starts the conversation.
    if (payload.action !== "opt_in") return { handled: true, result: handledResult(participant.id) };
    const optedIn = await repository.transitionParticipant(participant.id, ["OPENING_SENT", "EXPIRED"], {
      state: "OPTED_IN",
      igScopedUserId: event.recipientId,
      messagingWindowExpiresAt: new Date(event.timestamp + MESSAGING_WINDOW_MS).toISOString(),
    });
    if (!optedIn) return { handled: true, result: handledResult(participant.id) };
    participant = optedIn;
  } else if (participant.state === "FOLLOW_REQUIRED" || participant.state === "FOLLOW_VERIFIED") {
    // Asked to follow already, or cleared for a link that never went out: any
    // of their buttons asks again.
    if (participant.recheckCount >= MAX_RECHECKS) {
      return { handled: true, result: handledResult(participant.id) };
    }
    const sinceLastCheck = event.timestamp - verifiedAt;
    if (sinceLastCheck < RECHECK_COOLDOWN_MS && !options.ownerRetry) {
      // The same tap coming in twice, and a double tap on the first button,
      // have their answer already.
      if (sinceLastCheck > 0 && payload.action === "recheck" && options.client && options.tokenEncryptionKey) {
        await sendCooldownNotice(participant, definition, event, {
          client: options.client,
          connection: metaConnection(mapping.connection, options.tokenEncryptionKey),
          profileUrl: instagramProfileUrl(mapping.connection),
          repository,
          interactionSecret: options.interactionSecret,
          finalAttempt: options.finalAttempt === true,
          dispatchLeaseMs: options.dispatchLeaseMs ?? DEFAULT_DISPATCH_LEASE_MS,
          timingObserver: options.timingObserver,
        });
      }
      return { handled: true, result: handledResult(participant.id) };
    }
    if (participant.state === "FOLLOW_VERIFIED") {
      // The link is on its way right now, for the tap before this one. Left as
      // it is, that one can finish, also after its worker stopped.
      const sending = await getActionExecution(participant, repository, "final_delivery");
      if (sending?.status === "PROCESSING" && executionClaimEndsAt(sending) > Date.now()) {
        return { handled: true, result: handledResult(participant.id) };
      }
      // Nobody knows what became of it, and they ask again.
      await reopenStep(participant, "final_delivery", repository, true);
    }
  } else if (participant.state !== "OPTED_IN") {
    return { handled: true, result: handledResult(participant.id) };
  }

  if (!options.client) {
    return {
      handled: true,
      result: await failInteractionParticipant(
        participant,
        repository,
        "Meta delivery is disabled in demo mode",
      ),
    };
  }
  if (!options.tokenEncryptionKey) {
    return {
      handled: true,
      result: await failInteractionParticipant(
        participant,
        repository,
        "Token encryption key is not configured",
      ),
    };
  }

  const ctx: DeliveryContext = {
    client: options.client,
    connection: metaConnection(mapping.connection, options.tokenEncryptionKey),
    profileUrl: instagramProfileUrl(mapping.connection),
    repository,
    interactionSecret: options.interactionSecret,
    finalAttempt: options.finalAttempt === true,
    dispatchLeaseMs: options.dispatchLeaseMs ?? DEFAULT_DISPATCH_LEASE_MS,
    timingObserver: options.timingObserver,
  };

  // Ungated campaigns deliver straight after the tap - no follower
  // verification call to Meta and no FOLLOW_REQUIRED detour.
  if (!followCheckNeeded) {
    const claimed = await claimTap(participant, repository, "direct_delivery", event.id);
    if (!claimed) return { handled: true, result: handledResult(participant.id) };
    let ungated: AutomationParticipantRecord;
    try {
      ungated = await verifyAndDeliver(participant, definition, event, ctx);
    } catch (error) {
      await releaseAction(participant, repository, claimed.action);
      throw error;
    }
    await completeAction(participant, repository, claimed.action, "SENT");
    if (ungated.state === "LINK_SENT") {
      return { handled: true, result: handledResult(ungated.id, { sent: 1 }) };
    }
    if (ungated.state === "FAILED") {
      return { handled: true, result: handledResult(ungated.id, { failed: 1 }) };
    }
    return { handled: true, result: handledResult(ungated.id) };
  }

  const claimed = await claimTap(participant, repository, "follow_check", event.id);
  if (!claimed) return { handled: true, result: handledResult(participant.id) };
  const followCheckAction = claimed.action;

  let follows: boolean;
  try {
    // Opt-in taps already started this read above; rechecks start it here,
    // after the claim, so competing recheck taps don't each spend a Meta call.
    const read = await startFollowStatusRead();
    if (!read.ok) throw read.error;
    const response = read.response;
    if (response.isUserFollowingBusiness !== true && response.isUserFollowingBusiness !== false) {
      throw new Error("Meta did not return follower status");
    }
    follows = response.isUserFollowingBusiness;
  } catch (error) {
    // A throttled follow check counts toward the account's cool-down, and a
    // block pauses the account, as a refused send would.
    await recordAccountSignal(
      repository,
      { channel: "instagram", accountId: participant.instagramAccountId },
      error,
    );
    // Only a question, so it may always be asked again, also when no answer
    // came back: unlike a message, it cannot arrive twice.
    if (error instanceof MetaApiError && error.retryable && !options.finalAttempt) {
      await releaseAction(participant, repository, followCheckAction);
      throw error;
    }
    await completeAction(
      participant,
      repository,
      followCheckAction,
      "FAILED",
      undefined,
      "Follower verification failed",
    );
    return {
      handled: true,
      result: await failInteractionParticipant(
        participant,
        repository,
        "Follower verification failed",
      ),
    };
  }

  let updated: AutomationParticipantRecord;
  try {
    if (follows) {
      updated = await verifyAndDeliver(participant, definition, event, ctx);
    } else if (participant.state === "FOLLOW_VERIFIED") {
      await completeAction(
        participant,
        repository,
        followCheckAction,
        "FAILED",
        undefined,
        "Follower status changed before delivery",
      );
      return {
        handled: true,
        result: await failInteractionParticipant(
          participant,
          repository,
          "Follower status changed before delivery",
        ),
      };
    } else {
      updated = await promptForFollow(participant, definition, event, claimed.number, ctx);
    }
  } catch (error) {
    await releaseAction(participant, repository, followCheckAction);
    throw error;
  }

  await completeAction(participant, repository, followCheckAction, "SENT");
  if (updated.state === "LINK_SENT" || updated.state === "FOLLOW_REQUIRED") {
    return { handled: true, result: handledResult(updated.id, { sent: 1 }) };
  }
  if (updated.state === "FAILED") {
    return { handled: true, result: handledResult(updated.id, { failed: 1 }) };
  }
  return { handled: true, result: handledResult(updated.id) };
}
