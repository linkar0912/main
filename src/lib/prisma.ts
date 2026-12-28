import { pauseColumnsFor, toPauseReason } from "./automation/pause-reason";
import { AutomationChangedMeanwhileError } from "./automation/changed-meanwhile";
import { AutomationStatusChangedError, meantForAnotherStatus } from "./automation/status-changed";
import { Prisma, PrismaClient, type WebhookEvent } from "@prisma/client";
import { createId } from "./id";
import { allColumns } from "./sql-columns";
import { databaseAdapter } from "./database-adapter";
import { WEB_QUERY_LIMIT_SECONDS, WORKER_QUERY_LIMIT_SECONDS, withQueryLimit } from "./database-time-limit";
import { workerDatabaseUrl } from "./worker-database-url";
import { tallyVariantPerformance } from "./insights/variant-performance";
import type {
  AutomationRecord,
  AutomationParticipantRecord,
  AutomationStatus,
  AutomationVersionRecord,
  TrackedLinkRecord,
  TrackedLinkClickRecord,
  TrackedLinkStats,
  AutomationRepository,
  CreateAutomationInput,
  CreateParticipantInput,
  ExecutionDispatchStatus,
  ExecutionRecord,
  FacebookPageConnectionRecord,
  InstagramConnectionRecord,
  RecordExecutionInput,
  RecordExecutionResult,
  UpdateAutomationInput,
  ParticipantPatch,
  ParticipantState,
  MemberRole,
  MemberRecord,
  InvitationRecord,
  AutomationContactRecord,
  CapturedContactSummary,
  ContactReconcileCandidate,
  LeadStatus,
  ContactTimelineEntry,
  VariantPerformance,
  WebhookEventRecord,
  RecordWebhookEventInput,
  AutomationSequenceRecord,
  SequenceStep,
  SequenceEnrollmentRecord,
  EnrollmentState,
  SequenceEnrollmentCount,
  DueSequenceSend,
  BroadcastRecord,
  MediaPerformance,
  MessagingWindow,
  EnsureOutboundDeliveryInput,
  OutboundDeliveryRecord,
  WorkspaceStatus,
  WorkspaceOnboardingRecord,
  WorkspaceOnboardingPatch,
  MemberOnboardingRecord,
  MemberOnboardingPatch,
  InboxContactRow,
} from "./repository";
import { broadcastSegmentCutoff, InstagramAccountOwnershipError, FacebookPageOwnershipError, resolveSnapshotProvider } from "./repository";
import { createPrismaBroadcastStartStore } from "./broadcast-store";
import { createPrismaReplyExportStore } from "./reply-export";
import { CAPTURED_STATES, EXECUTION_CLAIM_LEASE_MS } from "./repository";
import { ANSWERS_THE_CHAT } from "./automation/chat-answer";
import { LEAD_FORM_CLOSINGS } from "./automation/lead-form-keys";
import { cutText } from "./automation/cut-text";
import { containsPattern, inboxSearchTerms, type ContactSearch } from "./repository";
import { addTagsSql, bumpScoreSql, contactBaseSql, contactChangesSql, contactKeySql } from "./contact-changes-sql";
import { contactFilterSql } from "./contact-filter-sql";
import { answeredQuestion, rememberAnswer, type CaptureQuestion, type ContactAnswer } from "./contact-answers";
import { answerShapesSql, captureQuestionsSql, readAnswerShapes, type AnswerShapeRow } from "./contact-answers-sql";
import type { EmailCaptureField } from "./automation/types";
import { MESSAGING_WINDOW_MS, toMessagingWindow } from "./messaging-window";
import { FOLLOWED_STATES, OPTED_IN_OR_LATER_STATES, type ParticipantFunnelSummary } from "./automation/activity-summary";
import { ACCOUNT_LIMITED_PREFIX, BLOCKED_SEND_REASONS, REPLY_KINDS, RETRY_GAP_MS, type ReplyOutcome } from "./reply-counts";
import { normalizeHelpQuery } from "./help-search";
import { decodeInboxCursor, encodeInboxCursor } from "./inbox-cursor";
import { acceptInvitation, createInvitation, newWorkspace, prismaMembershipStore, removeMember } from "./auth/membership-prisma";
import { assertRoom } from "./entitlements/error";
import { assertAutomationMayRun, createWithinLimit, lockPlanCounts } from "./entitlements/plan-room";
import { createMetaAccountStore } from "./meta/account-store";
import { createConversationStore } from "./meta/conversation-store";

type WorkspaceOnboardingRow = {
  workspaceId: string;
  answers: Prisma.JsonValue;
  step: number;
  completedAt: Date | null;
  skippedAt: Date | null;
  existingWorkspace: boolean;
  inviteDismissedAt: Date | null;
  planDismissedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function mapWorkspaceOnboarding(row: WorkspaceOnboardingRow): WorkspaceOnboardingRecord {
  const answers = row.answers && typeof row.answers === "object" && !Array.isArray(row.answers)
    ? row.answers as Record<string, unknown>
    : {};
  return {
    workspaceId: row.workspaceId,
    answers,
    step: row.step,
    existingWorkspace: row.existingWorkspace,
    ...(row.completedAt ? { completedAt: row.completedAt.toISOString() } : {}),
    ...(row.skippedAt ? { skippedAt: row.skippedAt.toISOString() } : {}),
    ...(row.inviteDismissedAt ? { inviteDismissedAt: row.inviteDismissedAt.toISOString() } : {}),
    ...(row.planDismissedAt ? { planDismissedAt: row.planDismissedAt.toISOString() } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** undefined leaves a column alone, null clears it, a string sets it. */
function optionalDate(value: string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  return value === null ? null : new Date(value);
}

function workspaceOnboardingData(patch: WorkspaceOnboardingPatch) {
  return {
    ...(patch.answers !== undefined ? { answers: patch.answers as Prisma.InputJsonValue } : {}),
    ...(patch.step !== undefined ? { step: patch.step } : {}),
    ...(patch.completedAt !== undefined ? { completedAt: optionalDate(patch.completedAt) } : {}),
    ...(patch.skippedAt !== undefined ? { skippedAt: optionalDate(patch.skippedAt) } : {}),
    ...(patch.inviteDismissedAt !== undefined ? { inviteDismissedAt: optionalDate(patch.inviteDismissedAt) } : {}),
    ...(patch.planDismissedAt !== undefined ? { planDismissedAt: optionalDate(patch.planDismissedAt) } : {}),
  };
}

type MemberOnboardingRow = {
  workspaceId: string;
  email: string;
  displayName: string | null;
  focus: string | null;
  step: number;
  completedAt: Date | null;
  skippedAt: Date | null;
  existingMember: boolean;
  createdAt: Date;
  updatedAt: Date;
};

function mapMemberOnboarding(row: MemberOnboardingRow): MemberOnboardingRecord {
  return {
    workspaceId: row.workspaceId,
    email: row.email,
    step: row.step,
    existingMember: row.existingMember,
    ...(row.displayName ? { displayName: row.displayName } : {}),
    ...(row.focus ? { focus: row.focus } : {}),
    ...(row.completedAt ? { completedAt: row.completedAt.toISOString() } : {}),
    ...(row.skippedAt ? { skippedAt: row.skippedAt.toISOString() } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function memberOnboardingData(patch: MemberOnboardingPatch) {
  return {
    ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
    ...(patch.focus !== undefined ? { focus: patch.focus } : {}),
    ...(patch.step !== undefined ? { step: patch.step } : {}),
    ...(patch.completedAt !== undefined ? { completedAt: optionalDate(patch.completedAt) } : {}),
    ...(patch.skippedAt !== undefined ? { skippedAt: optionalDate(patch.skippedAt) } : {}),
  };
}

function mapInvitation(record: {
  id: string;
  workspaceId: string;
  email: string;
  role: string;
  tokenHash: string;
  invitedByUserId: string;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}): InvitationRecord {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    email: record.email,
    role: record.role as InvitationRecord["role"],
    tokenHash: record.tokenHash,
    invitedByUserId: record.invitedByUserId,
    expiresAt: record.expiresAt.toISOString(),
    acceptedAt: record.acceptedAt?.toISOString(),
    revokedAt: record.revokedAt?.toISOString(),
    createdAt: record.createdAt.toISOString(),
  };
}

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };
// The worker uses the session pooler (see worker-database-url.ts). The role
// is read as a literal `process.env.LINKAR_PROCESS_ROLE` so the worker
// bundle's build-time define applies.
const workerUrl = workerDatabaseUrl({
  role: process.env.LINKAR_PROCESS_ROLE,
  mode: process.env.WORKER_DATABASE_MODE,
  directUrl: process.env.DIRECT_URL,
  workerUrl: process.env.WORKER_DATABASE_URL,
  connections: process.env.WORKER_DATABASE_CONNECTIONS,
});
// Everything else uses DATABASE_URL, with a time limit on each statement.
const databaseUrl = workerUrl
  ?? withQueryLimit(process.env.DATABASE_URL, process.env.LINKAR_PROCESS_ROLE === "worker" ? WORKER_QUERY_LIMIT_SECONDS : WEB_QUERY_LIMIT_SECONDS);
// Prisma's own transaction defaults (2 s to get a connection, 5 s to finish)
// are shorter than a busy pool or a few cross-region round trips, and a
// transaction that runs out rolls back with P2028. Every $transaction gets
// these unless it passes its own, a list of statements too.
export const TRANSACTION_DEFAULTS = { maxWait: 5_000, timeout: 15_000 } as const;
export const prisma = globalForPrisma.prisma ?? new PrismaClient({
  adapter: databaseAdapter(databaseUrl),
  transactionOptions: TRANSACTION_DEFAULTS,
});
if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

function mapAutomation(record: {
  id: string;
  workspaceId: string;
  provider: "INSTAGRAM" | "FACEBOOK";
  instagramAccountId: string | null;
  facebookPageId: string | null;
  name: string;
  status: "DRAFT" | "ACTIVE" | "PAUSED";
  version: number;
  definition: unknown;
  activatedAt: Date | null;
  boundMediaId: string | null;
  priority: number;
  pausedAt: Date | null;
  pausedReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}): AutomationRecord {
  return {
    ...record,
    pausedAt: record.pausedAt?.toISOString(),
    pausedReason: toPauseReason(record.pausedReason),
    definition: record.definition as AutomationRecord["definition"],
    activatedAt: record.activatedAt?.toISOString(),
    boundMediaId: record.boundMediaId ?? undefined,
    instagramAccountId: record.instagramAccountId ?? undefined,
    facebookPageId: record.facebookPageId ?? undefined,
    priority: record.priority,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function mapExecution(record: {
  id: string;
  workspaceId: string;
  automationId: string;
  externalEventId: string;
  dedupeKey: string;
  status: ExecutionRecord["status"];
  dispatchStatus: string;
  dispatchOwner: string | null;
  dispatchStartedAt: Date | null;
  dispatchLeaseExpiresAt: Date | null;
  reason: string | null;
  providerMessageId: string | null;
  providerRecipientId: string | null;
  createdAt: Date;
}): ExecutionRecord {
  return {
    ...record,
    dispatchStatus: record.dispatchStatus as ExecutionDispatchStatus,
    dispatchOwner: record.dispatchOwner ?? undefined,
    dispatchStartedAt: record.dispatchStartedAt?.toISOString(),
    dispatchLeaseExpiresAt: record.dispatchLeaseExpiresAt?.toISOString(),
    reason: record.reason ?? undefined,
    providerMessageId: record.providerMessageId ?? undefined,
    providerRecipientId: record.providerRecipientId ?? undefined,
    createdAt: record.createdAt.toISOString(),
  };
}

function mapOutboundDelivery(record: {
  id: string;
  deliveryKey: string;
  workspaceId: string;
  kind: string;
  recipientId: string | null;
  instagramAccountId: string | null;
  automationId: string | null;
  participantId: string | null;
  sequenceEnrollmentId: string | null;
  broadcastId: string | null;
  payload: unknown;
  state: string;
  retryable: boolean;
  resultCode: string | null;
  claimOwner: string | null;
  claimExpiresAt: Date | null;
  attemptCount: number;
  providerMessageId: string | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
  sentAt: Date | null;
}): OutboundDeliveryRecord {
  return {
    id: record.id,
    deliveryKey: record.deliveryKey,
    workspaceId: record.workspaceId,
    kind: record.kind as OutboundDeliveryRecord["kind"],
    recipientId: record.recipientId ?? undefined,
    instagramAccountId: record.instagramAccountId ?? undefined,
    automationId: record.automationId ?? undefined,
    participantId: record.participantId ?? undefined,
    sequenceEnrollmentId: record.sequenceEnrollmentId ?? undefined,
    broadcastId: record.broadcastId ?? undefined,
    payload: record.payload as Record<string, unknown>,
    state: record.state as OutboundDeliveryRecord["state"],
    retryable: record.retryable,
    resultCode: record.resultCode as OutboundDeliveryRecord["resultCode"],
    claimOwner: record.claimOwner ?? undefined,
    claimExpiresAt: record.claimExpiresAt?.toISOString(),
    attemptCount: record.attemptCount,
    providerMessageId: record.providerMessageId ?? undefined,
    lastError: record.lastError ?? undefined,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    sentAt: record.sentAt?.toISOString(),
  };
}

function validatePositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
}

function validateUtcDate(utcDate: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) {
    throw new Error("utcDate must use YYYY-MM-DD");
  }
  const parsed = new Date(`${utcDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== utcDate) {
    throw new Error("utcDate must use YYYY-MM-DD");
  }
}

function validateQuotaRequest(utcDate: string, amount: number, limit: number): void {
  validateUtcDate(utcDate);
  validatePositiveInteger(amount, "amount");
  validatePositiveInteger(limit, "limit");
  if (limit < amount) throw new Error("limit must be greater than or equal to amount");
}

function mapParticipant(record: {
  id: string;
  workspaceId: string;
  automationId: string;
  instagramAccountId: string;
  igScopedUserId: string | null;
  username: string | null;
  oncePerPersonKey: string | null;
  sourceCommentId: string;
  sourceMediaId: string;
  sourceMediaSnapshot: unknown;
  matchedKeyword: string | null;
  state: ParticipantState;
  publicReplyStatus: string;
  publicReplyProviderId: string | null;
  publicReplySentAt: Date | null;
  publicReplyError: string | null;
  openingStatus: string;
  openingProviderId: string | null;
  openingSentAt: Date | null;
  openingError: string | null;
  followStatus: boolean | null;
  followCheckedAt: Date | null;
  followCheckError: string | null;
  finalDeliveryStatus: string;
  finalProviderId: string | null;
  finalDeliveredAt: Date | null;
  finalDeliveryError: string | null;
  deliveryClickedAt: Date | null;
  messagingWindowExpiresAt: Date | null;
  recheckCount: number;
  variantLabel: string | null;
  deliveryVariantLabel: string | null;
  pausedAt: Date | null;
  pausedReason: string | null;
  pausedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}): AutomationParticipantRecord {
  return {
    ...record,
    igScopedUserId: record.igScopedUserId ?? undefined,
    username: record.username ?? undefined,
    oncePerPersonKey: record.oncePerPersonKey ?? undefined,
    sourceMediaSnapshot: record.sourceMediaSnapshot as AutomationParticipantRecord["sourceMediaSnapshot"],
    matchedKeyword: record.matchedKeyword ?? undefined,
    publicReplyProviderId: record.publicReplyProviderId ?? undefined,
    publicReplySentAt: record.publicReplySentAt?.toISOString(),
    publicReplyError: record.publicReplyError ?? undefined,
    openingProviderId: record.openingProviderId ?? undefined,
    openingSentAt: record.openingSentAt?.toISOString(),
    openingError: record.openingError ?? undefined,
    followStatus: record.followStatus ?? undefined,
    followCheckedAt: record.followCheckedAt?.toISOString(),
    followCheckError: record.followCheckError ?? undefined,
    finalProviderId: record.finalProviderId ?? undefined,
    finalDeliveredAt: record.finalDeliveredAt?.toISOString(),
    finalDeliveryError: record.finalDeliveryError ?? undefined,
    deliveryClickedAt: record.deliveryClickedAt?.toISOString(),
    messagingWindowExpiresAt: record.messagingWindowExpiresAt?.toISOString(),
    variantLabel: record.variantLabel ?? undefined,
    deliveryVariantLabel: record.deliveryVariantLabel ?? undefined,
    pausedAt: record.pausedAt?.toISOString(),
    pausedReason: record.pausedReason ?? undefined,
    pausedByUserId: record.pausedByUserId ?? undefined,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function mapContact(record: {
  id: string;
  workspaceId: string;
  instagramAccountId: string;
  igScopedUserId: string;
  instagramUsername?: string | null;
  email: string | null;
  state: AutomationContactRecord["state"];
  awaitingAutomationId: string | null;
  awaitingSince: Date | null;
  attempts: number;
  tags: string[];
  score: number;
  leadStatus: AutomationContactRecord["leadStatus"];
  assigneeUserId: string | null;
  notes: string | null;
  sourceAutomationId: string | null;
  suppressedAt: Date | null;
  automationsPausedUntil?: Date | null;
  automationsPausedReason?: string | null;
  automationsPausedAt?: Date | null;
  automationsPausedBy?: string | null;
  inboxStatus: string;
  inboxFavorite: boolean;
  inboxReminderAt: Date | null;
  inboxLastReadAt: Date | null;
  emailRequestedBy?: string | null;
  emailRequestedAt?: Date | null;
  emailCapturedBy?: string | null;
  emailCapturedAt?: Date | null;
  lastSeenAt: Date;
  createdAt: Date;
  updatedAt: Date;
}): AutomationContactRecord {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    instagramAccountId: record.instagramAccountId,
    igScopedUserId: record.igScopedUserId,
    instagramUsername: record.instagramUsername ?? undefined,
    email: record.email ?? undefined,
    state: record.state,
    awaitingAutomationId: record.awaitingAutomationId ?? undefined,
    awaitingSince: record.awaitingSince?.toISOString(),
    attempts: record.attempts,
    tags: record.tags,
    score: record.score,
    leadStatus: record.leadStatus,
    assigneeUserId: record.assigneeUserId ?? undefined,
    notes: record.notes ?? undefined,
    sourceAutomationId: record.sourceAutomationId ?? undefined,
    inboxStatus: record.inboxStatus === "CLOSED" ? "CLOSED" : "OPEN",
    inboxFavorite: record.inboxFavorite,
    inboxReminderAt: record.inboxReminderAt?.toISOString(),
    inboxLastReadAt: record.inboxLastReadAt?.toISOString(),
    ...(record.emailRequestedBy ? { emailRequestedBy: record.emailRequestedBy } : {}),
    ...(record.emailRequestedAt ? { emailRequestedAt: record.emailRequestedAt.toISOString() } : {}),
    ...(record.emailCapturedBy ? { emailCapturedBy: record.emailCapturedBy } : {}),
    ...(record.emailCapturedAt ? { emailCapturedAt: record.emailCapturedAt.toISOString() } : {}),
    fields: (record as unknown as { fields?: Record<string, string> | null }).fields ?? undefined,
    fieldAnswers: (record as unknown as { fieldAnswers?: ContactAnswer[] | null }).fieldAnswers ?? undefined,
    awaitingFields: (record as unknown as { awaitingFields?: { id: string; question: string }[] | null }).awaitingFields ?? undefined,
    suppressedAt: record.suppressedAt?.toISOString(),
    automationsPausedUntil: record.automationsPausedUntil?.toISOString(),
    automationsPausedReason: record.automationsPausedReason ?? undefined,
    automationsPausedAt: record.automationsPausedAt?.toISOString(),
    automationsPausedBy: record.automationsPausedBy ?? undefined,
    lastSeenAt: record.lastSeenAt.toISOString(),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function mapAutomationVersion(record: {
  id: string;
  automationId: string;
  workspaceId: string;
  version: number;
  name: string;
  definition: Prisma.JsonValue;
  status: AutomationStatus;
  priority: number;
  activatedAt: Date | null;
  boundMediaId: string | null;
  instagramAccountId: string | null;
  facebookPageId: string | null;
  provider?: AutomationVersionRecord["provider"] | null;
  snapshotBy: string | null;
  snapshotAt: Date;
}): AutomationVersionRecord {
  return {
    id: record.id,
    automationId: record.automationId,
    workspaceId: record.workspaceId,
    version: record.version,
    name: record.name,
    definition: record.definition as unknown as AutomationVersionRecord["definition"],
    status: record.status,
    priority: record.priority,
    ...(record.activatedAt ? { activatedAt: record.activatedAt.toISOString() } : {}),
    ...(record.boundMediaId ? { boundMediaId: record.boundMediaId } : {}),
    ...(record.instagramAccountId ? { instagramAccountId: record.instagramAccountId } : {}),
    ...(record.facebookPageId ? { facebookPageId: record.facebookPageId } : {}),
    ...(record.provider ? { provider: record.provider } : {}),
    ...(record.snapshotBy ? { snapshotBy: record.snapshotBy } : {}),
    snapshotAt: record.snapshotAt.toISOString(),
  };
}

function mapFacebookPage(record: {
  id: string;
  workspaceId: string;
  pageId: string;
  pageName: string;
  facebookUserId: string | null;
  accessTokenEncrypted: string;
  tokenExpiresAt: Date | null;
  status: "CONNECTED" | "DISCONNECTED" | "EXPIRED";
  connectedAt: Date;
  planLimitedAt: Date | null;
}): FacebookPageConnectionRecord {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    pageId: record.pageId,
    pageName: record.pageName,
    ...(record.facebookUserId ? { facebookUserId: record.facebookUserId } : {}),
    accessTokenEncrypted: record.accessTokenEncrypted,
    tokenExpiresAt: record.tokenExpiresAt?.toISOString(),
    status: record.status,
    connectedAt: record.connectedAt.toISOString(),
    ...(record.planLimitedAt ? { planLimitedAt: record.planLimitedAt.toISOString() } : {}),
  };
}

function mapSequenceRow(record: {
  id: string;
  workspaceId: string;
  name: string;
  status: string;
  steps: unknown;
  sourceAutomationId: string | null;
  pausedAt: Date | null;
  pausedReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}): AutomationSequenceRecord {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    name: record.name,
    status: record.status as AutomationSequenceRecord["status"],
    steps: record.steps as SequenceStep[],
    ...(record.sourceAutomationId ? { sourceAutomationId: record.sourceAutomationId } : {}),
    ...(record.pausedAt ? { pausedAt: record.pausedAt.toISOString() } : {}),
    ...(toPauseReason(record.pausedReason) ? { pausedReason: toPauseReason(record.pausedReason) } : {}),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function mapBroadcastRow(record: {
  id: string;
  workspaceId: string;
  name: string;
  text: string;
  segment: string;
  status: string;
  total: number;
  sent: number;
  failed: number;
  skipped: number;
  createdAt: Date;
  completedAt: Date | null;
  cancelledAt?: Date | null;
  startsAt?: Date | null;
  queuedAt?: Date | null;
  usageReleasedAt?: Date | null;
  closedReason?: string | null;
}): BroadcastRecord {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    name: record.name,
    text: record.text,
    segment: record.segment as BroadcastRecord["segment"],
    status: record.status as BroadcastRecord["status"],
    total: record.total,
    sent: record.sent,
    failed: record.failed,
    skipped: record.skipped,
    createdAt: record.createdAt.toISOString(),
    completedAt: record.completedAt?.toISOString(),
    ...(record.cancelledAt ? { cancelledAt: record.cancelledAt.toISOString() } : {}),
    ...(record.startsAt ? { startsAt: record.startsAt.toISOString() } : {}),
    ...(record.queuedAt ? { queuedAt: record.queuedAt.toISOString() } : {}),
    ...(record.usageReleasedAt ? { usageReleasedAt: record.usageReleasedAt.toISOString() } : {}),
    ...(record.closedReason ? { closedReason: record.closedReason as BroadcastRecord["closedReason"] } : {}),
  };
}

// Diagnostic/error fields that campaign-runner.ts intentionally clears by passing `undefined`
// in a transitionParticipant patch (e.g. once a retried action succeeds). Prisma's `update`
// treats `undefined` as "leave this column untouched" (not "set to null"), unlike the memory
// repository's plain object spread, which does clear it. Map `undefined` to `null` for exactly
// these fields - and only when the caller explicitly included the key (clearing intent) rather
// than omitted it (leave-untouched intent) - so both repositories share the same clear semantics.
const CLEARABLE_PARTICIPANT_ERROR_FIELDS = [
  "publicReplyError",
  "openingError",
  "followCheckError",
  "finalDeliveryError",
] as const;

function mapWebhookEvent(record: WebhookEvent): WebhookEventRecord {
  return {
    id: record.id,
    providerEventId: record.providerEventId,
    eventType: record.eventType,
    receivedAt: record.receivedAt.toISOString(),
    ...(record.processedAt ? { processedAt: record.processedAt.toISOString() } : {}),
    payload: record.payload as Record<string, unknown>,
  };
}

function mapParticipantPatch(patch: ParticipantPatch | CreateParticipantInput) {
  const clearedErrors: Partial<Record<typeof CLEARABLE_PARTICIPANT_ERROR_FIELDS[number], null>> = {};
  for (const field of CLEARABLE_PARTICIPANT_ERROR_FIELDS) {
    if (field in patch && patch[field] === undefined) clearedErrors[field] = null;
  }
  return {
    ...patch,
    publicReplySentAt: patch.publicReplySentAt ? new Date(patch.publicReplySentAt) : undefined,
    openingSentAt: patch.openingSentAt ? new Date(patch.openingSentAt) : undefined,
    followCheckedAt: patch.followCheckedAt ? new Date(patch.followCheckedAt) : undefined,
    finalDeliveredAt: patch.finalDeliveredAt ? new Date(patch.finalDeliveredAt) : undefined,
    deliveryClickedAt: patch.deliveryClickedAt ? new Date(patch.deliveryClickedAt) : undefined,
    messagingWindowExpiresAt: patch.messagingWindowExpiresAt ? new Date(patch.messagingWindowExpiresAt) : undefined,
    ...clearedErrors,
  };
}

function mapConnection(record: {
  id: string;
  workspaceId: string;
  igUserId: string;
  appScopedUserId: string | null;
  username: string;
  accessTokenEncrypted: string;
  tokenExpiresAt: Date | null;
  status: "CONNECTED" | "DISCONNECTED" | "EXPIRED";
  connectedAt: Date;
  planLimitedAt: Date | null;
}): InstagramConnectionRecord {
  return {
    ...record,
    appScopedUserId: record.appScopedUserId ?? undefined,
    tokenExpiresAt: record.tokenExpiresAt?.toISOString(),
    connectedAt: record.connectedAt.toISOString(),
    planLimitedAt: record.planLimitedAt?.toISOString(),
  };
}

/** Leaves out messages skipped on purpose, the same rule as skipReason() in reply-counts.ts. */
const NOT_SKIPPED = {
  OR: [
    { resultCode: null },
    { resultCode: { notIn: ["SUPPRESSED", "WINDOW_CLOSED"] } },
    {
      resultCode: "SUPPRESSED",
      OR: [{ lastError: null }, { lastError: { in: BLOCKED_SEND_REASONS } }, { lastError: { startsWith: ACCOUNT_LIMITED_PREFIX } }],
    },
  ],
} satisfies Prisma.OutboundDeliveryWhereInput;

/** One row per comment a campaign matched, with the steps that person reached (reachedSteps() in activity-summary.ts). */
function reachedStepsSql(workspaceId: string, automationId?: string, sinceIso?: string, untilIso?: string): Prisma.Sql {
  const clicked = Prisma.sql`"deliveryClickedAt" IS NOT NULL`;
  const linkSent = Prisma.sql`(${clicked} OR "finalDeliveryStatus" = 'SENT')`;
  const followed = Prisma.sql`(${linkSent} OR "followStatus" IS TRUE OR "state"::text IN (${Prisma.join([...FOLLOWED_STATES])}))`;
  const optedIn = Prisma.sql`(${followed} OR "messagingWindowExpiresAt" IS NOT NULL OR "state"::text IN (${Prisma.join([...OPTED_IN_OR_LATER_STATES])}))`;
  return Prisma.sql`
    SELECT "sourceMediaId",
      COALESCE("igScopedUserId", "id") AS "person",
      (${optedIn} OR "openingStatus" = 'SENT') AS "openingSent",
      ${optedIn} AS "optedIn",
      ${followed} AS "followed",
      ${linkSent} AS "linkSent",
      ${clicked} AS "clicked"
    FROM "AutomationParticipant"
    WHERE "workspaceId" = ${workspaceId}
      ${automationId ? Prisma.sql`AND "automationId" = ${automationId}` : Prisma.empty}
      ${sinceIso ? Prisma.sql`AND "createdAt" >= (${sinceIso}::timestamptz AT TIME ZONE 'UTC')` : Prisma.empty}
      ${untilIso ? Prisma.sql`AND "createdAt" < (${untilIso}::timestamptz AT TIME ZONE 'UTC')` : Prisma.empty}
  `;
}

/** Of several saves in the same moment one lands per round, so this many others can wait their turn. */
const SERIALIZATION_RETRIES = 8;
/** Several switched on at the same moment take turns, and each turn sends the others round again. */
const SWITCH_ON_RETRIES = 20;

/** Postgres reports the same clash in two ways: as a write conflict, or as two saves taking the same number in the history. */
function lostToAnotherSave(error: unknown): boolean {
  const { code, meta } = (error ?? {}) as { code?: unknown; meta?: { modelName?: unknown } };
  return code === "P2034" || (code === "P2002" && meta?.modelName === "AutomationVersion");
}

/**
 * Runs a Serializable transaction, retrying when Postgres aborts it because
 * of another one (lostToAnotherSave). Two editors saving the same automation
 * at once is exactly the case Serializable exists to catch; the loser should
 * simply re-run against the winner's state rather than surface a 500.
 */
async function withSerializationRetry<T>(operation: () => Promise<T>, retries = SERIALIZATION_RETRIES): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (lostToAnotherSave(error) && attempt < retries) continue;
      throw error;
    }
  }
}

/**
 * WHERE fragment for a directory search (ContactSearch in repository.ts):
 * the handle, the email or any tag contains the text, case-insensitively.
 * The text is a bound parameter with %, _ and \ escaped (backslash is
 * ILIKE's default escape character), so it never acts as a wildcard.
 * Matches memory-repository's contactMatchesSearch.
 */
function contactSearchSql(search: ContactSearch): Prisma.Sql {
  const pattern = containsPattern(search.text);
  const matches = [
    Prisma.sql`COALESCE(c."instagramUsername", '') ILIKE ${pattern}`,
    Prisma.sql`COALESCE(c."email", '') ILIKE ${pattern}`,
    Prisma.sql`EXISTS (SELECT 1 FROM unnest(c."tags") AS tag WHERE tag ILIKE ${pattern})`,
  ];
  if (search.assigneeUserIds?.length) {
    matches.push(Prisma.sql`c."assigneeUserId" IN (${Prisma.join(search.assigneeUserIds)})`);
  }
  return Prisma.sql`(${Prisma.join(matches, " OR ")})`;
}

export function createPrismaRepository(client = prisma): AutomationRepository {
  // Named function (not `this.addMember`) so acceptInvitation still works when
  // the repository method is passed as a bare reference without its receiver.
  async function addMember(workspaceId: string, email: string, role: MemberRole, userId?: string): Promise<{ created: boolean }> {
    try {
      await client.workspaceMember.create({
        data: { id: createId("member"), workspaceId, email: email.toLowerCase(), role, userId },
      });
      return { created: true };
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") return { created: false };
      throw error;
    }
  }

  /** Rows per statement for the hourly retention sweeps. */
  const SWEEP_BATCH_SIZE = 1_000;

  /** Rows per insert and per read in ensureOutboundDeliveries. */
  const DELIVERY_BATCH_SIZE = 500;

  /** Reads one contact under SELECT ... FOR UPDATE inside the caller's transaction. */
  async function lockContact(
    transaction: Prisma.TransactionClient,
    workspaceId: string,
    instagramAccountId: string,
    igScopedUserId: string,
  ) {
    const [locked] = await transaction.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "AutomationContact"
      WHERE "workspaceId" = ${workspaceId}
        AND "instagramAccountId" = ${instagramAccountId}
        AND "igScopedUserId" = ${igScopedUserId}
      FOR UPDATE
    `);
    if (!locked) throw new Error("Contact not found");
    return transaction.automationContact.findUniqueOrThrow({ where: { id: locked.id } });
  }

  async function claimExecutionDispatch(
    input: Parameters<AutomationRepository["claimExecutionDispatch"]>[0],
    options: Parameters<AutomationRepository["claimExecutionDispatch"]>[1] = {},
  ): Promise<boolean> {
    // Two callers share a dedupeKey: `recordExecution` first writes a
    // PROCESSING/CLAIMED row, then `claimExecutionDispatch` advances it
    // to DISPATCHING.
    //
    // dispatchOwner must be unique across all rows (the worker that
    // generates it treats it as a one-shot lease token). The unique index
    // on "dispatchOwner" enforces that in the database itself, so a reused
    // token surfaces as a P2002 on that column and the claim is refused -
    // two rows can never share an owner, even under a race.
    const dispatchStartedAt = new Date(input.dispatchStartedAt);
    const dispatchLeaseExpiresAt = new Date(input.dispatchLeaseExpiresAt);
    const ownerCollision = (error: unknown) =>
      error instanceof Prisma.PrismaClientKnownRequestError
      && error.code === "P2002"
      // The error names the index that refused the row, deep inside.
      && JSON.stringify(error.meta ?? "").includes("AutomationExecution_dispatchOwner_key");

    // Most claims are for an action nothing has recorded yet, so try the
    // insert first: one statement on the realtime path instead of a read,
    // an update that matches nothing, and then the insert.
    try {
      await client.automationExecution.create({
        data: {
          id: createId("execution"),
          status: "PROCESSING",
          dispatchStatus: "DISPATCHING",
          ...input,
          dispatchStartedAt,
          dispatchLeaseExpiresAt,
        },
      });
      return true;
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
      if (ownerCollision(error) || options.onlyIfNew) return false;
    }

    // The key already exists. A token that was ever used is refused, even on
    // this same row, exactly as before the insert-first fast path.
    const ownerTaken = await client.automationExecution.findFirst({
      where: { dispatchOwner: input.dispatchOwner },
      select: { id: true },
    });
    if (ownerTaken) return false;

    // The WHERE clause below encodes the entire claimability rule - a
    // separate read-then-upsert (the previous approach) leaves a window
    // between the read and the write where two concurrent callers can
    // both observe an unclaimed row and then both unconditionally
    // overwrite it via upsert's `update` branch, each getting back a
    // RETURNING row that looks like a successful claim. A single
    // `updateMany` with the claimability check inlined in `where` is
    // atomic per row (Postgres serializes concurrent UPDATEs on the same
    // row and re-evaluates WHERE against the committed state), so only
    // one caller's statement can ever match and flip the row - mirrors
    // the same compare-and-set pattern already used by
    // completeOwnedExecution/failAbandonedExecution below.
    try {
      const claimed = await client.automationExecution.updateMany({
        where: {
          workspaceId: input.workspaceId,
          dedupeKey: input.dedupeKey,
          status: "PROCESSING",
          OR: [
            { dispatchStatus: { not: "DISPATCHING" } },
            { dispatchOwner: null },
            { dispatchOwner: input.dispatchOwner },
          ],
        },
        data: {
          dispatchStatus: "DISPATCHING",
          dispatchOwner: input.dispatchOwner,
          dispatchStartedAt,
          dispatchLeaseExpiresAt,
        },
      });
      return claimed.count === 1;
    } catch (error) {
      // A concurrent caller took this owner token between the check and the
      // update; the unique index refused ours.
      if (ownerCollision(error)) return false;
      throw error;
    }
  }

  return {
    ...prismaMembershipStore(client),

    async ensureWorkspace(workspaceId, ownerEmail, ownerUserId) {
      const email = ownerEmail.toLowerCase();
      await client.workspace.upsert({
        where: { id: workspaceId },
        create: newWorkspace(workspaceId, email, ownerUserId),
        update: {},
      });
      if (ownerUserId) {
        await client.workspaceMember.updateMany({
          where: { workspaceId, email, userId: null },
          data: { userId: ownerUserId },
        });
      }
    },

    async listMembers(workspaceId): Promise<MemberRecord[]> {
      const records = await client.workspaceMember.findMany({
        where: { workspaceId },
        orderBy: [{ role: "asc" }, { email: "asc" }],
      });
      return records.map((record) => ({
        id: record.id,
        workspaceId: record.workspaceId,
        email: record.email,
        role: record.role as MemberRole,
        userId: record.userId ?? undefined,
      }));
    },

    async listWorkspaceMembershipsByUserId(userId) {
      const records = await client.workspaceMember.findMany({
        where: { userId },
        orderBy: [{ workspaceId: "asc" }, { id: "asc" }],
      });
      return records.map((record) => ({
        id: record.id,
        workspaceId: record.workspaceId,
        email: record.email,
        role: record.role as MemberRole,
        userId: record.userId ?? undefined,
      }));
    },

    async getSessionAccessSnapshot(userId, preferredWorkspaceId) {
      // One membership lookup (joining the workspace status) and the platform
      // control lookup run in parallel: a single round trip's latency instead
      // of the serial listWorkspaceMembershipsByUserId + getApplicationAccessState
      // pair that session validation used to pay on every request.
      const [members, userControl] = await Promise.all([
        client.workspaceMember.findMany({
          where: { userId },
          orderBy: [{ workspaceId: "asc" }, { id: "asc" }],
          select: { workspaceId: true, email: true, workspace: { select: { status: true } } },
        }),
        client.platformUserControl.findUnique({
          where: { userId },
          select: { status: true, sessionInvalidBefore: true, signInInvalidBefore: true },
        }),
      ]);
      const open = members.filter((candidate) => candidate.workspace.status === "ACTIVE");
      const member = open.find((candidate) => candidate.workspaceId === preferredWorkspaceId) ?? open[0] ?? members[0];
      if (!member) return null;
      return {
        workspaceId: member.workspaceId,
        email: member.email,
        userStatus: userControl?.status ?? "ACTIVE",
        workspaceStatus: member.workspace.status as WorkspaceStatus,
        sessionInvalidBefore: userControl?.sessionInvalidBefore?.toISOString() ?? null,
        signInInvalidBefore: userControl?.signInInvalidBefore?.toISOString() ?? null,
      };
    },

    async findWorkspaceIdByMemberUserId(userId) {
      const member = await client.workspaceMember.findFirst({
        where: { userId },
        orderBy: { workspaceId: "asc" },
        select: { workspaceId: true },
      });
      return member?.workspaceId ?? null;
    },

    async bindMemberUserId(workspaceId, email, userId) {
      try {
        const result = await client.workspaceMember.updateMany({
          where: { workspaceId, email: email.toLowerCase(), OR: [{ userId: null }, { userId }] },
          data: { userId },
        });
        return result.count === 1;
      } catch (error) {
        if ((error as { code?: string }).code === "P2002") return false;
        throw error;
      }
    },

    async setWorkspaceLifecycle(workspaceId, change) {
      const result = await client.workspace.updateMany({
        where: { id: workspaceId },
        data: {
          status: change.status,
          suspendedAt: change.status === "SUSPENDED" ? new Date(change.at) : null,
          suspendedReason: change.status === "SUSPENDED" ? change.reason : null,
          suspendedByUserId: change.status === "SUSPENDED" ? change.actorUserId : null,
          deletionScheduledAt: change.status === "DELETION_PENDING" && change.deletionScheduledAt
            ? new Date(change.deletionScheduledAt)
            : null,
        },
      });
      return result.count === 1;
    },

    async getWorkspaceStatus(workspaceId) {
      const workspace = await client.workspace.findUnique({ where: { id: workspaceId }, select: { status: true } });
      return (workspace?.status as WorkspaceStatus | undefined) ?? null;
    },

    async getApplicationAccessState(userId, workspaceId) {
      const member = await client.workspaceMember.findFirst({
        where: { userId, workspaceId },
        select: { workspace: { select: { status: true } } },
      });
      if (!member) return null;
      const userControl = await client.platformUserControl.findUnique({
        where: { userId },
        select: { status: true, sessionInvalidBefore: true, signInInvalidBefore: true },
      });
      return {
        userStatus: userControl?.status ?? "ACTIVE",
        workspaceStatus: member.workspace.status as WorkspaceStatus,
        sessionInvalidBefore: userControl?.sessionInvalidBefore?.toISOString() ?? null,
        signInInvalidBefore: userControl?.signInInvalidBefore?.toISOString() ?? null,
      };
    },

    async revokeUserSessions(userId, at) {
      const cutoff = { sessionInvalidBefore: new Date(at), signInInvalidBefore: new Date(at) };
      await client.platformUserControl.upsert({
        where: { userId },
        create: { userId, ...cutoff },
        update: cutoff,
      });
    },

    async getPlatformUserControlState(userId) {
      const control = await client.platformUserControl.findUnique({
        where: { userId },
        select: { status: true, sessionInvalidBefore: true, signInInvalidBefore: true },
      });
      return {
        status: control?.status ?? "ACTIVE",
        sessionInvalidBefore: control?.sessionInvalidBefore?.toISOString() ?? null,
        signInInvalidBefore: control?.signInInvalidBefore?.toISOString() ?? null,
      };
    },

    async getMemberRole(workspaceId, email) {
      const record = await client.workspaceMember.findUnique({
        where: { workspaceId_email: { workspaceId, email: email.toLowerCase() } },
        select: { role: true },
      });
      return (record?.role as MemberRole | undefined) ?? null;
    },

    async addMember(workspaceId, email, role, userId) {
      return addMember(workspaceId, email, role, userId);
    },

    async updateMemberRole(workspaceId, email, role) {
      const result = await client.workspaceMember.updateMany({
        where: { workspaceId, email: email.toLowerCase(), NOT: { role: "OWNER" } },
        data: { role },
      });
      return result.count === 1;
    },

    async removeMember(workspaceId, email) {
      return removeMember(client, workspaceId, email.toLowerCase());
    },

    async createInvitation(input, memberLimit = null) {
      return mapInvitation(await createInvitation(client, input, memberLimit));
    },

    async listInvitations(workspaceId) {
      const records = await client.workspaceInvitation.findMany({
        where: { workspaceId, revokedAt: null, acceptedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: "desc" },
      });
      return records.map(mapInvitation);
    },

    async findInvitationByTokenHash(tokenHash) {
      const record = await client.workspaceInvitation.findUnique({ where: { tokenHash } });
      return record ? mapInvitation(record) : null;
    },

    async acceptInvitation(id, nowIso, userId, memberLimit = null) {
      const accepted = await acceptInvitation(client, id, nowIso, userId, memberLimit);
      return accepted && mapInvitation(accepted);
    },

    async revokeInvitation(workspaceId, id) {
      const revoked = await client.workspaceInvitation.updateMany({
        where: { id, workspaceId, acceptedAt: null, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return revoked.count === 1;
    },

    async countParticipantsByState(workspaceId, automationId) {
      const grouped = await client.automationParticipant.groupBy({
        by: ["state"],
        where: { workspaceId, ...(automationId ? { automationId } : {}) },
        _count: { _all: true },
      });
      return Object.fromEntries(grouped.map((group) => [group.state, group._count._all]));
    },

    async countParticipantsBySender(automationId, instagramAccountId, igScopedUserId) {
      return client.automationParticipant.count({
        where: { automationId, instagramAccountId, igScopedUserId },
      });
    },

    async countClassicRepliesToRecipient(workspaceId, automationId, instagramAccountId, recipientId, excludeEventId) {
      return client.outboundDelivery.count({
        where: {
          workspaceId,
          instagramAccountId,
          recipientId,
          automationId,
          kind: "CLASSIC_ACTION",
          state: { in: ["SENT", "CLAIMED", "UNKNOWN"] },
          NOT: { deliveryKey: { startsWith: `automation:${automationId}:event:${excludeEventId}:` } },
        },
      });
    },

    async lastClassicReplyAt(workspaceId, automationId, instagramAccountId, recipientId) {
      const last = await client.outboundDelivery.findFirst({
        where: {
          workspaceId,
          instagramAccountId,
          recipientId,
          automationId,
          kind: "CLASSIC_ACTION",
          state: { in: ["SENT", "CLAIMED", "UNKNOWN"] },
        },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      });
      return last?.createdAt.toISOString() ?? null;
    },

    async countExecutionsSentSince(automationId, sinceIso) {
      return client.automationExecution.count({
        where: { automationId, status: "SENT", createdAt: { gte: new Date(sinceIso) } },
      });
    },

    async countParticipantsCreatedSince(workspaceId, sinceIso) {
      return client.automationParticipant.count({
        where: { workspaceId, createdAt: { gte: new Date(sinceIso) } },
      });
    },

    async countReplies(workspaceId, dayStarts, automationId) {
      // The day a reply was sent in, 1 for the first. Rows are found by when
      // they were created, which the index knows, and that is never long before.
      // A campaign's first messages name only the comment; once that is deleted
      // with its automation, a later message to the same person still tells who.
      // The days are read in a SELECT of their own: once, not for every reply.
      const rows = await client.$queryRaw<Array<{ day: number | null; recent: boolean | null; sent: number; people: number }>>(Prisma.sql`
        WITH reply AS (
          SELECT width_bucket(d."sentAt" AT TIME ZONE 'UTC', (SELECT ${dayStarts}::timestamptz[])) AS "day",
            COALESCE(d."recipientId", p."igScopedUserId", MAX(d."recipientId") OVER (PARTITION BY COALESCE(d."participantId", d."id")), d."participantId", d."id") AS "person"
          FROM "OutboundDelivery" d
          LEFT JOIN "AutomationParticipant" p ON d."recipientId" IS NULL AND p."id" = d."participantId"
          WHERE d."workspaceId" = ${workspaceId}
            AND d."kind" IN (${Prisma.join(REPLY_KINDS)})
            AND d."createdAt" >= (${dayStarts[0]}::timestamptz AT TIME ZONE 'UTC') - INTERVAL '7 days'
            AND d."sentAt" >= (${dayStarts[0]}::timestamptz AT TIME ZONE 'UTC')
            AND d."state" = 'SENT'
            AND d."automationId" ${automationId ? Prisma.sql`= ${automationId}` : Prisma.sql`IS NOT NULL`}
        ), split AS (
          SELECT *, "day" > ${dayStarts.length / 2} AS "recent" FROM reply
        )
        SELECT "day", "recent", COUNT(*)::int AS "sent", COUNT(DISTINCT "person")::int AS "people"
        FROM split
        GROUP BY GROUPING SETS (("day"), ("recent"))
      `);
      const count = (row?: { sent: number; people: number }) => ({ sent: row?.sent ?? 0, people: row?.people ?? 0 });
      return {
        days: dayStarts.map((_, index) => count(rows.find((row) => row.day === index + 1))),
        recent: count(rows.find((row) => row.recent === true)),
        before: count(rows.find((row) => row.recent === false)),
      };
    },

    async countReplyOutcomes(workspaceId, sinceIso, automationId) {
      const skipped = Prisma.sql`COALESCE("resultCode" = 'SUPPRESSED' AND NOT ("lastError" IN (${Prisma.join(BLOCKED_SEND_REASONS)}) OR starts_with("lastError", ${ACCOUNT_LIMITED_PREFIX})), FALSE)`;
      const since = Prisma.sql`(${sinceIso}::timestamptz AT TIME ZONE 'UTC')`;
      return client.$queryRaw<ReplyOutcome[]>(Prisma.sql`
        SELECT "automationId",
          COUNT(*) FILTER (WHERE "state" = 'SENT')::int AS "sent",
          COUNT(*) FILTER (WHERE "outcome" = 'failed')::int AS "failed",
          COUNT(*) FILTER (WHERE "outcome" = 'tooLate')::int AS "tooLate",
          COUNT(*) FILTER (WHERE "outcome" = 'notNeeded')::int AS "notNeeded"
        FROM (
          SELECT "automationId", "state", CASE
              WHEN "state" = 'SENT' THEN 'sent'
              WHEN "state" = 'UNKNOWN' THEN 'failed'
              WHEN "resultCode" = 'WINDOW_CLOSED' THEN 'tooLate'
              WHEN ${skipped} THEN 'notNeeded'
              WHEN "retryable" AND "updatedAt" > (NOW() AT TIME ZONE 'UTC') - make_interval(secs => ${RETRY_GAP_MS / 1_000}) THEN 'retrying'
              ELSE 'failed'
            END AS "outcome"
          FROM "OutboundDelivery"
          WHERE "workspaceId" = ${workspaceId}
            AND "kind" IN (${Prisma.join(REPLY_KINDS)})
            AND "createdAt" >= ${since} - INTERVAL '7 days'
            AND COALESCE("sentAt", "updatedAt") >= ${since}
            AND "state" IN ('SENT', 'FAILED', 'UNKNOWN')
            AND "automationId" ${automationId ? Prisma.sql`= ${automationId}` : Prisma.sql`IS NOT NULL`}
        ) reply
        GROUP BY "automationId"
      `);
    },

    async countParticipantsByMedia(workspaceId, automationId, sinceIso) {
      return client.$queryRaw<MediaPerformance[]>(Prisma.sql`
        SELECT "sourceMediaId" AS "mediaId",
          COUNT(*)::int AS "matched",
          COUNT(DISTINCT "person") FILTER (WHERE "linkSent")::int AS "delivered",
          COUNT(DISTINCT "person") FILTER (WHERE "clicked")::int AS "clicked"
        FROM (${reachedStepsSql(workspaceId, automationId, sinceIso)}) reached
        GROUP BY "sourceMediaId"
      `);
    },

    async countParticipantFunnel(workspaceId, automationId, sinceIso, untilIso) {
      const [summary] = await client.$queryRaw<ParticipantFunnelSummary[]>(Prisma.sql`
        SELECT COALESCE(SUM("comments"), 0)::int AS "comments",
          COUNT(*)::int AS "commented",
          COUNT(*) FILTER (WHERE "openingSent")::int AS "openingSent",
          COUNT(*) FILTER (WHERE "optedIn")::int AS "optedIn",
          COUNT(*) FILTER (WHERE "followed")::int AS "followed",
          COUNT(*) FILTER (WHERE "linkSent")::int AS "linkSent",
          COUNT(*) FILTER (WHERE "clicked")::int AS "clicked"
        FROM (
          SELECT COUNT(*) AS "comments",
            BOOL_OR("openingSent") AS "openingSent",
            BOOL_OR("optedIn") AS "optedIn",
            BOOL_OR("followed") AS "followed",
            BOOL_OR("linkSent") AS "linkSent",
            BOOL_OR("clicked") AS "clicked"
          FROM (${reachedStepsSql(workspaceId, automationId, sinceIso, untilIso)}) reached
          GROUP BY "person"
        ) people
      `);
      return summary;
    },

    async getParticipantById(id) {
      const record = await client.automationParticipant.findUnique({ where: { id } });
      return record ? mapParticipant(record) : null;
    },

    async markDeliveryClicked(id, atIso) {
      // First click wins: only participants without a recorded click update.
      const updated = await client.automationParticipant.updateMany({
        where: { id, deliveryClickedAt: null },
        data: { deliveryClickedAt: new Date(atIso) },
      });
      if (updated.count !== 1) return false;
      // Engagement hook: tag + score the contact when the click is attributable.
      const participant = await client.automationParticipant.findUnique({ where: { id } });
      if (participant?.igScopedUserId) {
        await this.addContactTags(participant.workspaceId, participant.instagramAccountId, participant.igScopedUserId, ["clicked"]);
        await this.bumpContactScore(participant.workspaceId, participant.instagramAccountId, participant.igScopedUserId, 5);
      }
      return true;
    },

    async pauseParticipant(id, reason, userId, atIso) {
      const updated = await client.automationParticipant.update({
        where: { id },
        data: { pausedAt: new Date(atIso), pausedReason: reason, pausedByUserId: userId },
      });
      return mapParticipant(updated);
    },

    async resumeParticipant(id, atIso) {
      const updated = await client.automationParticipant.update({
        where: { id },
        data: { pausedAt: null, pausedReason: null, pausedByUserId: null, updatedAt: new Date(atIso) },
      });
      return mapParticipant(updated);
    },

    async pauseParticipantsBySender(workspaceId, instagramAccountId, igScopedUserId, reason, userId, atIso) {
      const result = await client.automationParticipant.updateMany({
        where: { workspaceId, instagramAccountId, igScopedUserId, pausedAt: null },
        data: { pausedAt: new Date(atIso), pausedReason: reason, pausedByUserId: userId },
      });
      return result.count;
    },

    async resumeParticipantsBySender(workspaceId, instagramAccountId, igScopedUserId) {
      const result = await client.automationParticipant.updateMany({
        where: { workspaceId, instagramAccountId, igScopedUserId, pausedAt: { not: null } },
        data: { pausedAt: null, pausedReason: null, pausedByUserId: null },
      });
      return result.count;
    },

    async listPausedParticipantsByWorkspace(workspaceId, limit) {
      const records = await client.automationParticipant.findMany({
        where: { workspaceId, pausedAt: { not: null } },
        orderBy: [{ pausedAt: "desc" }, { id: "asc" }],
        take: limit,
      });
      return records.map(mapParticipant);
    },

    async hasPausedParticipant(workspaceId, instagramAccountId, igScopedUserId) {
      return Boolean(await client.automationParticipant.findFirst({
        where: { workspaceId, instagramAccountId, igScopedUserId, pausedAt: { not: null } },
        select: { id: true },
      }));
    },

    async findPausedParticipant(workspaceId, instagramAccountId, igScopedUserId) {
      const record = await client.automationParticipant.findFirst({
        where: { workspaceId, instagramAccountId, igScopedUserId, pausedAt: { not: null } },
        orderBy: [{ pausedAt: "desc" }, { id: "asc" }],
      });
      return record ? mapParticipant(record) : null;
    },

    async getPersonHolds(workspaceId, instagramAccountId, igScopedUserId) {
      // One statement: it stands in front of every reply.
      const person = Prisma.sql`"workspaceId" = ${workspaceId} AND "instagramAccountId" = ${instagramAccountId} AND "igScopedUserId" = ${igScopedUserId}`;
      const [holds] = await client.$queryRaw<Array<{ paused: boolean; optedOut: boolean }>>(Prisma.sql`
        SELECT EXISTS (SELECT 1 FROM "AutomationParticipant" WHERE ${person} AND "pausedAt" IS NOT NULL) AS "paused",
               EXISTS (SELECT 1 FROM "MessagingOptOut" WHERE ${person}) AS "optedOut"
      `);
      return holds;
    },

    async pauseContactAutomations(workspaceId, instagramAccountId, igScopedUserId, untilIso, reason, by) {
      const until = new Date(untilIso);
      const result = await client.automationContact.updateMany({
        where: {
          workspaceId,
          instagramAccountId,
          igScopedUserId,
          OR: [{ automationsPausedUntil: null }, { automationsPausedUntil: { lt: until } }],
        },
        data: {
          automationsPausedUntil: until,
          automationsPausedReason: reason,
          automationsPausedAt: by?.atIso ? new Date(by.atIso) : new Date(),
          automationsPausedBy: by?.userId ?? null,
        },
      });
      if (result.count > 0) return true;
      // Either no contact, or it's already paused for at least as long.
      return Boolean(await client.automationContact.findUnique({
        where: { workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId } },
        select: { id: true },
      }));
    },

    async resumeContactAutomations(workspaceId, contactId) {
      const result = await client.automationContact.updateMany({
        where: { workspaceId, id: contactId, automationsPausedUntil: { not: null } },
        data: { automationsPausedUntil: null, automationsPausedReason: null, automationsPausedAt: null, automationsPausedBy: null },
      });
      return result.count > 0;
    },

    async hasAutomatedOutboundMessage(workspaceId, providerMessageId) {
      return Boolean(await client.outboundDelivery.findFirst({
        where: { providerMessageId, workspaceId, kind: { not: "MANUAL_INBOX" } },
        select: { id: true },
      }));
    },

    async listRecentAutomatedDeliveryPayloads(workspaceId, instagramAccountId, sinceIso, limit) {
      const rows = await client.outboundDelivery.findMany({
        where: { workspaceId, instagramAccountId, kind: { not: "MANUAL_INBOX" }, createdAt: { gte: new Date(sinceIso) } },
        orderBy: { createdAt: "desc" },
        take: limit,
        select: { payload: true },
      });
      return rows.map((row) => (row.payload && typeof row.payload === "object" ? row.payload as Record<string, unknown> : {}));
    },

    async hasInFlightAutomatedDelivery(workspaceId, instagramAccountId, sinceIso) {
      return Boolean(await client.outboundDelivery.findFirst({
        where: {
          state: "CLAIMED",
          workspaceId,
          instagramAccountId,
          kind: { not: "MANUAL_INBOX" },
          createdAt: { gte: new Date(sinceIso) },
        },
        select: { id: true },
      }));
    },

    async hasExecutionWithProviderMessage(workspaceId, providerMessageId, sinceIso) {
      return Boolean(await client.automationExecution.findFirst({
        where: { workspaceId, createdAt: { gte: new Date(sinceIso) }, providerMessageId },
        select: { id: true },
      }));
    },

    async findWorkspaceIdByMemberEmail(email) {
      // A seat nobody has claimed yet comes first: that is the one a person
      // signing in with this email can still be bound to.
      const member = await client.workspaceMember.findFirst({
        where: { email: email.toLowerCase() },
        orderBy: [{ userId: { sort: "asc", nulls: "first" } }, { workspaceId: "asc" }],
        select: { workspaceId: true },
      });
      return member?.workspaceId ?? null;
    },

    async listAutomations(workspaceId) {
      const records = await client.automation.findMany({
        where: { workspaceId },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      });
      return records.map(mapAutomation);
    },

    async listActiveAutomationsForInstagramAccount(workspaceId, instagramAccountId) {
      const records = await client.automation.findMany({
        where: {
          workspaceId,
          status: "ACTIVE",
          provider: "INSTAGRAM",
          OR: [{ instagramAccountId: null }, { instagramAccountId }],
        },
        orderBy: [{ priority: "desc" }, { name: "asc" }, { id: "asc" }],
      });
      return records.map(mapAutomation);
    },

    async getAutomation(workspaceId, id) {
      const record = await client.automation.findFirst({ where: { workspaceId, id } });
      return record ? mapAutomation(record) : null;
    },

    async createAutomation(workspaceId, input: CreateAutomationInput, options) {
      const record = await createWithinLimit(client, {
        workspaceId, capability: "automations", limit: options?.limit, count: (transaction) => transaction.automation.count({ where: { workspaceId } }),
      }, async (writer) => {
        if (options?.limit !== undefined) await assertAutomationMayRun(writer, workspaceId, null, { ...input, status: input.status ?? "DRAFT" }, null);
        return writer.automation.create({ data: {
          id: input.id ?? createId("automation"),
          workspaceId,
          provider: input.provider ?? (input.facebookPageId ? "FACEBOOK" : "INSTAGRAM"),
          name: input.name.trim(),
          definition: input.definition,
          // Automation.version is a pure per-row write counter (optimistic
          // locking for admin operations), never the definition schema
          // version - that lives in definition.version.
          version: 1,
          instagramAccountId: input.instagramAccountId ?? null,
          facebookPageId: input.facebookPageId ?? null,
          priority: input.priority ?? 0,
          status: input.status ?? "DRAFT",
          activatedAt: input.activatedAt ? new Date(input.activatedAt) : null,
          boundMediaId: input.boundMediaId ?? null,
        } });
      });
      return mapAutomation(record);
    },

    async updateAutomation(workspaceId, id, patch: UpdateAutomationInput, options) {
      // Transaction keeps the existence check and the update atomic so a concurrent
      // delete cannot turn the findFirst/update pair into a spurious P2025 failure.
      // For the channel pins we strip them out of the spread and apply explicit
      // null-handling: the route layer rejects dual-pins, but a PATCH that clears
      // one channel must implicitly clear the other so a single request can never
      // leave the automation pinned to two channels.
      const { boundMediaId, instagramAccountId, facebookPageId, provider, definition, pausedReason, ...rest } = patch;
      const data: Record<string, unknown> = {
        ...rest,
        ...pauseColumnsFor(patch.status, pausedReason, new Date()),
        ...(provider ? { provider } : {}),
        ...(definition ? { definition: definition as Prisma.InputJsonValue } : {}),
        // Every write bumps the counter so a stale admin command (which
        // updates WHERE version = n) cannot overwrite a user's edit.
        version: { increment: 1 },
      };
      if (boundMediaId !== undefined) data.boundMediaId = boundMediaId ?? null;
      if (instagramAccountId !== undefined) {
        data.instagramAccountId = instagramAccountId ?? null;
        if (instagramAccountId !== null && facebookPageId === undefined) {
          data.facebookPageId = null;
        }
      }
      if (facebookPageId !== undefined) {
        data.facebookPageId = facebookPageId ?? null;
        if (facebookPageId !== null && instagramAccountId === undefined) {
          data.instagramAccountId = null;
        }
      }
      const activeLimit = options?.activeLimit;
      const record = await withSerializationRetry(() => client.$transaction(async (transaction) => {
        if (activeLimit !== undefined) await lockPlanCounts(transaction, workspaceId);
        const existing = await transaction.automation.findFirst({ where: { workspaceId, id } });
        if (!existing) return null;
        if (meantForAnotherStatus(existing.status, patch.status, options?.expectedStatus)) throw new AutomationStatusChangedError(mapAutomation(existing));
        if (options?.expectedVersion !== undefined && options.expectedVersion !== existing.version) throw new AutomationChangedMeanwhileError(mapAutomation(existing));
        if (activeLimit !== undefined) {
          const pins = {
            instagramAccountId: "instagramAccountId" in data ? data.instagramAccountId as string | null : existing.instagramAccountId,
            facebookPageId: "facebookPageId" in data ? data.facebookPageId as string | null : existing.facebookPageId,
          };
          await assertAutomationMayRun(transaction, workspaceId, existing, { status: patch.status ?? existing.status, ...pins }, activeLimit);
        }
        if (options?.snapshotBy) {
          const aggregate = await transaction.automationVersion.aggregate({
            where: { automationId: id },
            _max: { version: true },
          });
          await transaction.automationVersion.create({
            data: {
              id: createId("autover"),
              automationId: id,
              workspaceId,
              version: (aggregate._max.version ?? 0) + 1,
              name: existing.name,
              definition: existing.definition as Prisma.InputJsonValue,
              status: existing.status,
              priority: existing.priority,
              provider: existing.provider,
              ...(existing.activatedAt ? { activatedAt: existing.activatedAt } : {}),
              ...(existing.boundMediaId ? { boundMediaId: existing.boundMediaId } : {}),
              ...(existing.instagramAccountId ? { instagramAccountId: existing.instagramAccountId } : {}),
              ...(existing.facebookPageId ? { facebookPageId: existing.facebookPageId } : {}),
              snapshotBy: options.snapshotBy,
            },
          });
        }
        // Saving a paused one again says nothing new about why it is paused.
        const stillPaused = existing.status === "PAUSED" && patch.status === "PAUSED" && pausedReason === undefined;
        return transaction.automation.update({ where: { id }, data: stillPaused ? { ...data, pausedAt: undefined, pausedReason: undefined } : data });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), activeLimit === undefined ? undefined : SWITCH_ON_RETRIES);
      return record ? mapAutomation(record) : null;
    },

    async listConnections(workspaceId) {
      const records = await client.instagramConnection.findMany({
        where: { workspaceId },
        orderBy: [{ connectedAt: "asc" }, { id: "asc" }],
      });
      return records.map(mapConnection);
    },

    async listConnectionsExpiringBefore(before) {
      // An unknown expiry is treated as expiring: Meta did not tell us when the
      // token dies, so refreshing it is the only way to learn (and extend) it.
      const records = await client.instagramConnection.findMany({
        where: {
          status: "CONNECTED",
          OR: [{ tokenExpiresAt: null }, { tokenExpiresAt: { lte: new Date(before) } }],
        },
      });
      return records.map(mapConnection);
    },

    async updateConnectionToken(id, accessTokenEncrypted, tokenExpiresAt, holding) {
      const { count } = await client.instagramConnection.updateMany({
        where: { id, ...(holding ? { accessTokenEncrypted: holding } : {}) },
        data: { accessTokenEncrypted, tokenExpiresAt: tokenExpiresAt ? new Date(tokenExpiresAt) : null },
      });
      return count === 1;
    },

    async updateConnectionStatus(id, status, holding) {
      const { count } = await client.instagramConnection.updateMany({
        where: { id, ...(holding ? { accessTokenEncrypted: holding } : {}) },
        data: { status },
      });
      return count === 1;
    },

    async findWorkspaceByInstagramAccount(igUserId) {
      const record = await client.instagramConnection.findUnique({
        where: { igUserId, status: "CONNECTED" },
      });
      return record ? { workspaceId: record.workspaceId, connection: mapConnection(record) } : null;
    },

    async listConnectionsWithoutAppScopedId() {
      const records = await client.instagramConnection.findMany({ where: { status: "CONNECTED", appScopedUserId: null } });
      return records.map(mapConnection);
    },

    async updateConnectionAppScopedId(id, appScopedUserId) {
      await client.instagramConnection.updateMany({ where: { id }, data: { appScopedUserId } });
    },

    // Disconnecting, reconnecting, and Meta's data deletion requests.
    ...createMetaAccountStore(client),

    async upsertConnection(input, options) {
      // The ownership check lives in the UPDATE's own WHERE clause, so it holds
      // under READ COMMITTED: a row owned by another workspace never matches,
      // and nothing writes by igUserId alone. No row matched: insert. A unique
      // violation means someone else inserted first; retry the conditional
      // update, and 0 rows then means another workspace owns the account.
      const updateOwned = async () => {
        const owned = { igUserId: input.igUserId, workspaceId: input.workspaceId };
        const updated = await client.instagramConnection.updateMany({ where: owned, data: input });
        if (updated.count !== 1) return null;
        const record = await client.instagramConnection.findUnique({ where: owned });
        return record ? mapConnection(record) : null;
      };
      const existing = await updateOwned();
      if (existing) return existing;
      try {
        return mapConnection(await createWithinLimit(client, {
          workspaceId: input.workspaceId, capability: "instagram", limit: options?.limit,
          count: (transaction) => transaction.instagramConnection.count({ where: { workspaceId: input.workspaceId } }),
        }, async (writer) => {
          const record = await writer.instagramConnection.create({ data: { id: createId("connection"), ...input } });
          await writer.disconnectedMetaAccount.deleteMany({ where: { workspaceId: input.workspaceId, provider: "INSTAGRAM", accountId: input.igUserId } });
          return record;
        }));
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
        const winner = await updateOwned();
        if (!winner) throw new InstagramAccountOwnershipError();
        return winner;
      }
    },

    // Facebook Page support (parallel to the IG block above). The v1 surface
    // is comment-reply automation only - no participants, contacts, sequences,
    // or broadcasts. The same ownership-race protection that protects IG
    // connections applies here.
    async listFacebookPages(workspaceId) {
      const records = await client.facebookPageConnection.findMany({
        where: { workspaceId },
        orderBy: [{ connectedAt: "asc" }, { id: "asc" }],
      });
      return records.map(mapFacebookPage);
    },
    async findWorkspaceByFacebookPage(pageId) {
      const record = await client.facebookPageConnection.findUnique({
        where: { pageId, status: "CONNECTED" },
      });
      return record ? { workspaceId: record.workspaceId, page: mapFacebookPage(record) } : null;
    },
    async upsertFacebookPage(input, options) {
      // Same conditional update, insert, then conditional update on P2002 as
      // upsertConnection: nothing writes by pageId alone.
      const updateOwned = async () => {
        const owned = { pageId: input.pageId, workspaceId: input.workspaceId };
        const updated = await client.facebookPageConnection.updateMany({ where: owned, data: input });
        if (updated.count !== 1) return null;
        const record = await client.facebookPageConnection.findUnique({ where: owned });
        return record ? mapFacebookPage(record) : null;
      };
      const existing = await updateOwned();
      if (existing) return existing;
      try {
        return mapFacebookPage(await createWithinLimit(client, {
          workspaceId: input.workspaceId, capability: "facebook", limit: options?.limit,
          count: (transaction) => transaction.facebookPageConnection.count({ where: { workspaceId: input.workspaceId } }),
        }, async (writer) => {
          const record = await writer.facebookPageConnection.create({ data: { id: createId("facebook_page"), ...input } });
          await writer.disconnectedMetaAccount.deleteMany({ where: { workspaceId: input.workspaceId, provider: "FACEBOOK", accountId: input.pageId } });
          return record;
        }));
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
        const winner = await updateOwned();
        if (!winner) throw new FacebookPageOwnershipError();
        return winner;
      }
    },
    async updateFacebookPageToken(id, accessTokenEncrypted, tokenExpiresAt) {
      await client.facebookPageConnection.update({
        where: { id },
        data: { accessTokenEncrypted, tokenExpiresAt: tokenExpiresAt ? new Date(tokenExpiresAt) : null },
      });
    },
    async updateFacebookPageStatus(id, status, holding) {
      const { count } = await client.facebookPageConnection.updateMany({
        where: { id, ...(holding ? { accessTokenEncrypted: holding } : {}) },
        data: { status },
      });
      return count === 1;
    },
    async claimFacebookReplyRecipient(input) {
      const claimed = await client.$executeRaw(Prisma.sql`
        INSERT INTO "FacebookReplyRecipient"
          ("id", "automationId", "pageId", "senderId", "claimEventId", "claimExpiresAt")
        VALUES
          (${createId("facebook_reply_recipient")}, ${input.automationId}, ${input.pageId}, ${input.senderId}, ${input.eventId}, ${new Date(input.claimExpiresAt)})
        ON CONFLICT ("automationId", "pageId", "senderId") DO UPDATE SET
          "claimEventId" = EXCLUDED."claimEventId",
          "claimExpiresAt" = EXCLUDED."claimExpiresAt"
        WHERE "FacebookReplyRecipient"."claimEventId" = EXCLUDED."claimEventId"
          OR (
            "FacebookReplyRecipient"."repliedAt" IS NULL
            AND "FacebookReplyRecipient"."claimExpiresAt" <= ${new Date(input.claimedAt)}
          )
      `);
      return claimed === 1;
    },
    async completeFacebookReplyRecipient(automationId, pageId, senderId, eventId, repliedAt) {
      await client.$executeRaw(Prisma.sql`
        UPDATE "FacebookReplyRecipient"
        SET "repliedAt" = ${new Date(repliedAt)}
        WHERE "automationId" = ${automationId}
          AND "pageId" = ${pageId}
          AND "senderId" = ${senderId}
          AND "claimEventId" = ${eventId}
      `);
    },
    async releaseFacebookReplyRecipient(automationId, pageId, senderId, eventId) {
      await client.$executeRaw(Prisma.sql`
        DELETE FROM "FacebookReplyRecipient"
        WHERE "automationId" = ${automationId}
          AND "pageId" = ${pageId}
          AND "senderId" = ${senderId}
          AND "claimEventId" = ${eventId}
          AND "repliedAt" IS NULL
      `);
    },
    async listAutomationsForFacebookPage(workspaceId, pageId) {
      const records = await client.automation.findMany({
        where: { workspaceId, facebookPageId: pageId, status: "ACTIVE" },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      });
      return records.map(mapAutomation);
    },

    async recordExecution(input: RecordExecutionInput): Promise<RecordExecutionResult> {
      // Look up by (workspaceId, dedupeKey, externalEventId) first so a
      // concurrent retry of the same event finds its own row instead of a
      // stale leftover from an unrelated run that happens to share the key.
      const existing = await client.automationExecution.findFirst({
        where: {
          workspaceId: input.workspaceId,
          dedupeKey: input.dedupeKey,
          externalEventId: input.externalEventId,
        },
      });
      if (existing) {
        return { created: false, record: mapExecution(existing) };
      }
      try {
        const record = await client.automationExecution.create({
          data: { id: createId("execution"), ...input, dispatchStatus: input.dispatchStatus ?? "CLAIMED" },
        });
        return { created: true, record: mapExecution(record) };
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
        // Race: another writer committed between our precheck and our create.
        // Re-read by the same three-tuple; if a row still doesn't match
        // (the unique key collision is from a different externalEventId),
        // surface the error so the caller can retry with the correct key.
        const record = await client.automationExecution.findFirst({
          where: {
            workspaceId: input.workspaceId,
            dedupeKey: input.dedupeKey,
            externalEventId: input.externalEventId,
          },
        });
        if (!record) throw error;
        return { created: false, record: mapExecution(record) };
      }
    },

    async recordExecutions(inputs) {
      if (inputs.length === 0) return 0;
      const result = await client.automationExecution.createMany({
        data: inputs.map((input) => ({
          id: createId("execution"),
          ...input,
          dispatchStatus: input.dispatchStatus ?? "CLAIMED",
        })),
        skipDuplicates: true,
      });
      return result.count;
    },

    async claimExecution(input) {
      const now = new Date();
      const dispatchLeaseExpiresAt = new Date(now.getTime() + EXECUTION_CLAIM_LEASE_MS);
      try {
        await client.automationExecution.create({
          data: {
            id: createId("execution"),
            status: "PROCESSING",
            dispatchStatus: "CLAIMED",
            ...input,
            dispatchLeaseExpiresAt,
          },
        });
        return true;
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
      }
      // The key exists. Take it over only when its holder abandoned it: still
      // PROCESSING (never completed or released) past its lease. Claims written
      // before leases existed have none and age out by createdAt. The single
      // conditional UPDATE lets exactly one concurrent caller win.
      const taken = await client.automationExecution.updateMany({
        where: {
          workspaceId: input.workspaceId,
          dedupeKey: input.dedupeKey,
          status: "PROCESSING",
          dispatchStatus: "CLAIMED",
          OR: [
            { dispatchLeaseExpiresAt: { lte: now } },
            { dispatchLeaseExpiresAt: null, createdAt: { lte: new Date(now.getTime() - EXECUTION_CLAIM_LEASE_MS) } },
          ],
        },
        data: { dispatchLeaseExpiresAt },
      });
      return taken.count === 1;
    },

    async claimExecutionDispatch(input, options) {
      return claimExecutionDispatch(input, options);
    },

    async getExecution(workspaceId, dedupeKey) {
      const record = await client.automationExecution.findFirst({ where: { workspaceId, dedupeKey } });
      return record ? mapExecution(record) : null;
    },

    async listAutomationExecutions(workspaceId, automationId, limit) {
      const records = await client.automationExecution.findMany({
        where: { workspaceId, automationId },
        orderBy: { createdAt: "desc" },
        take: Math.min(100, Math.max(0, limit)),
      });
      return records.map(mapExecution);
    },

    async completeExecution(workspaceId, dedupeKey, result) {
      await client.automationExecution.updateMany({
        where: { workspaceId, dedupeKey, status: "PROCESSING" },
        data: result,
      });
    },

    async completeOwnedExecution(workspaceId, dedupeKey, dispatchOwner, result) {
      const completed = await client.automationExecution.updateMany({
        where: {
          workspaceId,
          dedupeKey,
          status: "PROCESSING",
          dispatchStatus: "DISPATCHING",
          dispatchOwner,
        },
        data: result,
      });
      return completed.count === 1;
    },

    async failAbandonedExecution(workspaceId, dedupeKey, observedAt, reason) {
      const failed = await client.automationExecution.updateMany({
        where: {
          workspaceId,
          dedupeKey,
          status: "PROCESSING",
          dispatchStatus: "DISPATCHING",
          OR: [
            { dispatchOwner: null },
            { dispatchStartedAt: null },
            { dispatchLeaseExpiresAt: null },
            { dispatchLeaseExpiresAt: { lte: new Date(observedAt) } },
          ],
        },
        data: { status: "FAILED", reason },
      });
      return failed.count === 1;
    },

    async listStaleExecutionClaims(cutoffIso, limit) {
      const cutoff = new Date(cutoffIso);
      // Served by the partial index on PROCESSING rows (20261013150000).
      const records = await client.automationExecution.findMany({
        where: {
          status: "PROCESSING",
          OR: [
            { dispatchLeaseExpiresAt: { lte: cutoff } },
            { dispatchLeaseExpiresAt: null, createdAt: { lte: cutoff } },
          ],
        },
        orderBy: { createdAt: "asc" },
        take: Math.max(0, limit),
      });
      return records.map(mapExecution);
    },

    async failStaleExecutionClaim(id, cutoffIso, reason) {
      const cutoff = new Date(cutoffIso);
      const failed = await client.automationExecution.updateMany({
        where: {
          id,
          status: "PROCESSING",
          OR: [
            { dispatchLeaseExpiresAt: { lte: cutoff } },
            { dispatchLeaseExpiresAt: null, createdAt: { lte: cutoff } },
          ],
        },
        data: { status: "FAILED", reason },
      });
      return failed.count === 1;
    },

    async releaseExecutionClaim(workspaceId, dedupeKey) {
      await client.automationExecution.deleteMany({
        where: { workspaceId, dedupeKey, status: "PROCESSING" },
      });
    },

    async deleteUnmatchedExecutions(beforeIso, limit) {
      // Literals, not parameters: the partial index 20261223030200 serves this
      // only when the planner can see that they are the same. Rows another
      // worker is deleting are left to it.
      return client.$executeRaw(Prisma.sql`
        DELETE FROM "AutomationExecution"
        WHERE "id" IN (
          SELECT "id" FROM "AutomationExecution"
          WHERE "status" = 'SKIPPED' AND "reason" = 'trigger did not match'
            AND "createdAt" < (${beforeIso}::timestamptz AT TIME ZONE 'UTC')
          ORDER BY "createdAt"
          LIMIT ${Math.max(0, limit)}
          FOR UPDATE SKIP LOCKED
        )
      `);
    },

    async releaseOwnedExecutionClaim(workspaceId, dedupeKey, dispatchOwner) {
      const released = await client.automationExecution.deleteMany({
        where: {
          workspaceId,
          dedupeKey,
          status: "PROCESSING",
          dispatchStatus: "DISPATCHING",
          dispatchOwner,
        },
      });
      return released.count === 1;
    },

    async hasExecution(workspaceId, dedupeKey) {
      return Boolean(await client.automationExecution.findFirst({ where: { workspaceId, dedupeKey }, select: { id: true } }));
    },

    async listRecentOutboundFailures(workspaceId, limit) {
      const records = await client.outboundDelivery.findMany({
        where: { workspaceId, state: "FAILED", ...NOT_SKIPPED },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        take: limit,
      });
      return records.map(mapOutboundDelivery);
    },

    async listOutboundDeliveriesForRecipient(workspaceId, instagramAccountId, recipientId, limit) {
      const records = await client.outboundDelivery.findMany({
        where: { workspaceId, instagramAccountId, recipientId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: Math.max(0, limit),
      });
      return records.map(mapOutboundDelivery);
    },

    async listOutboundDeliveriesForRecipientPage(workspaceId, instagramAccountId, recipientId, options) {
      const cursor = options.cursor ? decodeInboxCursor(options.cursor, "messages") : undefined;
      const records = await client.outboundDelivery.findMany({
        where: {
          workspaceId,
          instagramAccountId,
          recipientId,
          // A cross-source `~` cursor carries no id in this table: keep the
          // equal-timestamp branch open so the boundary row is not skipped.
          ...(cursor ? { OR: [
            { createdAt: { lt: new Date(cursor.at) } },
            ...(cursor.id.startsWith("delivery_")
              ? [{ createdAt: new Date(cursor.at), id: { lt: cursor.id } }]
              : [{ createdAt: new Date(cursor.at) }]),
          ] } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: options.limit + 1,
      });
      const hasMore = records.length > options.limit;
      const visible = records.slice(0, options.limit).map(mapOutboundDelivery);
      const last = visible.at(-1);
      return {
        records: visible,
        ...(hasMore && last ? { nextCursor: encodeInboxCursor({ kind: "messages", at: last.createdAt, id: last.id }) } : {}),
      };
    },

    async ensureOutboundDelivery(input: EnsureOutboundDeliveryInput) {
      const existing = await client.outboundDelivery.findUnique({
        where: { deliveryKey: input.deliveryKey },
      });
      if (existing) return mapOutboundDelivery(existing);
      try {
        const record = await client.outboundDelivery.create({
          data: {
            id: createId("delivery"),
            ...input,
            payload: input.payload as Prisma.InputJsonValue,
          },
        });
        return mapOutboundDelivery(record);
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
          throw error;
        }
        const winner = await client.outboundDelivery.findUniqueOrThrow({
          where: { deliveryKey: input.deliveryKey },
        });
        return mapOutboundDelivery(winner);
      }
    },

    async ensureOutboundDeliveries(inputs: EnsureOutboundDeliveryInput[]) {
      // Two statements per 500 rows instead of a read and an insert per row:
      // a 500-person broadcast used to fire about 500 statements at once and
      // drain the web pool for everyone else.
      const records: OutboundDeliveryRecord[] = [];
      for (let index = 0; index < inputs.length; index += DELIVERY_BATCH_SIZE) {
        const batch = inputs.slice(index, index + DELIVERY_BATCH_SIZE);
        await client.outboundDelivery.createMany({
          data: batch.map((input) => ({
            id: createId("delivery"),
            ...input,
            payload: input.payload as Prisma.InputJsonValue,
          })),
          skipDuplicates: true,
        });
        const stored = await client.outboundDelivery.findMany({
          where: { deliveryKey: { in: [...new Set(batch.map((input) => input.deliveryKey))] } },
        });
        const byKey = new Map(stored.map((record) => [record.deliveryKey, record]));
        for (const input of batch) {
          const record = byKey.get(input.deliveryKey);
          if (!record) throw new Error(`Outbound delivery ${input.deliveryKey} was not stored`);
          records.push(mapOutboundDelivery(record));
        }
      }
      return records;
    },

    async getOutboundDelivery(deliveryKey) {
      const record = await client.outboundDelivery.findUnique({ where: { deliveryKey } });
      return record ? mapOutboundDelivery(record) : null;
    },

    async setUnsentDeliveryPayload(deliveryKey, payload) {
      await client.outboundDelivery.updateMany({
        where: { deliveryKey, OR: [{ state: "PENDING" }, { state: "FAILED", retryable: true }] },
        data: { payload: payload as Prisma.InputJsonValue, version: { increment: 1 } },
      });
    },

    async prepareOutboundDelivery(input) {
      const { owner, leaseUntil, periodStart, monthlyLimit, ...deliveryInput } = input;
      const periodStartDate = new Date(`${periodStart}T00:00:00.000Z`);
      const nowIso = new Date().toISOString();
      const withinLimit = monthlyLimit === null
        ? Prisma.sql`TRUE`
        : Prisma.sql`"WorkspaceUsagePeriod"."deliveriesReserved" < ${monthlyLimit}`;
      const firstFits = monthlyLimit === null ? Prisma.sql`TRUE` : Prisma.sql`${monthlyLimit} > 0`;
      // One autocommit statement - create-or-claim the ledger row, then reserve
      // this month's usage slot for it - because every statement is a network
      // round trip to the database and this one sits right in front of the
      // Meta send. The claim stays exclusive (ON CONFLICT ... WHERE re-checks
      // the latest committed row under its lock) and the usage CTEs only run
      // for the row this statement claimed, exactly as when they were separate
      // statements. Locks on the ledger row and the shared monthly counter last
      // for this statement alone, and a failure rolls the claim back together
      // with the reservation. Only the rare outcomes (already claimed or
      // terminal, over the monthly limit, a lost race) need a second statement.
      type PreparedRow = Parameters<typeof mapOutboundDelivery>[0] & {
        source: "claimed" | "current";
        alreadyReserved: boolean;
        counted: boolean;
      };
      const rows = await client.$queryRaw<PreparedRow[]>(Prisma.sql`
        WITH claimed AS (
          INSERT INTO "OutboundDelivery" (
            "id", "deliveryKey", "workspaceId", "kind", "recipientId", "instagramAccountId",
            "automationId", "participantId", "sequenceEnrollmentId", "broadcastId", "payload",
            "state", "retryable", "claimOwner", "claimExpiresAt", "attemptCount", "createdAt", "updatedAt"
          ) VALUES (
            ${createId("delivery")}, ${deliveryInput.deliveryKey}, ${deliveryInput.workspaceId}, ${deliveryInput.kind},
            ${deliveryInput.recipientId ?? null}, ${deliveryInput.instagramAccountId ?? null},
            ${deliveryInput.automationId ?? null}, ${deliveryInput.participantId ?? null},
            ${deliveryInput.sequenceEnrollmentId ?? null}, ${deliveryInput.broadcastId ?? null},
            ${JSON.stringify(deliveryInput.payload)}::jsonb,
            'CLAIMED', FALSE, ${owner}, (${leaseUntil}::timestamptz AT TIME ZONE 'UTC'), 1,
            (${nowIso}::timestamptz AT TIME ZONE 'UTC'), (${nowIso}::timestamptz AT TIME ZONE 'UTC')
          )
          ON CONFLICT ("deliveryKey") DO UPDATE
            SET "state" = 'CLAIMED',
                "retryable" = FALSE,
                "resultCode" = NULL,
                "claimOwner" = EXCLUDED."claimOwner",
                "claimExpiresAt" = EXCLUDED."claimExpiresAt",
                "attemptCount" = "OutboundDelivery"."attemptCount" + 1,
                "lastError" = NULL,
                "updatedAt" = EXCLUDED."updatedAt"
            WHERE "OutboundDelivery"."state" = 'PENDING'
               OR ("OutboundDelivery"."state" = 'FAILED' AND "OutboundDelivery"."retryable")
          RETURNING ${allColumns(Prisma.OutboundDeliveryScalarFieldEnum)}
        ), existing AS (
          SELECT 1 FROM "WorkspaceUsageReservation" WHERE "deliveryKey" = ${input.deliveryKey}
        ), counted AS (
          INSERT INTO "WorkspaceUsagePeriod" ("workspaceId", "periodStart", "deliveriesReserved", "updatedAt")
          SELECT claimed."workspaceId", ${periodStartDate}::date, 1, NOW() FROM claimed
          WHERE NOT EXISTS (SELECT 1 FROM existing) AND ${firstFits}
          ON CONFLICT ("workspaceId", "periodStart") DO UPDATE
            SET "deliveriesReserved" = "WorkspaceUsagePeriod"."deliveriesReserved" + 1,
                "updatedAt" = NOW()
            WHERE ${withinLimit}
          RETURNING 1
        ), reserved AS (
          INSERT INTO "WorkspaceUsageReservation" ("deliveryKey", "workspaceId", "periodStart")
          SELECT ${input.deliveryKey}, claimed."workspaceId", ${periodStartDate}::date FROM claimed
          WHERE EXISTS (SELECT 1 FROM counted)
          ON CONFLICT ("deliveryKey") DO NOTHING
          RETURNING 1
        )
        SELECT 'claimed' AS "source", claimed.*,
               EXISTS (SELECT 1 FROM existing) AS "alreadyReserved",
               EXISTS (SELECT 1 FROM counted) AS "counted"
        FROM claimed
        UNION ALL
        SELECT 'current' AS "source", ${allColumns(Prisma.OutboundDeliveryScalarFieldEnum, "current_row")}, FALSE, FALSE
        FROM "OutboundDelivery" current_row
        WHERE current_row."deliveryKey" = ${input.deliveryKey}
          AND NOT EXISTS (SELECT 1 FROM claimed)
      `);
      const claimedRow = rows.find((row) => row.source === "claimed");
      if (!claimedRow) {
        // Not claimed by this call: report what is there. The `current` row is
        // this statement's snapshot, so one that still looks claimable (or is
        // absent) means another caller claimed it concurrently - read it fresh.
        let current: Parameters<typeof mapOutboundDelivery>[0] | undefined = rows.find((row) => row.source === "current");
        if (!current || current.state === "PENDING" || (current.state === "FAILED" && current.retryable)) {
          current = await client.outboundDelivery.findUniqueOrThrow({ where: { deliveryKey: input.deliveryKey } });
        }
        return {
          status: current.state === "CLAIMED" ? "BUSY" as const : "TERMINAL" as const,
          record: mapOutboundDelivery(current),
        };
      }
      if (claimedRow.alreadyReserved || claimedRow.counted) {
        return { status: "CLAIMED" as const, record: mapOutboundDelivery(claimedRow) };
      }

      const rejected = await client.outboundDelivery.update({
        where: { deliveryKey: input.deliveryKey },
        data: {
          state: "FAILED",
          // A sequence step waits for an upgrade or the next month.
          retryable: input.kind === "SEQUENCE_STEP",
          resultCode: "SUPPRESSED",
          claimOwner: null,
          claimExpiresAt: null,
          lastError: "Monthly delivery limit reached",
        },
      });
      return { status: "QUOTA_REJECTED" as const, record: mapOutboundDelivery(rejected) };
    },

    async reopenRefusedReply(deliveryKey, atIso) {
      // It counts as written now, so it shows below what was said meanwhile.
      const { count } = await client.outboundDelivery.updateMany({
        where: { deliveryKey, kind: "MANUAL_INBOX", state: "FAILED" },
        data: { retryable: true, createdAt: new Date(atIso) },
      });
      return count === 1;
    },

    async releaseOutboundDeliveryReservation(deliveryKey) {
      // One statement, so the shared counter row is locked only while it runs.
      const [row] = await client.$queryRaw<Array<{ released: boolean }>>(Prisma.sql`
        WITH released AS (
          DELETE FROM "WorkspaceUsageReservation"
          WHERE "deliveryKey" = ${deliveryKey}
          RETURNING "workspaceId", "periodStart"
        ), decremented AS (
          UPDATE "WorkspaceUsagePeriod" p
          SET "deliveriesReserved" = p."deliveriesReserved" - 1,
              "updatedAt" = NOW()
          FROM released r
          WHERE p."workspaceId" = r."workspaceId"
            AND p."periodStart" = r."periodStart"
            AND p."deliveriesReserved" > 0
          RETURNING 1
        )
        SELECT EXISTS (SELECT 1 FROM released) AS "released"
      `);
      return row?.released ?? false;
    },

    async claimOutboundDelivery(deliveryKey, owner, leaseUntil) {
      const updated = await client.outboundDelivery.updateMany({
        where: {
          deliveryKey,
          OR: [{ state: "PENDING" }, { state: "FAILED", retryable: true }],
        },
        data: {
          state: "CLAIMED",
          version: { increment: 1 },
          retryable: false,
          claimOwner: owner,
          claimExpiresAt: new Date(leaseUntil),
          attemptCount: { increment: 1 },
        },
      });
      const record = await client.outboundDelivery.findUniqueOrThrow({ where: { deliveryKey } });
      return { claimed: updated.count === 1, record: mapOutboundDelivery(record) };
    },

    async completeOutboundDelivery(deliveryKey, owner, providerMessageId, sentAt, recipientId) {
      // Raw because Prisma 6 wrapped updateMany in BEGIN/COMMIT, three round
      // trips for one statement, and a flow's next message waits on this one.
      const updated = await client.$executeRaw(Prisma.sql`
        UPDATE "OutboundDelivery"
        SET "state" = 'SENT',
            "version" = "version" + 1,
            "retryable" = FALSE,
            "resultCode" = 'DELIVERED',
            "claimOwner" = NULL,
            "claimExpiresAt" = NULL,
            "providerMessageId" = ${providerMessageId ?? null},
            "recipientId" = COALESCE("recipientId", ${recipientId ?? null}),
            "lastError" = NULL,
            "sentAt" = (${new Date(sentAt).toISOString()}::timestamptz AT TIME ZONE 'UTC'),
            "updatedAt" = (${new Date().toISOString()}::timestamptz AT TIME ZONE 'UTC')
        WHERE "deliveryKey" = ${deliveryKey}
          AND "state" = 'CLAIMED'
          AND "claimOwner" = ${owner}
      `);
      return updated === 1;
    },

    async failOutboundDelivery(deliveryKey, owner, error, retryable, resultCode) {
      const updated = await client.outboundDelivery.updateMany({
        where: { deliveryKey, state: "CLAIMED", claimOwner: owner },
        data: {
          state: "FAILED",
          version: { increment: 1 },
          retryable,
          resultCode,
          claimOwner: null,
          claimExpiresAt: null,
          lastError: error,
        },
      });
      return updated.count === 1;
    },

    async clearUndeliveredStep(workspaceId, deliveryKey, executionKey, evenIfUnsure = false) {
      const over = evenIfUnsure ? ["FAILED", "UNKNOWN"] : ["FAILED"];
      const delivery = await client.outboundDelivery.findUnique({ where: { deliveryKey }, select: { state: true } });
      if (delivery && !over.includes(delivery.state)) return false;
      // The execution goes last: it is what keeps the step closed, so a crash
      // in between leaves nothing half open.
      await client.outboundDelivery.deleteMany({ where: { deliveryKey, workspaceId, state: { in: over } } });
      await client.automationExecution.deleteMany({ where: { workspaceId, dedupeKey: executionKey, status: "FAILED" } });
      return true;
    },

    async markOutboundDeliveryUnknown(deliveryKey, owner, error) {
      const updated = await client.outboundDelivery.updateMany({
        where: {
          deliveryKey,
          state: "CLAIMED",
          ...(owner === undefined ? {} : { claimOwner: owner }),
        },
        data: {
          state: "UNKNOWN",
          version: { increment: 1 },
          retryable: false,
          resultCode: "AMBIGUOUS",
          claimOwner: null,
          claimExpiresAt: null,
          lastError: error,
        },
      });
      return updated.count === 1;
    },

    async listExpiredDeliveryClaims(nowIso, limit) {
      const records = await client.outboundDelivery.findMany({
        where: { state: "CLAIMED", claimExpiresAt: { lte: new Date(nowIso) } },
        orderBy: { claimExpiresAt: "asc" },
        take: Math.max(0, limit),
      });
      return records.map(mapOutboundDelivery);
    },

    async listOutboundDeliveryProblems(workspaceId, limit, automationId) {
      const records = await client.outboundDelivery.findMany({
        where: { workspaceId, ...(automationId ? { automationId } : {}), state: { in: ["FAILED", "UNKNOWN"] }, ...NOT_SKIPPED },
        orderBy: { updatedAt: "desc" },
        take: Math.min(100, Math.max(0, limit)),
      });
      return records.map(mapOutboundDelivery);
    },

    async countDeliveryProblemsByAutomation(workspaceId, sinceIso) {
      const rows = await client.outboundDelivery.groupBy({
        by: ["automationId"],
        where: {
          workspaceId,
          automationId: { not: null },
          state: { in: ["FAILED", "UNKNOWN"] },
          updatedAt: { gte: new Date(sinceIso) },
          ...NOT_SKIPPED,
          // The same rule as isRetryComing() in reply-counts.ts.
          NOT: { state: "FAILED", retryable: true, kind: { not: "MANUAL_INBOX" }, updatedAt: { gt: new Date(Date.now() - RETRY_GAP_MS) } },
        },
        _count: { _all: true },
      });
      return Object.fromEntries(rows.map((row) => [row.automationId, row._count._all]));
    },

    async claimAutomationSendSlots(automationId, utcDate, amount, limit) {
      validateQuotaRequest(utcDate, amount, limit);
      const rows = await client.$queryRaw<Array<{ reserved: number }>>`
        INSERT INTO "AutomationDailySendCounter" ("automationId", "utcDate", "reserved", "updatedAt")
        VALUES (${automationId}, ${utcDate}::date, ${amount}, NOW())
        ON CONFLICT ("automationId", "utcDate") DO UPDATE
        SET "reserved" = "AutomationDailySendCounter"."reserved" + EXCLUDED."reserved",
            "updatedAt" = NOW()
        WHERE "AutomationDailySendCounter"."reserved" + EXCLUDED."reserved" <= ${limit}
        RETURNING "reserved"
      `;
      return rows.length === 1;
    },

    async releaseAutomationSendSlots(automationId, utcDate, amount) {
      validateUtcDate(utcDate);
      validatePositiveInteger(amount, "amount");
      await client.$executeRaw`
        UPDATE "AutomationDailySendCounter"
        SET "reserved" = GREATEST(0, "reserved" - ${amount}),
            "updatedAt" = NOW()
        WHERE "automationId" = ${automationId}
          AND "utcDate" = ${utcDate}::date
      `;
    },

    async createParticipant(input: CreateParticipantInput) {
      try {
        const record = await client.automationParticipant.create({
          data: {
            id: createId("participant"),
            ...input,
            ...mapParticipantPatch(input),
            sourceMediaSnapshot: input.sourceMediaSnapshot as Prisma.InputJsonValue,
          },
        });
        return { created: true, record: mapParticipant(record) };
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
        const { workspaceId, instagramAccountId, sourceCommentId, oncePerPersonKey } = input;
        const records = await client.automationParticipant.findMany({
          where: {
            OR: [{ workspaceId, instagramAccountId, sourceCommentId }, ...(oncePerPersonKey ? [{ oncePerPersonKey }] : [])],
          },
        });
        const record = records.find((row) => row.sourceCommentId === sourceCommentId) ?? records[0];
        if (!record) throw error;
        return { created: false, record: mapParticipant(record) };
      }
    },

    async getParticipant(workspaceId, instagramAccountId, id) {
      const record = await client.automationParticipant.findFirst({
        where: { id, workspaceId, instagramAccountId },
      });
      return record ? mapParticipant(record) : null;
    },

    async findParticipantBySource(workspaceId, instagramAccountId, sourceCommentId) {
      const record = await client.automationParticipant.findFirst({
        where: { workspaceId, instagramAccountId, sourceCommentId },
      });
      return record ? mapParticipant(record) : null;
    },

    async findPendingParticipant(instagramAccountId, igScopedUserId) {
      const record = await client.automationParticipant.findFirst({
        where: {
          instagramAccountId,
          igScopedUserId,
          state: { notIn: ["LINK_SENT", "EXPIRED", "FAILED"] },
        },
        orderBy: { updatedAt: "desc" },
      });
      return record ? mapParticipant(record) : null;
    },

    async findTurnHolder(oncePerPersonKey) {
      const record = await client.automationParticipant.findUnique({ where: { oncePerPersonKey } });
      return record ? mapParticipant(record) : null;
    },

    async listCommenterParticipants(workspaceId, instagramAccountId, sourceCommentId, igScopedUserId) {
      const records = await client.automationParticipant.findMany({
        where: {
          workspaceId,
          instagramAccountId,
          OR: [{ sourceCommentId }, ...(igScopedUserId ? [{ igScopedUserId, openingStatus: "SENT" }] : [])],
        },
        orderBy: { openingSentAt: { sort: "desc", nulls: "first" } },
        take: 100,
      });
      return records.map(mapParticipant);
    },

    async transitionParticipant(id, expectedStates, patch) {
      // One UPDATE ... RETURNING instead of an update and a re-read: the
      // campaign path transitions a participant between Meta sends.
      try {
        const [record] = await client.automationParticipant.updateManyAndReturn({
          where: { id, state: { in: expectedStates } },
          data: mapParticipantPatch(patch),
        });
        return record ? mapParticipant(record) : null;
      } catch (error) {
        // Another row holds the person's turn.
        if (patch.oncePerPersonKey && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return null;
        throw error;
      }
    },

    async bindNextMedia(workspaceId, automationId, mediaId, publishedAt) {
      const result = await client.automation.updateMany({
        where: {
          id: automationId,
          workspaceId,
          status: "ACTIVE",
          boundMediaId: null,
          activatedAt: { lt: new Date(publishedAt) },
        },
        data: { boundMediaId: mediaId },
      });
      return result.count === 1;
    },

    async listParticipants(workspaceId, automationId, limit) {
      const records = await client.automationParticipant.findMany({
        where: { workspaceId, automationId },
        orderBy: { updatedAt: "desc" },
        take: limit,
      });
      return records.map(mapParticipant);
    },

    async listRecentParticipants(workspaceId, limit, automationId) {
      const records = await client.automationParticipant.findMany({
        where: { workspaceId, ...(automationId ? { automationId } : {}) },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        take: limit,
      });
      return records.map(mapParticipant);
    },

    async expireParticipantsByInstagramAccount(instagramAccountId, reason) {
      const result = await client.automationParticipant.updateMany({
        where: {
          instagramAccountId,
          state: { notIn: ["LINK_SENT", "EXPIRED", "FAILED"] },
        },
        data: { state: "EXPIRED", finalDeliveryError: reason },
      });
      return result.count;
    },

    async deleteParticipantsByWorkspaceIds(workspaceIds) {
      if (workspaceIds.length === 0) return 0;
      const result = await client.automationParticipant.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      return result.count;
    },

    async expireStaleParticipants(now, reason) {
      const nowDate = new Date(now);
      // Rows that never got an explicit window expire 24h after their last
      // step, so a first message that went out late still leaves a day to tap
      // it. The open states are listed (not "not in terminal") so the
      // (state, window) index can serve the sweep.
      const lastStepCutoff = new Date(nowDate.getTime() - MESSAGING_WINDOW_MS);
      const where: Prisma.AutomationParticipantWhereInput = {
        state: { in: ["COMMENT_MATCHED", "OPENING_SENT", "OPTED_IN", "FOLLOW_REQUIRED", "FOLLOW_VERIFIED"] },
        OR: [
          { messagingWindowExpiresAt: { not: null, lte: nowDate } },
          { messagingWindowExpiresAt: null, updatedAt: { lte: lastStepCutoff } },
        ],
      };
      // Bounded batches keep each statement's row locks and WAL burst small.
      let expired = 0;
      for (;;) {
        const batch = await client.automationParticipant.findMany({ where, select: { id: true }, take: SWEEP_BATCH_SIZE });
        if (batch.length === 0) break;
        const result = await client.automationParticipant.updateMany({
          where: { AND: [where, { id: { in: batch.map((row) => row.id) } }] },
          data: { state: "EXPIRED", finalDeliveryError: reason },
        });
        expired += result.count;
        if (batch.length < SWEEP_BATCH_SIZE) break;
      }
      return expired;
    },

    async deleteStaleTerminalParticipants(before) {
      const where: Prisma.AutomationParticipantWhereInput = {
        state: { in: ["LINK_SENT", "EXPIRED", "FAILED"] },
        updatedAt: { lt: new Date(before) },
      };
      let deleted = 0;
      for (;;) {
        const batch = await client.automationParticipant.findMany({ where, select: { id: true }, take: SWEEP_BATCH_SIZE });
        if (batch.length === 0) break;
        const result = await client.automationParticipant.deleteMany({
          where: { AND: [where, { id: { in: batch.map((row) => row.id) } }] },
        });
        deleted += result.count;
        if (batch.length < SWEEP_BATCH_SIZE) break;
      }
      return deleted;
    },

    async touchContact(workspaceId, instagramAccountId, igScopedUserId, seenAt, known) {
      const existing = known === undefined
        ? await client.automationContact.findUnique({
          where: {
            workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId },
          },
          select: { id: true, createdAt: true, lastSeenAt: true },
        })
        : known
          ? { id: known.id, createdAt: new Date(known.createdAt), lastSeenAt: new Date(known.lastSeenAt) }
          : null;
      if (existing) {
        // LEAST/GREATEST against the row itself, not the caller's snapshot: a
        // concurrent touch from a newer event must never be rolled back.
        const seen = new Date(seenAt);
        const [updated] = await client.$queryRaw<Parameters<typeof mapContact>[0][]>(Prisma.sql`
          UPDATE "AutomationContact"
          SET "createdAt" = LEAST("createdAt", ${seen}),
              "lastSeenAt" = GREATEST("lastSeenAt", ${seen}),
              "inboxStatus" = 'OPEN',
              "updatedAt" = NOW()
          WHERE "id" = ${existing.id}
          RETURNING ${allColumns(Prisma.AutomationContactScalarFieldEnum)}
        `);
        if (updated) return { created: false, record: mapContact(updated) };
      }
      try {
        const created = await client.automationContact.create({
          data: {
            id: createId("contact"),
            workspaceId,
            instagramAccountId,
            igScopedUserId,
            lastSeenAt: new Date(seenAt),
            createdAt: new Date(seenAt),
          },
        });
        return { created: true, record: mapContact(created) };
      } catch (error) {
        // Lost a create race with a concurrent webhook delivery for the same sender -
        // the sender exists, so this is not their first contact.
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
        const record = await client.automationContact.findUniqueOrThrow({
          where: {
            workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId },
          },
        });
        return { created: false, record: mapContact(record) };
      }
    },

    async reconcileContacts(workspaceId, candidates: ContactReconcileCandidate[]) {
      // One row per sender: ON CONFLICT DO UPDATE refuses to touch the same
      // row twice in one statement.
      const merged = new Map<string, ContactReconcileCandidate>();
      for (const candidate of candidates) {
        const key = `${candidate.instagramAccountId}:${candidate.igScopedUserId}`;
        const current = merged.get(key);
        merged.set(key, current ? {
          ...current,
          firstSeenAt: candidate.firstSeenAt < current.firstSeenAt ? candidate.firstSeenAt : current.firstSeenAt,
          lastSeenAt: candidate.lastSeenAt > current.lastSeenAt ? candidate.lastSeenAt : current.lastSeenAt,
        } : candidate);
      }
      const rows = [...merged.values()];
      if (rows.length === 0) return 0;
      const iso = (value: string) => new Date(value).toISOString();
      // One statement for the whole backfill. The conflict branch only widens
      // the two dates: unlike touchContact it never reopens a conversation
      // someone closed, and it leaves updatedAt alone. It skips rows whose
      // dates already cover the candidate, so a repeat run writes nothing.
      // xmax = 0 marks the rows this statement inserted.
      const result = await client.$queryRaw<Array<{ inserted: boolean }>>(Prisma.sql`
        INSERT INTO "AutomationContact" (
          "id", "workspaceId", "instagramAccountId", "igScopedUserId", "createdAt", "lastSeenAt", "updatedAt"
        )
        SELECT candidate."id", ${workspaceId}, candidate."instagramAccountId", candidate."igScopedUserId",
               (candidate."firstSeenAt" AT TIME ZONE 'UTC'), (candidate."lastSeenAt" AT TIME ZONE 'UTC'),
               (NOW() AT TIME ZONE 'UTC')
        FROM unnest(
          ${rows.map(() => createId("contact"))}::text[],
          ${rows.map((row) => row.instagramAccountId)}::text[],
          ${rows.map((row) => row.igScopedUserId)}::text[],
          ${rows.map((row) => iso(row.firstSeenAt))}::timestamptz[],
          ${rows.map((row) => iso(row.lastSeenAt))}::timestamptz[]
        ) AS candidate("id", "instagramAccountId", "igScopedUserId", "firstSeenAt", "lastSeenAt")
        ON CONFLICT ("workspaceId", "instagramAccountId", "igScopedUserId") DO UPDATE
          SET "createdAt" = LEAST("AutomationContact"."createdAt", EXCLUDED."createdAt"),
              "lastSeenAt" = GREATEST("AutomationContact"."lastSeenAt", EXCLUDED."lastSeenAt")
          WHERE "AutomationContact"."createdAt" > EXCLUDED."createdAt"
             OR "AutomationContact"."lastSeenAt" < EXCLUDED."lastSeenAt"
        RETURNING (xmax = 0) AS "inserted"
      `);
      return result.filter((row) => row.inserted).length;
    },

    async getContact(workspaceId, instagramAccountId, igScopedUserId) {
      const record = await client.automationContact.findUnique({
        where: {
          workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId },
        },
      });
      return record ? mapContact(record) : null;
    },

    async rememberContactUsernames(workspaceId, entries) {
      await Promise.all(entries.map(({ instagramAccountId, igScopedUserId, username }) => client.automationContact.updateMany({
        where: { workspaceId, instagramAccountId, igScopedUserId, OR: [{ instagramUsername: null }, { instagramUsername: { not: username } }] },
        data: { instagramUsername: username },
      })));
    },

    async getContactsByInstagramIdentities(workspaceId, identities) {
      const unique = [...new Map(identities.map((identity) => [
        `${identity.instagramAccountId}:${identity.igScopedUserId}`,
        identity,
      ])).values()];
      if (unique.length === 0) return [];
      const records = await client.automationContact.findMany({
        where: {
          workspaceId,
          OR: unique.map(({ instagramAccountId, igScopedUserId }) => ({ instagramAccountId, igScopedUserId })),
        },
      });
      return records.map(mapContact);
    },

    async setContactAwaitingEmail(workspaceId, instagramAccountId, igScopedUserId, automationId, atIso) {
      const updated = await client.automationContact.update({
        where: {
          workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId },
        },
        data: {
          state: "AWAITING_EMAIL",
          awaitingAutomationId: automationId,
          awaitingSince: new Date(atIso),
          attempts: 0,
          // Kept after the wait ends, for the automation's "Asked for email" step.
          emailRequestedBy: automationId,
          emailRequestedAt: new Date(atIso),
        },
      });
      return mapContact(updated);
    },

    async captureContactEmail(workspaceId, instagramAccountId, igScopedUserId, email, atIso, automationId) {
      const normalized = email.trim().toLowerCase();
      // Row-locked read-modify-write: score and tags are derived from the
      // current row, so two concurrent captures must not overwrite each other.
      return client.$transaction(async (transaction) => {
        const current = await lockContact(transaction, workspaceId, instagramAccountId, igScopedUserId);
        const updated = await transaction.automationContact.update({
          where: { id: current.id },
          data: {
            email: normalized,
            state: current.state === "AWAITING_EMAIL" ? "AWAITING_EMAIL" : "CAPTURED",
            ...(current.state === "AWAITING_EMAIL" ? {} : {
              awaitingAutomationId: null,
              awaitingSince: null,
            }),
            attempts: 0,
            tags: current.tags.includes("email_captured") ? undefined : { push: "email_captured" },
            score: Math.min(current.score + 10, 9999),
            lastSeenAt: new Date(Math.max(new Date(atIso).getTime(), current.lastSeenAt.getTime())),
            ...(automationId ? {
              emailCapturedBy: automationId,
              emailCapturedAt: new Date(atIso),
              // An address sent before this automation asked counts as asked
              // and answered at once, so its funnel never gains a step.
              ...(current.emailRequestedBy === automationId ? {} : {
                emailRequestedBy: automationId,
                emailRequestedAt: new Date(atIso),
              }),
            } : {}),
          },
        });
        return mapContact(updated);
      });
    },

    async bumpContactEmailAttempt(workspaceId, instagramAccountId, igScopedUserId, atIso) {
      const current = await client.automationContact.findUniqueOrThrow({
        where: {
          workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId },
        },
      });
      const updated = await client.automationContact.update({
        where: { id: current.id },
        data: { attempts: { increment: 1 }, ...(atIso ? { awaitingSince: new Date(atIso) } : {}) },
      });
      return updated.attempts;
    },

    async clearContactAwaitingEmail(workspaceId, instagramAccountId, igScopedUserId) {
      const current = await client.automationContact.findUnique({
        where: {
          workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId },
        },
      });
      if (!current) return;
      await client.automationContact.update({
        where: { id: current.id },
        data: {
          state: current.email ? "CAPTURED" : "NONE",
          awaitingAutomationId: null,
          awaitingSince: null,
          awaitingFields: Prisma.DbNull,
        },
      });
    },

    async beginContactFieldCollection(workspaceId, instagramAccountId, igScopedUserId, remainingFields, automationId, atIso) {
      const updated = await client.automationContact.update({
        where: {
          workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId },
        },
        data: {
          state: "AWAITING_FIELD",
          awaitingAutomationId: automationId,
          awaitingSince: new Date(atIso),
          awaitingFields: remainingFields,
        },
      });
      return mapContact(updated);
    },

    async recordContactFieldAnswer(workspaceId, instagramAccountId, igScopedUserId, fieldId, answer, remainingAfter, atIso) {
      // Compare-and-set under a row lock: two replies processed concurrently
      // (worker concurrency > 1) must not both answer the same question.
      return client.$transaction(async (transaction) => {
        const current = await lockContact(transaction, workspaceId, instagramAccountId, igScopedUserId);
        const outstanding = Array.isArray(current.awaitingFields)
          ? (current.awaitingFields[0] as { id?: unknown } | undefined)?.id
          : undefined;
        if (current.state !== "AWAITING_FIELD" || outstanding !== fieldId) return null;
        const existingFields = (current.fields ?? {}) as Record<string, string>;
        const updated = await transaction.automationContact.update({
          where: { id: current.id },
          data: {
            fields: { ...existingFields, [fieldId]: cutText(answer.trim(), 200) },
            fieldAnswers: rememberAnswer(mapContact(current).fieldAnswers, answeredQuestion(mapContact(current), fieldId, answer, atIso)),
            awaitingFields: remainingAfter,
            state: remainingAfter.length > 0 ? "AWAITING_FIELD" : "CAPTURED",
            ...(remainingAfter.length === 0 ? { awaitingAutomationId: null, awaitingSince: null } : { awaitingSince: new Date(atIso) }),
            lastSeenAt: new Date(Math.max(new Date(atIso).getTime(), current.lastSeenAt.getTime())),
          },
        });
        return mapContact(updated);
      });
    },

    async recordMessagingOptOut({ workspaceId, instagramAccountId, igScopedUserId, source, optedOutAt }) {
      await client.messagingOptOut.createMany({
        data: [{ id: createId("optout"), workspaceId, instagramAccountId, igScopedUserId, source, optedOutAt: new Date(optedOutAt) }],
        skipDuplicates: true,
      });
    },

    async clearMessagingOptOut(workspaceId, instagramAccountId, igScopedUserId) {
      const { count } = await client.messagingOptOut.deleteMany({ where: { workspaceId, instagramAccountId, igScopedUserId } });
      return count > 0;
    },

    async findMessagingOptOut(workspaceId, instagramAccountId, igScopedUserId) {
      const record = await client.messagingOptOut.findFirst({ where: { workspaceId, instagramAccountId, igScopedUserId } });
      if (!record) return null;
      return {
        workspaceId, instagramAccountId, igScopedUserId,
        source: record.source === "contact_deleted" ? "contact_deleted" : "stop",
        optedOutAt: record.optedOutAt.toISOString(),
      };
    },

    async suppressContact(workspaceId, instagramAccountId, igScopedUserId, atIso) {
      // Apart from the contact, which may be deleted one day, and before it: a
      // retry looks at the contact to see whether this was done.
      await this.recordMessagingOptOut({ workspaceId, instagramAccountId, igScopedUserId, source: "stop", optedOutAt: atIso });
      const at = new Date(atIso);
      await client.messagingOptOut.updateMany({ where: { workspaceId, instagramAccountId, igScopedUserId, optedOutAt: { lt: at } }, data: { optedOutAt: at } });
      const current = await client.automationContact.findUnique({
        where: {
          workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId },
        },
      });
      if (!current) return null;
      const updated = await client.automationContact.update({
        where: { id: current.id },
        data: {
          suppressedAt: current.suppressedAt && current.suppressedAt > at ? current.suppressedAt : at,
          state: current.email ? "CAPTURED" : "NONE",
          awaitingAutomationId: null,
          awaitingSince: null,
          awaitingFields: Prisma.DbNull,
          tags: current.tags.includes("opted_out") ? undefined : { push: "opted_out" },
          lastSeenAt: new Date(Math.max(at.getTime(), current.lastSeenAt.getTime())),
        },
      });
      await client.sequenceEnrollment.updateMany({
        where: { contactId: current.id, state: "ACTIVE" },
        data: { state: "CANCELLED" },
      });
      return mapContact(updated);
    },

    async hasFinishedLeadForm({ workspaceId, automationId, instagramAccountId, igScopedUserId, leadKeys, beforeIso }) {
      const createdAt = { lt: new Date(beforeIso) };
      const [lead, closing] = await Promise.all([
        leadKeys.length > 0
          ? client.outboundDelivery.findFirst({ where: { deliveryKey: { in: leadKeys }, workspaceId, createdAt }, select: { id: true } })
          : null,
        client.outboundDelivery.findFirst({
          where: {
            workspaceId,
            instagramAccountId,
            recipientId: igScopedUserId,
            createdAt,
            automationId,
            kind: "EMAIL_CAPTURE",
            state: { in: ["SENT", "CLAIMED", "UNKNOWN"] },
            OR: LEAD_FORM_CLOSINGS.map((closing) => ({ deliveryKey: { endsWith: closing } })),
          },
          select: { id: true },
        }),
      ]);
      return Boolean(lead ?? closing);
    },

    async liftOptOut(workspaceId, instagramAccountId, igScopedUserId, atIso) {
      const person = { workspaceId, instagramAccountId, igScopedUserId };
      const [contacts, remembered] = await client.$transaction([
        client.$executeRaw(Prisma.sql`
          UPDATE "AutomationContact"
          SET "suppressedAt" = NULL, "tags" = array_remove("tags", 'opted_out'), "updatedAt" = (NOW() AT TIME ZONE 'UTC')
          WHERE ${contactKeySql(workspaceId, instagramAccountId, igScopedUserId)}
            AND "suppressedAt" < (${atIso}::timestamptz AT TIME ZONE 'UTC')
        `),
        client.messagingOptOut.deleteMany({ where: { ...person, optedOutAt: { lt: new Date(atIso) } } }),
      ]);
      return contacts + remembered.count > 0;
    },

    async listCaptureQuestions(workspaceId, automationIds) {
      return client.$queryRaw<CaptureQuestion[]>(captureQuestionsSql(workspaceId, automationIds));
    },

    async listAnswerShapes(workspaceId) {
      return readAnswerShapes(await client.$queryRaw<AnswerShapeRow[]>(answerShapesSql(workspaceId)));
    },

    async countCapturedContacts(workspaceId) {
      return client.automationContact.count({
        where: { workspaceId, state: { in: CAPTURED_STATES }, email: { not: null } },
      });
    },

    async countEmailCaptureFunnel(workspaceId, automationId, sinceIso) {
      const since = new Date(sinceIso);
      const [asked, captured] = await Promise.all([
        client.automationContact.count({ where: { workspaceId, emailRequestedBy: automationId, emailRequestedAt: { gte: since } } }),
        client.automationContact.count({ where: { workspaceId, emailCapturedBy: automationId, emailCapturedAt: { gte: since } } }),
      ]);
      return { asked, captured };
    },

    async listCapturedContacts(workspaceId, limit): Promise<CapturedContactSummary[]> {
      const records = await client.automationContact.findMany({
        where: { workspaceId, state: { in: CAPTURED_STATES }, email: { not: null } },
        orderBy: [{ lastSeenAt: "desc" }, { id: "asc" }],
        take: limit,
      });
      return records.map((record) => ({
        id: record.id,
        email: record.email!,
        instagramAccountId: record.instagramAccountId,
        // updatedAt moves on every later edit; it is only the fallback for
        // addresses captured before emailCapturedAt existed.
        capturedAt: (record.emailCapturedAt ?? record.updatedAt).toISOString(),
      }));
    },

    async countSuppressedContacts(workspaceId) {
      return client.automationContact.count({ where: { workspaceId, suppressedAt: { not: null } } });
    },

    async getContactById(workspaceId, contactId) {
      const record = await client.automationContact.findFirst({ where: { id: contactId, workspaceId } });
      return record ? mapContact(record) : null;
    },

    async setContactTags(workspaceId, instagramAccountId, igScopedUserId, tags) {
      // Manual tags replace previous manual tags; automatic labels always survive.
      const [updated] = await client.$queryRaw<Parameters<typeof mapContact>[0][]>(Prisma.sql`
        UPDATE "AutomationContact" SET ${Prisma.join(contactChangesSql({ tags: { replace: tags } }))}
        WHERE ${contactKeySql(workspaceId, instagramAccountId, igScopedUserId)}
        RETURNING ${allColumns(Prisma.AutomationContactScalarFieldEnum)}
      `);
      return updated ? mapContact(updated) : null;
    },

    async addContactTags(workspaceId, instagramAccountId, igScopedUserId, tags) {
      const add = addTagsSql(tags);
      const [updated] = await client.$queryRaw<Parameters<typeof mapContact>[0][]>(Prisma.sql`
        UPDATE "AutomationContact" SET ${add.set}
        WHERE ${contactKeySql(workspaceId, instagramAccountId, igScopedUserId)} AND ${add.where}
        RETURNING ${allColumns(Prisma.AutomationContactScalarFieldEnum)}
      `);
      // Nothing new to add, or nobody to add it to.
      return updated ? mapContact(updated) : this.getContact(workspaceId, instagramAccountId, igScopedUserId);
    },

    async bumpContactScore(workspaceId, instagramAccountId, igScopedUserId, delta) {
      const [updated] = await client.$queryRaw<{ score: number }[]>(Prisma.sql`
        UPDATE "AutomationContact" SET ${bumpScoreSql(delta)}
        WHERE ${contactKeySql(workspaceId, instagramAccountId, igScopedUserId)}
        RETURNING "score"
      `);
      return updated ? updated.score : -1;
    },

    async getContactTimeline(workspaceId, contactId, limit): Promise<ContactTimelineEntry[]> {
      const contact = await client.automationContact.findFirst({ where: { id: contactId, workspaceId } });
      if (!contact) return [];
      const [participants, enrollments] = await Promise.all([
        client.automationParticipant.findMany({
          where: {
            workspaceId,
            instagramAccountId: contact.instagramAccountId,
            igScopedUserId: contact.igScopedUserId,
          },
          orderBy: [{ createdAt: "desc" }],
          take: limit,
          select: { id: true, state: true, matchedKeyword: true, createdAt: true },
        }),
        client.sequenceEnrollment.findMany({
          where: { workspaceId, contactId: contact.id },
          orderBy: [{ enrolledAt: "desc" }],
          take: limit,
          include: { sequence: { select: { name: true } } },
        }),
      ]);
      const entries: ContactTimelineEntry[] = participants.map((participant) => ({
        id: `participant:${participant.id}`,
        kind: "interaction" as const,
        at: participant.createdAt.toISOString(),
        label: participant.state === "LINK_SENT" ? "Campaign delivery sent" : "Campaign interaction",
        detail: participant.matchedKeyword ? `keyword "${participant.matchedKeyword}"` : participant.state,
      }));
      for (const enrollment of enrollments) {
        entries.push({
          id: `enrollment:${enrollment.id}`,
          kind: "sequence",
          at: enrollment.enrolledAt.toISOString(),
          label: "Sequence enrollment",
          detail: enrollment.sequence?.name ?? enrollment.sequenceId,
        });
      }
      if (contact.email) {
        entries.push({ id: "milestone:email", kind: "email_captured", at: (contact.emailCapturedAt ?? contact.updatedAt).toISOString(), label: "Email captured", detail: contact.email });
      }
      if (contact.suppressedAt) {
        entries.push({ id: "milestone:optout", kind: "opted_out", at: contact.suppressedAt.toISOString(), label: "Opted out" });
      }
      return entries.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
    },

    async updateContactProfile(workspaceId, contactId, patch, base) {
      const changes = contactChangesSql(patch);
      if (!changes.length) return this.getContactById(workspaceId, contactId);
      const [updated] = await client.$queryRaw<Parameters<typeof mapContact>[0][]>(Prisma.sql`
        UPDATE "AutomationContact" SET ${Prisma.join(changes)}
        WHERE "id" = ${contactId} AND "workspaceId" = ${workspaceId} ${contactBaseSql(patch, base)}
        RETURNING ${allColumns(Prisma.AutomationContactScalarFieldEnum)}
      `);
      return updated ? mapContact(updated) : null;
    },

    async countContactsByLeadStatus(workspaceId, search, filter) {
      const only = [...(search?.text.trim() ? [contactSearchSql(search)] : []), ...contactFilterSql(filter)];
      if (only.length) {
        const matched = await client.$queryRaw<{ leadStatus: LeadStatus; count: bigint | number }[]>(Prisma.sql`
          SELECT c."leadStatus" AS "leadStatus", COUNT(*) AS "count"
          FROM "AutomationContact" c
          WHERE c."workspaceId" = ${workspaceId} AND ${Prisma.join(only, " AND ")}
          GROUP BY c."leadStatus"
        `);
        const counts: Record<LeadStatus, number> = { NEW: 0, ENGAGED: 0, QUALIFIED: 0, CUSTOMER: 0 };
        for (const row of matched) counts[row.leadStatus] = Number(row.count);
        return counts;
      }
      const rows = await client.automationContact.groupBy({
        by: ["leadStatus"],
        where: { workspaceId },
        _count: { _all: true },
      });
      const counts: Record<LeadStatus, number> = { NEW: 0, ENGAGED: 0, QUALIFIED: 0, CUSTOMER: 0 };
      for (const row of rows) counts[row.leadStatus] = row._count._all;
      return counts;
    },

    async listContactsByLeadStatus(workspaceId, options) {
      const after = options.after;
      const only = [...(options.search?.text.trim() ? [contactSearchSql(options.search)] : []), ...contactFilterSql(options.filter)];
      if (only.length) {
        // Tags are a text[] and need a substring match per element, which
        // Prisma's filters cannot express - so the search is one raw query,
        // workspace-scoped and with every value bound as a parameter.
        const conditions: Prisma.Sql[] = [Prisma.sql`c."workspaceId" = ${workspaceId}`, ...only];
        if (options.leadStatus) conditions.push(Prisma.sql`c."leadStatus" = CAST(${options.leadStatus} AS "LeadStatus")`);
        if (after) {
          // In UTC like the column, whatever the database's own time zone is.
          const at = Prisma.sql`(${new Date(after.lastSeenAt).toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
          conditions.push(Prisma.sql`(c."lastSeenAt" < ${at} OR (c."lastSeenAt" = ${at} AND c."id" > ${after.id}))`);
        }
        const rows = await client.$queryRaw<Parameters<typeof mapContact>[0][]>(Prisma.sql`
          SELECT ${allColumns(Prisma.AutomationContactScalarFieldEnum, "c")} FROM "AutomationContact" c
          WHERE ${Prisma.join(conditions, " AND ")}
          ORDER BY c."lastSeenAt" DESC, c."id" ASC
          LIMIT ${options.limit} OFFSET ${!after && options.offset ? options.offset : 0}
        `);
        return rows.map(mapContact);
      }
      const records = await client.automationContact.findMany({
        where: {
          workspaceId,
          ...(options.leadStatus ? { leadStatus: options.leadStatus } : {}),
          ...(after ? { OR: [
            { lastSeenAt: { lt: new Date(after.lastSeenAt) } },
            { lastSeenAt: new Date(after.lastSeenAt), id: { gt: after.id } },
          ] } : {}),
        },
        orderBy: [{ lastSeenAt: "desc" }, { id: "asc" }],
        take: options.limit,
        ...(!after && options.offset ? { skip: options.offset } : {}),
      });
      return records.map(mapContact);
    },

    async listInboxContacts(workspaceId, query) {
      const cursor = query.cursor ? decodeInboxCursor(query.cursor, "contacts") : undefined;
      let cursorUnread = false;
      if (cursor && query.sort === "unread" && cursor.unread !== undefined) {
        // The boundary's unread flag travels in the cursor: re-reading it
        // would shift the boundary once someone opens that conversation.
        cursorUnread = cursor.unread;
      } else if (cursor && query.sort === "unread") {
        // Cursors issued before the flag was encoded.
        const cursorContact = await client.automationContact.findFirst({
          where: { id: cursor.id, workspaceId },
          select: { lastInboundAt: true, inboxLastReadAt: true },
        });
        const latestAt = cursorContact?.lastInboundAt;
        cursorUnread = Boolean(latestAt && (!cursorContact.inboxLastReadAt || latestAt > cursorContact.inboxLastReadAt));
      }
      // lastInboundAt/lastInboundPreview are maintained by database triggers
      // (migration 20260927140000_contact_last_inbound), so the list is a plain
      // indexed scan of AutomationContact.
      const unreadSql = Prisma.sql`(c."lastInboundAt" IS NOT NULL AND (c."inboxLastReadAt" IS NULL OR c."lastInboundAt" > c."inboxLastReadAt"))`;
      const activitySql = Prisma.sql`c."lastInboundAt"`;
      const conditions: Prisma.Sql[] = [
        Prisma.sql`c."workspaceId" = ${workspaceId}`,
        query.contactId ? Prisma.sql`c."id" = ${query.contactId}` : Prisma.sql`c."lastInboundAt" IS NOT NULL`,
      ];
      if (query.accountId) conditions.push(Prisma.sql`c."instagramAccountId" = ${query.accountId}`);
      if (query.status) conditions.push(Prisma.sql`c."inboxStatus" = ${query.status}`);
      if (query.unread !== undefined) conditions.push(query.unread ? unreadSql : Prisma.sql`NOT ${unreadSql}`);
      if (query.assignment === "mine") conditions.push(Prisma.sql`c."assigneeUserId" = ${query.currentUserId ?? ""}`);
      if (query.assignment === "unassigned") conditions.push(Prisma.sql`c."assigneeUserId" IS NULL`);
      if (query.favorite !== undefined) conditions.push(Prisma.sql`c."inboxFavorite" = ${query.favorite}`);
      if (query.label) conditions.push(Prisma.sql`${query.label.toLowerCase()} = ANY(c."tags")`);
      if (query.reminder === "due") conditions.push(Prisma.sql`c."inboxReminderAt" IS NOT NULL AND c."inboxReminderAt" <= ${new Date(query.now)}`);
      if (query.reminder === "scheduled") conditions.push(Prisma.sql`c."inboxReminderAt" > ${new Date(query.now)}`);
      const search = inboxSearchTerms(query.query);
      if (search) {
        conditions.push(Prisma.sql`(
          COALESCE(c."lastInboundPreview", '') ILIKE ${containsPattern(search.text)}
          OR c."igScopedUserId" ILIKE ${containsPattern(search.name)}
          OR ${contactSearchSql({ text: search.name })}
        )`);
      }
      if (cursor) {
        const at = new Date(cursor.at);
        const chronological = query.sort === "oldest"
          ? Prisma.sql`(${activitySql} > ${at} OR (${activitySql} = ${at} AND c."id" > ${cursor.id}))`
          : Prisma.sql`(${activitySql} < ${at} OR (${activitySql} = ${at} AND c."id" < ${cursor.id}))`;
        conditions.push(query.sort === "unread"
          ? Prisma.sql`(${unreadSql} < ${cursorUnread} OR (${unreadSql} = ${cursorUnread} AND ${chronological}))`
          : chronological);
      }
      const order = query.sort === "oldest"
        ? Prisma.sql`${activitySql} ASC, c."id" ASC`
        : query.sort === "unread"
          ? Prisma.sql`${unreadSql} DESC, ${activitySql} DESC, c."id" DESC`
          : Prisma.sql`${activitySql} DESC, c."id" DESC`;
      type RawRow = Parameters<typeof mapContact>[0] & {
        latestInboundAt: Date | null;
        preview: string | null;
        unread: boolean;
        lastMessageDirection: string | null;
        unanswered: boolean | null;
      };
      const rows = await client.$queryRaw<RawRow[]>(Prisma.sql`
        SELECT ${allColumns(Prisma.AutomationContactScalarFieldEnum, "c")},
          c."lastInboundAt" AS "latestInboundAt",
          c."lastInboundPreview" AS "preview",
          ${unreadSql} AS "unread",
          CASE WHEN c."lastMessageDirection" = 'OUTBOUND' THEN (
            SELECT BOOL_AND(NOT ${ANSWERS_THE_CHAT})
            FROM "OutboundDelivery" d
            LEFT JOIN "Automation" a ON a."id" = d."automationId"
            WHERE d."workspaceId" = c."workspaceId"
              AND d."instagramAccountId" = c."instagramAccountId"
              AND d."recipientId" = c."igScopedUserId"
              -- The index goes by createdAt. Nothing waits longer than this to go out.
              AND d."createdAt" >= c."lastInboundAt" - INTERVAL '7 days'
              AND d."state" = 'SENT'
              AND d."kind" NOT IN ('LEAD_EMAIL', 'LEAD_WEBHOOK')
              AND COALESCE(d."sentAt", d."updatedAt") >= c."lastInboundAt"
          ) END AS "unanswered"
        FROM "AutomationContact" c
        WHERE ${Prisma.join(conditions, " AND ")}
        ORDER BY ${order}
        LIMIT ${query.limit + 1}
      `);
      const hasMore = rows.length > query.limit;
      const visible = rows.slice(0, query.limit).map((row): InboxContactRow => ({
        record: mapContact(row),
        preview: row.preview ?? "No messages yet",
        ...(row.latestInboundAt ? { latestInboundAt: row.latestInboundAt.toISOString() } : {}),
        unread: row.unread,
        // Kept by database triggers (20261012130000_contact_last_message_direction).
        ...(row.lastMessageDirection === "INBOUND" || row.lastMessageDirection === "OUTBOUND"
          ? { lastMessageDirection: row.unanswered ? "INBOUND" as const : row.lastMessageDirection }
          : {}),
      }));
      const last = visible.at(-1);
      return {
        rows: visible,
        ...(hasMore && last ? { nextCursor: encodeInboxCursor({
          kind: "contacts",
          at: last.latestInboundAt ?? last.record.lastSeenAt,
          id: last.record.id,
          ...(query.sort === "unread" ? { unread: last.unread } : {}),
        }) } : {}),
      };
    },

    async updateInboxState(workspaceId, contactId, patch) {
      const current = await client.automationContact.findFirst({ where: { id: contactId, workspaceId } });
      if (!current) return null;
      const data: Prisma.AutomationContactUncheckedUpdateInput = {};
      if (patch.action === "mark_read") data.inboxLastReadAt = new Date(patch.readAt);
      if (patch.action === "set_status") data.inboxStatus = patch.status;
      if (patch.action === "set_favorite") data.inboxFavorite = patch.favorite;
      if (patch.action === "set_reminder") data.inboxReminderAt = patch.reminderAt ? new Date(patch.reminderAt) : null;
      if (patch.action === "set_assignment") data.assigneeUserId = patch.assigneeUserId;
      const updated = await client.automationContact.update({ where: { id: current.id }, data });
      return mapContact(updated);
    },

    async recordAssignmentNotice({ workspaceId, contactId, userId, byUserId, reason, atIso }) {
      const notice = { byUserId: byUserId ?? null, reason: reason ?? null, createdAt: new Date(atIso), seenAt: null };
      await client.assignmentNotice.upsert({
        where: { contactId_userId: { contactId, userId } },
        create: { id: createId("assigned"), workspaceId, contactId, userId, ...notice },
        update: notice,
      });
    },

    async listAssignmentNotices(workspaceId, userId, limit) {
      const records = await client.assignmentNotice.findMany({
        // A chat that went to somebody else since is no longer theirs to open.
        where: { workspaceId, userId, seenAt: null, contact: { assigneeUserId: userId } },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        take: limit,
        include: { contact: { select: { instagramUsername: true } } },
      });
      return records.map((record) => ({
        contactId: record.contactId,
        username: record.contact.instagramUsername ?? undefined,
        byUserId: record.byUserId ?? undefined,
        reason: record.reason ?? undefined,
        createdAt: record.createdAt.toISOString(),
      }));
    },

    async markAssignmentNoticeSeen(workspaceId, contactId, userId, atIso) {
      await client.assignmentNotice.updateMany({ where: { workspaceId, contactId, userId, seenAt: null }, data: { seenAt: new Date(atIso) } });
    },

    async countParticipantsByVariant(workspaceId, automationId, message) {
      if (message === "delivery") {
        const rows = await client.automationParticipant.groupBy({
          by: ["deliveryVariantLabel"],
          where: { workspaceId, automationId, finalDeliveryStatus: "SENT", deliveryVariantLabel: { not: null } },
          _count: { _all: true, deliveryClickedAt: true },
        });
        const got = rows.map((row) => ({ variantLabel: row.deliveryVariantLabel, count: row._count._all }));
        return tallyVariantPerformance({
          participants: got,
          delivered: got,
          clicked: rows.map((row) => ({ variantLabel: row.deliveryVariantLabel, count: row._count.deliveryClickedAt })),
        });
      }
      const groupByVariant = (where: Record<string, unknown>) =>
        client.automationParticipant.groupBy({
          by: ["variantLabel"],
          where: { workspaceId, automationId, openingStatus: "SENT", ...where },
          _count: { _all: true },
        });
      const [rows, deliveredRows, clickedRows] = await Promise.all([
        groupByVariant({}),
        groupByVariant({ finalDeliveryStatus: "SENT" }),
        groupByVariant({ deliveryClickedAt: { not: null } }),
      ]);
      // NULL and 'A' are distinct groups here; tallyVariantPerformance folds
      // them together before summing, which the old inline mapping did not.
      const toCounts = (grouped: typeof rows) =>
        grouped.map((row) => ({ variantLabel: row.variantLabel, count: row._count._all }));
      return tallyVariantPerformance({
        participants: toCounts(rows),
        delivered: toCounts(deliveredRows),
        clicked: toCounts(clickedRows),
      });
    },

    async recordWebhookEvent(workspaceId, input) {
      try {
        // Denormalize the actor columns the inbox indexes on. Only string
        // values are copied (Facebook comment events carry pageId/senderId
        // instead and stay NULL, which no inbox query filters on).
        const accountId = typeof input.payload.accountId === "string" ? input.payload.accountId : null;
        const recipientId = typeof input.payload.recipientId === "string" ? input.payload.recipientId : null;
        await client.webhookEvent.create({
          data: {
            id: createId("wevent"),
            workspaceId,
            providerEventId: input.providerEventId,
            eventType: input.eventType,
            accountId,
            recipientId,
            receivedAt: new Date(input.receivedAt),
            payload: input.payload as Prisma.InputJsonValue,
          },
        });
      } catch (error) {
        // Unique (workspaceId, providerEventId) replays are expected and harmless.
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
      }
    },

    // What accounts receive, take back and answer in the Instagram app.
    ...createConversationStore(client, mapContact),

    async markWebhookEventProcessed(workspaceId, providerEventId, atIso) {
      // Raw for the same reason as completeOutboundDelivery: one round trip.
      await client.$executeRaw(Prisma.sql`
        UPDATE "WebhookEvent"
        SET "processedAt" = (${new Date(atIso).toISOString()}::timestamptz AT TIME ZONE 'UTC')
        WHERE "workspaceId" = ${workspaceId} AND "providerEventId" = ${providerEventId}
      `);
    },

    async findWebhookEvent(workspaceId, providerEventId) {
      const record = await client.webhookEvent.findUnique({ where: { workspaceId_providerEventId: { workspaceId, providerEventId } } });
      return record ? mapWebhookEvent(record) : null;
    },

    async listRecentWebhookEvents(workspaceId, limit, eventType) {
      const records = await client.webhookEvent.findMany({
        where: { workspaceId, ...(eventType ? { eventType } : {}) },
        orderBy: [{ receivedAt: "desc" }, { id: "asc" }],
        take: limit,
      });
      return records.map(mapWebhookEvent);
    },

    async listInboundEventsForRecipient(workspaceId, instagramAccountId, recipientId, options) {
      const cursor = options.cursor ? decodeInboxCursor(options.cursor, "messages") : undefined;
      const records = await client.webhookEvent.findMany({
        where: {
          workspaceId,
          eventType: { in: ["message.received", "quick_reply.received", "postback.received", "story_mention.received"] },
          accountId: instagramAccountId,
          recipientId,
          // Cross-source `~` cursors have no wevent id - keep all rows at the
          // boundary timestamp instead of applying an id tie-break.
          ...(cursor ? { OR: [
            { receivedAt: { lt: new Date(cursor.at) } },
            ...(cursor.id.startsWith("wevent_")
              ? [{ receivedAt: new Date(cursor.at), id: { lt: cursor.id } }]
              : [{ receivedAt: new Date(cursor.at) }]),
          ] } : {}),
        },
        orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
        take: options.limit + 1,
      });
      const hasMore = records.length > options.limit;
      const visible = records.slice(0, options.limit).map((record) => ({
        id: record.id,
        providerEventId: record.providerEventId,
        eventType: record.eventType,
        receivedAt: record.receivedAt.toISOString(),
        ...(record.processedAt ? { processedAt: record.processedAt.toISOString() } : {}),
        payload: record.payload as Record<string, unknown>,
      }));
      const last = visible.at(-1);
      return { records: visible, ...(hasMore && last ? { nextCursor: encodeInboxCursor({ kind: "messages", at: last.receivedAt, id: last.id }) } : {}) };
    },

    async listWebhookEventsPage(workspaceId, options) {
      const cursor = options.cursor ? decodeInboxCursor(options.cursor, "activity") : undefined;
      const records = await client.webhookEvent.findMany({
        where: {
          workspaceId,
          ...(options.eventType ? { eventType: options.eventType } : {}),
          ...(cursor ? { OR: [
            { receivedAt: { lt: new Date(cursor.at) } },
            { receivedAt: new Date(cursor.at), id: { lt: cursor.id } },
          ] } : {}),
        },
        orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
        take: options.limit + 1,
      });
      const hasMore = records.length > options.limit;
      const visible = records.slice(0, options.limit).map((record) => ({
        id: record.id,
        providerEventId: record.providerEventId,
        eventType: record.eventType,
        receivedAt: record.receivedAt.toISOString(),
        ...(record.processedAt ? { processedAt: record.processedAt.toISOString() } : {}),
        payload: record.payload as Record<string, unknown>,
      }));
      const last = visible.at(-1);
      return { records: visible, ...(hasMore && last ? { nextCursor: encodeInboxCursor({ kind: "activity", at: last.receivedAt, id: last.id }) } : {}) };
    },

    async deleteOldWebhookEvents(before) {
      const cutoff = new Date(before);
      // Deleted in bounded id batches: one unbounded DELETE over 90 days of
      // events held locks and generated WAL for the whole table at once.
      let deleted = 0;
      for (;;) {
        const batch = await client.webhookEvent.findMany({
          where: { receivedAt: { lt: cutoff } },
          select: { id: true },
          take: SWEEP_BATCH_SIZE,
        });
        if (batch.length === 0) break;
        const result = await client.webhookEvent.deleteMany({
          where: { id: { in: batch.map((row) => row.id) }, receivedAt: { lt: cutoff } },
        });
        deleted += result.count;
        if (batch.length < SWEEP_BATCH_SIZE) break;
      }
      // A contact whose latest message is older than the cutoff has no messages
      // left, so it leaves the inbox exactly as it did when the list was
      // computed from WebhookEvent.
      for (;;) {
        const batch = await client.automationContact.findMany({
          where: { lastInboundAt: { lt: cutoff } },
          select: { id: true },
          take: SWEEP_BATCH_SIZE,
        });
        if (batch.length === 0) break;
        await client.automationContact.updateMany({
          where: { id: { in: batch.map((row) => row.id) }, lastInboundAt: { lt: cutoff } },
          data: { lastInboundAt: null, lastInboundPreview: null },
        });
        if (batch.length < SWEEP_BATCH_SIZE) break;
      }
      return deleted;
    },

    async reconcileContactLastInbound(since) {
      // The runner records an event and creates its contact concurrently. The
      // database triggers cover either order once both have committed, but two
      // transactions committing at the same moment can each miss the other's
      // row. This sweep re-applies recent events to close that window.
      return client.$executeRaw(Prisma.sql`
        UPDATE "AutomationContact" c
        SET "lastInboundAt" = e."receivedAt",
            "lastInboundPreview" = public.linkar_inbound_preview(e."payload", e."eventType"),
            "lastMessageDirection" = CASE
              WHEN c."lastOutboundAt" IS NOT NULL AND c."lastOutboundAt" > e."receivedAt" THEN 'OUTBOUND'
              ELSE 'INBOUND'
            END
        FROM (
          SELECT DISTINCT ON (w."workspaceId", w."accountId", w."recipientId")
            w."workspaceId", w."accountId", w."recipientId", w."receivedAt", w."payload", w."eventType"
          FROM "WebhookEvent" w
          WHERE w."receivedAt" >= ${new Date(since)}
            AND w."eventType" IN ('message.received', 'quick_reply.received', 'postback.received', 'story_mention.received')
            AND w."accountId" IS NOT NULL
            AND w."recipientId" IS NOT NULL
          ORDER BY w."workspaceId", w."accountId", w."recipientId", w."receivedAt" DESC, w."id" DESC
        ) e
        WHERE c."workspaceId" = e."workspaceId"
          AND c."instagramAccountId" = e."accountId"
          AND c."igScopedUserId" = e."recipientId"
          AND (c."lastInboundAt" IS NULL OR c."lastInboundAt" < e."receivedAt")
      `);
    },

    async recordHelpSearch(workspaceId, input) {
      const record = await client.helpSearchEvent.create({
        data: {
          id: createId("help_search"),
          workspaceId,
          query: normalizeHelpQuery(input.query),
          resultCount: Math.max(0, Math.trunc(input.resultCount)),
          createdAt: new Date(input.createdAt),
        },
      });
      return { ...record, createdAt: record.createdAt.toISOString() };
    },

    async listHelpSearches(workspaceId, limit) {
      const records = await client.helpSearchEvent.findMany({
        where: { workspaceId },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        take: limit,
      });
      return records.map((record) => ({ ...record, createdAt: record.createdAt.toISOString() }));
    },

    async recordHelpFeedback(workspaceId, input) {
      const record = await client.helpArticleFeedback.create({
        data: {
          id: createId("help_feedback"),
          workspaceId,
          articleKey: input.articleKey.trim().slice(0, 160),
          helpful: input.helpful,
          createdAt: new Date(input.createdAt),
        },
      });
      return { ...record, createdAt: record.createdAt.toISOString() };
    },

    async listHelpFeedback(workspaceId, limit) {
      const records = await client.helpArticleFeedback.findMany({
        where: { workspaceId },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        take: limit,
      });
      return records.map((record) => ({ ...record, createdAt: record.createdAt.toISOString() }));
    },

    async deleteContactsByWorkspaceIds(workspaceIds) {
      if (workspaceIds.length === 0) return 0;
      const result = await client.automationContact.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      return result.count;
    },

    async deleteAutomation(workspaceId, id) {
      // Links in messages already delivered keep forwarding: the last saved
      // version says where to (delivered-link.ts). A version saved by an edit
      // at this very moment says the same, so that clash is no reason to stop.
      await this.snapshotAutomation(workspaceId, id, "deleted").catch(() => null);
      const result = await client.automation.deleteMany({ where: { workspaceId, id } });
      return result.count > 0;
    },

    async snapshotAutomation(workspaceId, id, snapshotBy) {
      const current = await client.automation.findFirst({ where: { id, workspaceId } });
      if (!current) return null;
      const aggregate = await client.automationVersion.aggregate({
        where: { automationId: id },
        _max: { version: true },
      });
      const nextNumber = (aggregate._max.version ?? 0) + 1;
      const created = await client.automationVersion.create({
        data: {
          id: createId("autover"),
          automationId: id,
          workspaceId,
          version: nextNumber,
          name: current.name,
          definition: current.definition as Prisma.InputJsonValue,
          // Capture activation-time state so a restore is exact.
          status: current.status,
          priority: current.priority,
          provider: current.provider,
          ...(current.activatedAt ? { activatedAt: current.activatedAt } : {}),
          ...(current.boundMediaId ? { boundMediaId: current.boundMediaId } : {}),
          ...(current.instagramAccountId ? { instagramAccountId: current.instagramAccountId } : {}),
          ...(current.facebookPageId ? { facebookPageId: current.facebookPageId } : {}),
          ...(snapshotBy ? { snapshotBy } : {}),
        },
      });
      return mapAutomationVersion(created);
    },

    async listAutomationVersions(workspaceId, automationId, limit, beforeVersion) {
      const records = await client.automationVersion.findMany({
        where: { automationId, workspaceId, ...(beforeVersion === undefined ? {} : { version: { lt: beforeVersion } }) },
        orderBy: [{ version: "desc" }, { id: "asc" }],
        take: limit,
      });
      return records.map(mapAutomationVersion);
    },

    async getAutomationVersion(workspaceId, automationId, versionId) {
      const record = await client.automationVersion.findFirst({
        where: { id: versionId, automationId, workspaceId },
      });
      return record ? mapAutomationVersion(record) : null;
    },

    async restoreAutomationVersion(workspaceId, automationId, versionId, restoredBy, options) {
      const activeLimit = options?.activeLimit;
      // One Serializable transaction: the pre-restore snapshot, its version
      // number and the overwrite either all land or none do, and a concurrent
      // edit or restore forces a retry instead of interleaving.
      const updated = await withSerializationRetry(() => client.$transaction(async (transaction) => {
        if (activeLimit !== undefined) await lockPlanCounts(transaction, workspaceId);
        const current = await transaction.automation.findFirst({ where: { id: automationId, workspaceId } });
        if (!current) return null;
        const target = await transaction.automationVersion.findFirst({
          where: { id: versionId, automationId, workspaceId },
        });
        if (!target) return null;
        if (activeLimit !== undefined) await assertAutomationMayRun(transaction, workspaceId, current, target, activeLimit);
        // Capture the pre-restore state so the history remains append-only.
        const aggregate = await transaction.automationVersion.aggregate({
          where: { automationId },
          _max: { version: true },
        });
        const nextNumber = (aggregate._max.version ?? 0) + 1;
        await transaction.automationVersion.create({
          data: {
            id: createId("autover"),
            automationId,
            workspaceId,
            version: nextNumber,
            name: current.name,
            definition: current.definition as Prisma.InputJsonValue,
            status: current.status,
            priority: current.priority,
            provider: current.provider,
            ...(current.activatedAt ? { activatedAt: current.activatedAt } : {}),
            ...(current.boundMediaId ? { boundMediaId: current.boundMediaId } : {}),
            ...(current.instagramAccountId ? { instagramAccountId: current.instagramAccountId } : {}),
            ...(current.facebookPageId ? { facebookPageId: current.facebookPageId } : {}),
            snapshotBy: restoredBy ?? "restore",
          },
        });
        // Restore the full state, not just name + definition. Without
        // status/activatedAt/boundMediaId the restored automation would
        // behave like a freshly-edited DRAFT and silently miss its
        // next-media binding (the publishedAt > activatedAt resolver would
        // pass against an old activatedAt or a missing boundMediaId).
        // provider travels with the pins so a restore can never leave a
        // FACEBOOK automation pinned to an Instagram account or vice versa.
        return transaction.automation.update({
          where: { id: automationId },
          data: {
            name: target.name,
            definition: target.definition as Prisma.InputJsonValue,
            version: { increment: 1 },
            provider: resolveSnapshotProvider(mapAutomationVersion(target), current.provider),
            status: target.status,
            // Why it is paused belongs to now, not to the version that comes back.
            ...(target.status === "PAUSED" && current.status === "PAUSED" ? {} : pauseColumnsFor(target.status, undefined, new Date())),
            priority: target.priority,
            ...(target.activatedAt ? { activatedAt: target.activatedAt } : { activatedAt: null }),
            ...(target.boundMediaId ? { boundMediaId: target.boundMediaId } : { boundMediaId: null }),
            ...(target.instagramAccountId ? { instagramAccountId: target.instagramAccountId } : { instagramAccountId: null }),
            ...(target.facebookPageId ? { facebookPageId: target.facebookPageId } : { facebookPageId: null }),
          },
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), activeLimit === undefined ? undefined : SWITCH_ON_RETRIES);
      return updated ? mapAutomation(updated) : null;
    },

    async createSequence(workspaceId, input, options) {
      const created = await createWithinLimit(client, {
        workspaceId, capability: "sequences", limit: options?.limit, count: (transaction) => transaction.automationSequence.count({ where: { workspaceId } }),
      }, (writer) => writer.automationSequence.create({
        data: {
          id: createId("sequence"),
          workspaceId,
          name: input.name.trim(),
          status: input.status,
          steps: input.steps,
          ...(input.sourceAutomationId ? { sourceAutomationId: input.sourceAutomationId } : {}),
        },
      }));
      return mapSequenceRow(created);
    },

    async getSequence(workspaceId, id) {
      const record = await client.automationSequence.findFirst({ where: { workspaceId, id } });
      if (!record) return null;
      return mapSequenceRow(record);
    },

    async updateSequence(workspaceId, id, patch, options) {
      const activeLimit = options?.activeLimit;
      const updated = await client.$transaction(async (transaction) => {
        if (activeLimit !== undefined) await lockPlanCounts(transaction, workspaceId);
        const [existing] = await transaction.$queryRaw<Array<{ status: string }>>`
          SELECT "status" FROM "AutomationSequence" WHERE "workspaceId" = ${workspaceId} AND "id" = ${id} FOR UPDATE`;
        if (!existing) return null;
        if (typeof activeLimit === "number" && patch.status === "ACTIVE" && existing.status !== "ACTIVE") {
          assertRoom("sequences", await transaction.automationSequence.count({ where: { workspaceId, status: "ACTIVE" } }), activeLimit);
        }
        return transaction.automationSequence.update({
          where: { id },
          data: {
            ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
            ...(patch.status !== undefined ? { status: patch.status } : {}),
            // Saving a paused one again says nothing new about why it is paused.
            ...(patch.status === existing.status ? {} : pauseColumnsFor(patch.status, undefined, new Date())),
            ...(patch.steps !== undefined ? { steps: patch.steps } : {}),
            ...(patch.sourceAutomationId !== undefined ? { sourceAutomationId: patch.sourceAutomationId || null } : {}),
          },
        });
      });
      return updated && mapSequenceRow(updated);
    },

    async deleteSequence(workspaceId, id) {
      const result = await client.automationSequence.deleteMany({ where: { workspaceId, id } });
      return result.count > 0;
    },

    async listSequences(workspaceId) {
      const records = await client.automationSequence.findMany({
        where: { workspaceId },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      });
      return records.map(mapSequenceRow);
    },

    async listActiveSequencesForSource(workspaceId, sourceAutomationId) {
      const records = await client.automationSequence.findMany({
        where: { workspaceId, status: "ACTIVE", sourceAutomationId },
      });
      return records
        .map(mapSequenceRow)
        .filter((sequence) => sequence.steps.length > 0);
    },

    async countEnrollmentsBySequence(workspaceId): Promise<SequenceEnrollmentCount[]> {
      const grouped = await client.sequenceEnrollment.groupBy({
        by: ["sequenceId", "state"],
        where: { workspaceId },
        _count: { _all: true },
      });
      const counts = new Map<string, SequenceEnrollmentCount>();
      for (const { sequenceId, state, _count } of grouped) {
        const entry = counts.get(sequenceId) ?? { sequenceId, count: 0, finished: 0, stopped: 0 };
        if (state === "CANCELLED") entry.stopped += _count._all;
        else entry.count += _count._all;
        if (state === "COMPLETED") entry.finished += _count._all;
        counts.set(sequenceId, entry);
      }
      return [...counts.values()];
    },

    async enrollContactInSequence(workspaceId, sequenceId, contactId, firstDelayHours, nowIso, options) {
      const [sequence, contact] = await Promise.all([
        client.automationSequence.findFirst({ where: { id: sequenceId, workspaceId } }),
        client.automationContact.findFirst({ where: { id: contactId, workspaceId } }),
      ]);
      if (!sequence || !contact) return { created: false };
      const existing = await client.sequenceEnrollment.findUnique({
        where: { sequenceId_contactId: { sequenceId, contactId } },
      });
      if (existing ? existing.state !== "CANCELLED" : options?.onlyAgain) return { created: false };
      const nextSendAt = new Date(Date.parse(nowIso) + firstDelayHours * 3_600_000);
      if (existing) {
        const restarted = await client.sequenceEnrollment.updateMany({
          where: { id: existing.id, state: "CANCELLED" },
          data: { id: createId("enrollment"), state: "ACTIVE", currentStepIndex: 0, nextSendAt, enrolledAt: new Date(nowIso) },
        });
        return { created: restarted.count === 1 };
      }
      try {
        await client.sequenceEnrollment.create({
          data: {
            id: createId("enrollment"),
            workspaceId,
            sequenceId,
            contactId,
            nextSendAt,
          },
        });
        return { created: true };
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
        return { created: false };
      }
    },

    async listDueSequenceSends(nowIso, limit): Promise<DueSequenceSend[]> {
      // Filter on the sequence, workspace and contact in the query itself.
      // Filtering after `take` let enrollments of paused sequences, suspended
      // workspaces or suppressed contacts - which stay due forever - fill the
      // whole batch and stall every other sequence,
      // and loading each row's sequence and contact separately cost two serial
      // queries per enrollment.
      const enrollments = await client.sequenceEnrollment.findMany({
        where: {
          state: "ACTIVE",
          nextSendAt: { lte: new Date(nowIso) },
          sequence: { status: "ACTIVE", workspace: { status: "ACTIVE" } },
          contact: { suppressedAt: null },
        },
        orderBy: { nextSendAt: "asc" },
        take: limit,
        include: { sequence: true, contact: true },
      });
      return enrollments.map(({ sequence, contact, ...enrollment }) => ({
        enrollment: {
          ...enrollment,
          state: enrollment.state as SequenceEnrollmentRecord["state"],
          nextSendAt: enrollment.nextSendAt?.toISOString(),
          enrolledAt: enrollment.enrolledAt.toISOString(),
          updatedAt: enrollment.updatedAt.toISOString(),
        },
        sequence: mapSequenceRow(sequence),
        contact: mapContact(contact),
      }));
    },

    async advanceSequenceEnrollment(id, nextIndex, nextSendAtIso, expectedStepIndex) {
      const result = await client.sequenceEnrollment.updateMany({
        where: {
          id,
          state: "ACTIVE",
          ...(expectedStepIndex === undefined ? {} : { currentStepIndex: expectedStepIndex }),
        },
        data: {
          currentStepIndex: nextIndex,
          nextSendAt: nextSendAtIso ? new Date(nextSendAtIso) : null,
          state: nextSendAtIso ? "ACTIVE" : "COMPLETED",
        },
      });
      return result.count === 1;
    },

    async cancelSequenceEnrollment(id) {
      const result = await client.sequenceEnrollment.updateMany({
        where: { id, state: "ACTIVE" },
        data: { state: "CANCELLED" },
      });
      return result.count === 1;
    },

    async cancelEnrollmentsForContact(contactId) {
      const result = await client.sequenceEnrollment.updateMany({
        where: { contactId, state: "ACTIVE" },
        data: { state: "CANCELLED" },
      });
      return result.count;
    },

    async createBroadcast(workspaceId, input) {
      const created = await client.broadcast.create({
        data: {
          id: input.id ?? createId("broadcast"),
          workspaceId,
          name: input.name.trim(),
          text: input.text,
          segment: input.segment,
          status: input.status ?? (input.total > 0 ? "RUNNING" : "COMPLETED"),
          total: input.total,
          ...(input.total > 0 || input.status === "PENDING" ? {} : { completedAt: new Date() }),
          ...(input.startsAt ? { startsAt: new Date(input.startsAt) } : {}),
          ...(input.countsTowardMonth === false ? { usageReleasedAt: new Date() } : {}),
        },
      });
      return mapBroadcastRow(created);
    },

    ...createPrismaBroadcastStartStore(client, mapBroadcastRow),
    ...createPrismaReplyExportStore(client),

    async getBroadcast(workspaceId, id) {
      const record = await client.broadcast.findFirst({ where: { workspaceId, id } });
      if (!record) return null;
      return mapBroadcastRow(record);
    },

    async listBroadcasts(workspaceId, limit) {
      const records = await client.broadcast.findMany({
        where: { workspaceId },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        take: limit,
      });
      return records.map(mapBroadcastRow);
    },

    async incrementBroadcastCounters(id, delta) {
      await client.broadcast.update({
        where: { id },
        data: {
          sent: { increment: delta.sent ?? 0 },
          failed: { increment: delta.failed ?? 0 },
          skipped: { increment: delta.skipped ?? 0 },
        },
      });
    },

    async finalizeBroadcastIfDone(workspaceId, id) {
      const broadcast = await client.broadcast.findFirst({ where: { workspaceId, id } });
      if (!broadcast || broadcast.status !== "RUNNING") return;
      if (broadcast.sent + broadcast.failed + broadcast.skipped < broadcast.total) return;
      await client.broadcast.update({ where: { id: broadcast.id }, data: { status: "COMPLETED", completedAt: new Date() } });
    },

    async reconcileBroadcastCounters(workspaceId, broadcastId) {
      return client.$transaction(async (transaction) => {
        const groups = await transaction.outboundDelivery.groupBy({
          by: ["state", "resultCode"],
          where: { workspaceId, broadcastId },
          _count: { _all: true },
        });
        const counters = { total: 0, sent: 0, failed: 0, skipped: 0, pending: 0 };
        for (const group of groups) {
          const count = group._count._all;
          counters.total += count;
          if (group.state === "SENT" || group.resultCode === "DELIVERED") {
            counters.sent += count;
          } else if (group.state === "CANCELLED" || group.resultCode === "SUPPRESSED" || group.resultCode === "WINDOW_CLOSED") {
            counters.skipped += count;
          } else if (group.state === "FAILED" || group.state === "UNKNOWN") {
            counters.failed += count;
          } else {
            counters.pending += count;
          }
        }
        const completed = counters.pending === 0;
        const data = {
          total: counters.total,
          sent: counters.sent,
          failed: counters.failed,
          skipped: counters.skipped,
          version: { increment: 1 },
        };
        // A broadcast that has not started has no deliveries yet; counting
        // them would mark it finished.
        await transaction.broadcast.updateMany({
          where: { id: broadcastId, workspaceId, status: { not: "CANCELLED" }, OR: [{ status: { not: "PENDING" } }, { startsAt: null }] },
          data: { ...data, status: completed ? "COMPLETED" : "RUNNING", completedAt: completed ? new Date() : null },
        });
        // Cancellation remains terminal even when an in-flight worker finishes.
        await transaction.broadcast.updateMany({
          where: { id: broadcastId, workspaceId, status: "CANCELLED" },
          data,
        });
        return counters;
      });
    },

    async getMessagingWindow(workspaceId) {
      const row = await client.workspace.findUnique({
        where: { id: workspaceId },
        select: { quietStartHour: true, quietEndHour: true, timezone: true },
      });
      return toMessagingWindow(row);
    },

    async setMessagingWindow(workspaceId, window, timezone) {
      await client.workspace.update({
        where: { id: workspaceId },
        data: window
          ? { quietStartHour: window.startHour, quietEndHour: window.endHour, timezone: window.timezone }
          : { quietStartHour: null, quietEndHour: null, timezone },
      });
    },

    async getSavedTimeZone(workspaceId) {
      const row = await client.workspace.findUnique({ where: { id: workspaceId }, select: { timezone: true } });
      return row?.timezone ?? null;
    },

    async getWorkspaceOnboarding(workspaceId) {
      const row = await client.workspaceOnboarding.findUnique({ where: { workspaceId } });
      return row ? mapWorkspaceOnboarding(row) : null;
    },

    async saveWorkspaceOnboarding(workspaceId, patch) {
      const data = workspaceOnboardingData(patch);
      const row = await client.workspaceOnboarding.upsert({
        where: { workspaceId },
        create: { workspaceId, ...data },
        update: data,
      });
      return mapWorkspaceOnboarding(row);
    },

    async updateWorkspaceOnboarding(workspaceId, change) {
      const row = await client.$transaction(async (transaction) => {
        const lock = () => transaction.$queryRaw<WorkspaceOnboardingRow[]>(Prisma.sql`
          SELECT ${allColumns(Prisma.WorkspaceOnboardingScalarFieldEnum)} FROM "WorkspaceOnboarding" WHERE "workspaceId" = ${workspaceId} FOR UPDATE
        `);
        let [current] = await lock();
        let created = false;
        if (!current) {
          // First save: create the row with its column defaults, then lock
          // it. A second first save waits on this insert and then reads the
          // answers this one stored, instead of overwriting them.
          created = await transaction.$executeRaw(Prisma.sql`
            INSERT INTO "WorkspaceOnboarding" ("workspaceId", "createdAt", "updatedAt")
            VALUES (${workspaceId}, (NOW() AT TIME ZONE 'UTC'), (NOW() AT TIME ZONE 'UTC'))
            ON CONFLICT ("workspaceId") DO NOTHING
          `) === 1;
          [current] = await lock();
        }
        const patch = change(current && !created ? mapWorkspaceOnboarding(current) : null);
        return transaction.workspaceOnboarding.update({ where: { workspaceId }, data: workspaceOnboardingData(patch) });
      });
      return mapWorkspaceOnboarding(row);
    },

    async getMemberOnboarding(workspaceId, email) {
      const row = await client.memberOnboarding.findUnique({
        where: { workspaceId_email: { workspaceId, email: email.toLowerCase() } },
      });
      return row ? mapMemberOnboarding(row) : null;
    },

    async saveMemberOnboarding(workspaceId, email, patch) {
      const normalizedEmail = email.toLowerCase();
      const data = memberOnboardingData(patch);
      const row = await client.memberOnboarding.upsert({
        where: { workspaceId_email: { workspaceId, email: normalizedEmail } },
        create: { workspaceId, email: normalizedEmail, ...data },
        update: data,
      });
      return mapMemberOnboarding(row);
    },

    async listBroadcastRecipients(workspaceId, segment, limit) {
      const now = new Date();
      const cutoff = broadcastSegmentCutoff(segment, now);
      const utc = (date: Date) => Prisma.sql`(${date.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
      // Only people inside Meta's 24-hour window can be messaged at all, so the
      // cap is spent on them - most recently active first - instead of on the
      // newest contact rows, most of which the runner would skip.
      const rows = await client.$queryRaw<Array<{ igScopedUserId: string; instagramAccountId: string; lastInboundAt: Date; eligible: number }>>(Prisma.sql`
        SELECT c."igScopedUserId", c."instagramAccountId", c."lastInboundAt", (COUNT(*) OVER ())::int AS "eligible"
        FROM "AutomationContact" c
        WHERE c."workspaceId" = ${workspaceId}
          AND c."suppressedAt" IS NULL
          AND c."lastInboundAt" >= ${utc(new Date(now.getTime() - MESSAGING_WINDOW_MS))}
          AND (c."automationsPausedUntil" IS NULL OR c."automationsPausedUntil" <= ${utc(now)})
          AND NOT EXISTS (
            SELECT 1 FROM "AutomationParticipant" p
            WHERE p."workspaceId" = c."workspaceId"
              AND p."instagramAccountId" = c."instagramAccountId"
              AND p."igScopedUserId" = c."igScopedUserId"
              AND p."pausedAt" IS NOT NULL
          )
          AND EXISTS (
            SELECT 1 FROM "InstagramConnection" account
            WHERE account."workspaceId" = c."workspaceId" AND account."igUserId" = c."instagramAccountId"
              AND account."status" = 'CONNECTED' AND account."planLimitedAt" IS NULL
          )
          ${cutoff ? Prisma.sql`AND c."lastSeenAt" < ${utc(cutoff)}` : Prisma.empty}
          ${segment === "captured_email" ? Prisma.sql`AND c."state"::text IN (${Prisma.join(CAPTURED_STATES)}) AND c."email" IS NOT NULL` : Prisma.empty}
        ORDER BY c."lastInboundAt" DESC, c."id" ASC
        LIMIT ${limit}
      `);
      return {
        recipients: rows.reverse().map((row) => ({
          igScopedUserId: row.igScopedUserId,
          instagramAccountId: row.instagramAccountId,
          lastInboundAt: row.lastInboundAt.toISOString(),
        })),
        totalEligible: Number(rows[0]?.eligible ?? 0),
      };
    },

    async cancelBroadcast(workspaceId, id, closedReason) {
      return client.$transaction(async (transaction) => {
        const now = new Date();
        const changed = await transaction.broadcast.updateMany({
          where: { id, workspaceId, status: { in: ["PENDING", "RUNNING"] } },
          data: { status: "CANCELLED", cancelledAt: now, completedAt: now, version: { increment: 1 }, ...(closedReason ? { closedReason } : {}) },
        });
        const record = await transaction.broadcast.findFirst({ where: { id, workspaceId } });
        if (!record) return { status: "not_found" as const };
        if (changed.count === 0) return { status: "not_cancellable" as const, broadcast: mapBroadcastRow(record) };
        // Queued jobs still run, but prepareOutboundDelivery only claims
        // PENDING or retryable FAILED rows, so a CANCELLED row is never sent.
        await transaction.outboundDelivery.updateMany({
          where: { workspaceId, broadcastId: id, OR: [{ state: "PENDING" }, { state: "FAILED", retryable: true }] },
          data: { state: "CANCELLED", retryable: false, version: { increment: 1 } },
        });
        return { status: "cancelled" as const, broadcast: mapBroadcastRow(record) };
      });
    },

    async reserveMonthlyBroadcast(workspaceId, periodStart, limit) {
      const periodStartDate = new Date(`${periodStart}T00:00:00.000Z`);
      const withinLimit = limit === null
        ? Prisma.sql`TRUE`
        : Prisma.sql`"WorkspaceUsagePeriod"."broadcastsCreated" < ${limit}`;
      const firstFits = limit === null ? Prisma.sql`TRUE` : Prisma.sql`${limit} > 0`;
      // One statement: the conditional increment is the limit check, so two
      // concurrent creates can never both take the last slot.
      const [row] = await client.$queryRaw<Array<{ broadcastsCreated: number }>>(Prisma.sql`
        INSERT INTO "WorkspaceUsagePeriod" ("workspaceId", "periodStart", "broadcastsCreated", "updatedAt")
        SELECT ${workspaceId}, ${periodStartDate}::date, 1, NOW()
        WHERE ${firstFits}
        ON CONFLICT ("workspaceId", "periodStart") DO UPDATE
          SET "broadcastsCreated" = "WorkspaceUsagePeriod"."broadcastsCreated" + 1,
              "updatedAt" = NOW()
          WHERE ${withinLimit}
        RETURNING "broadcastsCreated"
      `);
      if (row) return { reserved: true, used: Number(row.broadcastsCreated) };
      const usage = await client.workspaceUsagePeriod.findUnique({
        where: { workspaceId_periodStart: { workspaceId, periodStart: periodStartDate } },
        select: { broadcastsCreated: true },
      });
      return { reserved: false, used: usage?.broadcastsCreated ?? 0 };
    },

    async releaseMonthlyBroadcast(workspaceId, periodStart) {
      await client.workspaceUsagePeriod.updateMany({
        where: { workspaceId, periodStart: new Date(`${periodStart}T00:00:00.000Z`), broadcastsCreated: { gt: 0 } },
        data: { broadcastsCreated: { decrement: 1 } },
      });
    },

    async getWorkspaceUsage(workspaceId, periodStart) {
      const usage = await client.workspaceUsagePeriod.findUnique({
        where: { workspaceId_periodStart: { workspaceId, periodStart: new Date(`${periodStart}T00:00:00.000Z`) } },
        select: { deliveriesReserved: true, broadcastsCreated: true },
      });
      return { deliveriesReserved: usage?.deliveriesReserved ?? 0, broadcastsCreated: usage?.broadcastsCreated ?? 0 };
    },

    async createTrackedLink(workspaceId, input) {
      const data = {
        destination: input.destination,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        utmSource: input.utmSource ?? null,
        utmMedium: input.utmMedium ?? null,
        utmCampaign: input.utmCampaign ?? null,
        utmTerm: input.utmTerm ?? null,
        utmContent: input.utmContent ?? null,
        conversionUrl: input.conversionUrl ?? null,
        notes: input.notes ?? null,
        createdByUserId: input.createdByUserId ?? null,
        disabledAt: input.disabledAt ? new Date(input.disabledAt) : null,
      };
      const record = await client.trackedLink.create({
        data: { ...data, id: input.id ?? createId("tlink"), workspaceId, slug: input.slug },
      }).catch(async (error: unknown) => {
        // Slugs are globally unique (one public /r/ namespace). Surface the
        // unique violation with the same message the memory repository uses so
        // /api/links maps it to 409 instead of a generic 500.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
          const taken = await client.trackedLink.findUnique({ where: { slug: input.slug } });
          if (taken?.workspaceId === workspaceId && deletedByWorkspace(taken)) {
            return client.trackedLink.update({
              where: { id: taken.id },
              data: { ...data, deletedAt: null, createdAt: new Date(), version: { increment: 1 } },
            });
          }
          throw new Error(`Slug "${input.slug}" is already used`);
        }
        throw error;
      });
      return mapTrackedLink(record);
    },

    async getTrackedLinkBySlug(workspaceId, slug) {
      const record = await client.trackedLink.findUnique({ where: { slug } });
      return record && record.workspaceId === workspaceId ? mapTrackedLink(record) : null;
    },

    async getTrackedLinkBySlugPublic(slug) {
      const record = await client.trackedLink.findFirst({
        where: { slug, disabledAt: null, workspace: { status: "ACTIVE" } },
      });
      return record ? mapTrackedLink(record) : null;
    },

    async listTrackedLinks(workspaceId, limit, options = {}) {
      const records = await client.trackedLink.findMany({
        where: { workspaceId, ...(options.deleted ? DELETED_LINK : { NOT: DELETED_LINK }) },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip: options.offset ?? 0,
        take: limit,
      });
      return records.map(mapTrackedLink);
    },

    async countTrackedLinks(workspaceId) {
      const [all, deleted] = await Promise.all([
        client.trackedLink.count({ where: { workspaceId } }),
        client.trackedLink.count({ where: { workspaceId, ...DELETED_LINK } }),
      ]);
      return { inUse: all - deleted, deleted };
    },

    async countTrackedLinkClicks(workspaceId, linkIds) {
      const rows = await client.trackedLinkClick.groupBy({
        by: ["linkId"],
        where: { workspaceId, linkId: { in: linkIds } },
        _count: { _all: true },
      });
      const clicks = new Map(rows.map((row) => [row.linkId, row._count._all]));
      return Object.fromEntries(linkIds.map((id) => [id, clicks.get(id) ?? 0]));
    },

    async deleteTrackedLink(workspaceId, id) {
      const link = await client.trackedLink.findFirst({ where: { workspaceId, id, NOT: DELETED_LINK }, select: { disabledAt: true } });
      if (!link) return false;
      const now = new Date();
      const result = await client.trackedLink.updateMany({
        where: { workspaceId, id },
        data: { deletedAt: now, disabledAt: link.disabledAt ?? now, version: { increment: 1 } },
      });
      return result.count > 0;
    },

    async recordTrackedLinkClick(linkId, input) {
      const record = await client.trackedLinkClick.create({
        data: {
          id: createId("tlink_click"),
          linkId,
          workspaceId: input.workspaceId,
          ipHash: input.ipHash,
          userAgent: input.userAgent ?? null,
          country: input.country ?? null,
        },
      });
      return mapTrackedLinkClick(record);
    },

    async getTrackedLinkStats(workspaceId, id) {
      const link = await client.trackedLink.findFirst({ where: { id, workspaceId } });
      if (!link) return null;
      const [total, last, countryRows, [{ visitors }]] = await Promise.all([
        client.trackedLinkClick.count({ where: { linkId: id } }),
        client.trackedLinkClick.findFirst({ where: { linkId: id }, orderBy: { clickedAt: "desc" } }),
        client.trackedLinkClick.groupBy({
          by: ["country"],
          where: { linkId: id, country: { not: null } },
          _count: { _all: true },
        }),
        // Unique clicks are deduplicated via the salted IP hash, and counted in
        // the database: a popular link has hundreds of thousands of visitors.
        client.$queryRaw<[{ visitors: number }]>(Prisma.sql`
          SELECT COUNT(*)::int AS "visitors"
          FROM (SELECT DISTINCT "ipHash" FROM "TrackedLinkClick" WHERE "linkId" = ${id}) AS "visitor"
        `),
      ]);
      const stats: TrackedLinkStats = {
        link: mapTrackedLink(link),
        totalClicks: total,
        uniqueClicks: visitors,
        ...(last ? { lastClickedAt: last.clickedAt.toISOString() } : {}),
        topCountries: countryRows
          .map((row) => ({ country: row.country as string, count: row._count._all }))
          .sort((a, b) => b.count - a.count)
          .slice(0, 5),
      };
      return stats;
    },
  };
}

/** Deleted by its workspace. The owner console brings such a link back by enabling it. */
const DELETED_LINK = { deletedAt: { not: null }, disabledAt: { not: null } } satisfies Prisma.TrackedLinkWhereInput;

/**
 * Whether it was the deletion that took the link offline. One that the owner
 * console took offline, before or after, does not come back by reusing its name.
 */
function deletedByWorkspace(link: { deletedAt: Date | null; disabledAt: Date | null }): boolean {
  return link.deletedAt !== null && link.disabledAt?.getTime() === link.deletedAt.getTime();
}

function mapTrackedLink(record: {
  id: string;
  workspaceId: string;
  slug: string;
  destination: string;
  expiresAt: Date | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmTerm: string | null;
  utmContent: string | null;
  conversionUrl: string | null;
  notes: string | null;
  createdByUserId: string | null;
  disabledAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): TrackedLinkRecord {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    slug: record.slug,
    destination: record.destination,
    ...(record.expiresAt ? { expiresAt: record.expiresAt.toISOString() } : {}),
    ...(record.utmSource ? { utmSource: record.utmSource } : {}),
    ...(record.utmMedium ? { utmMedium: record.utmMedium } : {}),
    ...(record.utmCampaign ? { utmCampaign: record.utmCampaign } : {}),
    ...(record.utmTerm ? { utmTerm: record.utmTerm } : {}),
    ...(record.utmContent ? { utmContent: record.utmContent } : {}),
    ...(record.conversionUrl ? { conversionUrl: record.conversionUrl } : {}),
    ...(record.notes ? { notes: record.notes } : {}),
    ...(record.createdByUserId ? { createdByUserId: record.createdByUserId } : {}),
    ...(record.disabledAt ? { disabledAt: record.disabledAt.toISOString() } : {}),
    ...(record.disabledAt && record.deletedAt ? { deletedAt: record.deletedAt.toISOString() } : {}),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function mapTrackedLinkClick(record: {
  id: string;
  linkId: string;
  workspaceId: string;
  ipHash: string;
  userAgent: string | null;
  country: string | null;
  clickedAt: Date;
}): TrackedLinkClickRecord {
  return {
    id: record.id,
    linkId: record.linkId,
    workspaceId: record.workspaceId,
    ipHash: record.ipHash,
    ...(record.userAgent ? { userAgent: record.userAgent } : {}),
    ...(record.country ? { country: record.country } : {}),
    clickedAt: record.clickedAt.toISOString(),
  };
}
