import { pauseColumnsFor, toPauseReason } from "./automation/pause-reason";
import { Prisma, PrismaClient } from "@prisma/client";
import { createId } from "./id";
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
  DataDeletionRequestRecord,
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
import { broadcastSegmentCutoff, InstagramAccountOwnershipError, FacebookPageOwnershipError, AUTOMATIC_CONTACT_TAGS, LEAD_STATUS_SCORE_DELTA, resolveSnapshotProvider } from "./repository";
import { CAPTURED_STATES, EXECUTION_CLAIM_LEASE_MS } from "./repository";
import { LEAD_FORM_CLOSINGS } from "./automation/lead-form-keys";
import { cutText } from "./automation/cut-text";
import { containsPattern, type ContactSearch } from "./repository";
import type { EmailCaptureField } from "./automation/types";
import { MESSAGING_WINDOW_MS, toMessagingWindow } from "./messaging-window";
import { FOLLOWED_STATES, OPTED_IN_OR_LATER_STATES } from "./automation/activity-summary";
import { normalizeHelpQuery } from "./help-search";
import { decodeInboxCursor, encodeInboxCursor } from "./inbox-cursor";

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
// Prisma's own interactive-transaction defaults (2 s to get a connection, 5 s
// to finish) are shorter than a busy pool or a few cross-region round trips,
// and a transaction that runs out rolls back with P2028. Every $transaction
// gets these unless it passes its own.
export const TRANSACTION_DEFAULTS = { maxWait: 5_000, timeout: 15_000 } as const;
export const prisma = globalForPrisma.prisma ?? new PrismaClient({
  ...(workerUrl ? { datasourceUrl: workerUrl } : {}),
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
    awaitingFields: (record as unknown as { awaitingFields?: { id: string; question: string }[] | null }).awaitingFields ?? undefined,
    suppressedAt: record.suppressedAt?.toISOString(),
    automationsPausedUntil: record.automationsPausedUntil?.toISOString(),
    automationsPausedReason: record.automationsPausedReason ?? undefined,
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
  };
}

function mapSequenceRow(record: {
  id: string;
  workspaceId: string;
  name: string;
  status: string;
  steps: unknown;
  sourceAutomationId: string | null;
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
  username: string;
  accessTokenEncrypted: string;
  tokenExpiresAt: Date | null;
  status: "CONNECTED" | "DISCONNECTED" | "EXPIRED";
  connectedAt: Date;
}): InstagramConnectionRecord {
  return {
    ...record,
    tokenExpiresAt: record.tokenExpiresAt?.toISOString(),
    connectedAt: record.connectedAt.toISOString(),
  };
}

function mapDeletionRequest(record: {
  confirmationCode: string;
  signedRequestHash: string;
  status: string;
  requestedAt: Date;
  completedAt: Date | null;
}): DataDeletionRequestRecord {
  return {
    confirmationCode: record.confirmationCode,
    signedRequestHash: record.signedRequestHash,
    status: record.status === "COMPLETED" ? "COMPLETED" : "PENDING",
    requestedAt: record.requestedAt.toISOString(),
    completedAt: record.completedAt?.toISOString(),
  };
}

/** Buckets ISO timestamps into UTC day counts over the trailing `days` window. */
// Fills the trailing `days` UTC-day window with zeros, then overlays counts
// grouped in SQL (date_trunc) - the dashboard/insights series no longer pull
// raw rows into JS just to bucket them.
function mergeDayCounts(rows: { day: string; count: number }[], days: number): { day: string; count: number }[] {
  const counts = new Map(rows.map((row) => [row.day, Number(row.count)]));
  const buckets: { day: string; count: number }[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = new Date();
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCDate(date.getUTCDate() - offset);
    const day = date.toISOString().slice(0, 10);
    buckets.push({ day, count: counts.get(day) ?? 0 });
  }
  return buckets;
}

const SERIALIZATION_RETRIES = 3;

/**
 * Runs a Serializable transaction, retrying up to three times when Postgres
 * aborts it with a serialization failure (Prisma P2034). Two editors saving
 * the same automation at once is exactly the case Serializable exists to
 * catch; the loser should simply re-run against the winner's state rather
 * than surface a 500.
 */
async function withSerializationRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "P2034" && attempt < SERIALIZATION_RETRIES) continue;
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

  /**
   * Meta's data-deletion callbacks run 10 to 20 statements in one transaction
   * and must finish, or Meta retries the whole request. Give them far more
   * room than TRANSACTION_DEFAULTS.
   */
  const DATA_DELETION_TRANSACTION = { maxWait: 10_000, timeout: 60_000 } as const;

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
      && JSON.stringify(error.meta?.target ?? "").includes("dispatchOwner");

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
    async ensureWorkspace(workspaceId, ownerEmail, ownerUserId) {
      const email = ownerEmail.toLowerCase();
      await client.workspace.upsert({
        where: { id: workspaceId },
        create: {
          id: workspaceId,
          name: "Linkar workspace",
          slug: `linkar-${workspaceId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)}`,
          members: { create: { id: createId("member"), email, role: "OWNER", userId: ownerUserId } },
          entitlement: { create: { plan: { connect: { key: "free" } } } },
        },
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

    async getSessionAccessSnapshot(userId) {
      // One membership lookup (joining the workspace status) and the platform
      // control lookup run in parallel: a single round trip's latency instead
      // of the serial listWorkspaceMembershipsByUserId + getApplicationAccessState
      // pair that session validation used to pay on every request.
      const [member, userControl] = await Promise.all([
        client.workspaceMember.findFirst({
          where: { userId },
          orderBy: [{ workspaceId: "asc" }, { id: "asc" }],
          select: { workspaceId: true, email: true, workspace: { select: { status: true } } },
        }),
        client.platformUserControl.findUnique({
          where: { userId },
          select: { status: true, sessionInvalidBefore: true },
        }),
      ]);
      if (!member) return null;
      return {
        workspaceId: member.workspaceId,
        email: member.email,
        userStatus: userControl?.status ?? "ACTIVE",
        workspaceStatus: member.workspace.status as WorkspaceStatus,
        sessionInvalidBefore: userControl?.sessionInvalidBefore?.toISOString() ?? null,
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
        select: { status: true, sessionInvalidBefore: true },
      });
      return {
        userStatus: userControl?.status ?? "ACTIVE",
        workspaceStatus: member.workspace.status as WorkspaceStatus,
        sessionInvalidBefore: userControl?.sessionInvalidBefore?.toISOString() ?? null,
      };
    },

    async revokeUserSessions(userId, at) {
      const sessionInvalidBefore = new Date(at);
      await client.platformUserControl.upsert({
        where: { userId },
        create: { userId, sessionInvalidBefore },
        update: { sessionInvalidBefore },
      });
    },

    async getPlatformUserControlState(userId) {
      const control = await client.platformUserControl.findUnique({
        where: { userId },
        select: { status: true, sessionInvalidBefore: true },
      });
      return {
        status: control?.status ?? "ACTIVE",
        sessionInvalidBefore: control?.sessionInvalidBefore?.toISOString() ?? null,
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
      const result = await client.workspaceMember.deleteMany({
        where: { workspaceId, email: email.toLowerCase(), NOT: { role: "OWNER" } },
      });
      return result.count === 1;
    },

    async createInvitation(input) {
      const record = await client.workspaceInvitation.create({
        data: {
          id: createId("invitation"),
          workspaceId: input.workspaceId,
          email: input.email.toLowerCase(),
          role: input.role,
          tokenHash: input.tokenHash,
          invitedByUserId: input.invitedByUserId,
          expiresAt: new Date(input.expiresAt),
        },
      });
      return mapInvitation(record);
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

    async acceptInvitation(id, nowIso, userId) {
      // Claim and membership commit together, so a failed insert cannot leave
      // an invitation marked accepted with nobody added. A caught P2002 aborts
      // a Postgres transaction, so duplicates are skipped (ON CONFLICT DO
      // NOTHING) instead of going through addMember.
      return client.$transaction(async (transaction) => {
        const accepted = await transaction.workspaceInvitation.updateMany({
          where: { id, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date(nowIso) } },
          data: { acceptedAt: new Date(nowIso) },
        });
        if (accepted.count !== 1) return null;
        const record = await transaction.workspaceInvitation.findUniqueOrThrow({ where: { id } });
        await transaction.workspaceMember.createMany({
          data: [{ id: createId("member"), workspaceId: record.workspaceId, email: record.email.toLowerCase(), role: record.role, userId }],
          skipDuplicates: true,
        });
        return mapInvitation(record);
      }, TRANSACTION_DEFAULTS);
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

    async countParticipantsPerDay(workspaceId, days, automationId) {
      const since = new Date();
      since.setUTCHours(0, 0, 0, 0);
      since.setUTCDate(since.getUTCDate() - (days - 1));
      // createdAt columns are timestamp(3) in UTC, so date_trunc buckets match
      // the UTC-day slicing the old in-JS bucketing did.
      const rows = await client.$queryRaw<{ day: string; count: number }[]>(Prisma.sql`
        SELECT TO_CHAR(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, COUNT(*)::int AS count
        FROM "AutomationParticipant"
        WHERE "workspaceId" = ${workspaceId}
          AND "createdAt" >= ${since}
          ${automationId ? Prisma.sql`AND "automationId" = ${automationId}` : Prisma.empty}
        GROUP BY 1
      `);
      return mergeDayCounts(rows, days);
    },

    async countExecutionsSentPerDay(workspaceId, days, automationId) {
      const since = new Date();
      since.setUTCHours(0, 0, 0, 0);
      since.setUTCDate(since.getUTCDate() - (days - 1));
      const rows = await client.$queryRaw<{ day: string; count: number }[]>(Prisma.sql`
        SELECT TO_CHAR(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, COUNT(*)::int AS count
        FROM "AutomationExecution"
        WHERE "workspaceId" = ${workspaceId}
          AND "status" = 'SENT'
          AND "createdAt" >= ${since}
          ${automationId ? Prisma.sql`AND "automationId" = ${automationId}` : Prisma.empty}
        GROUP BY 1
      `);
      return mergeDayCounts(rows, days);
    },

    async countRecipientsPerDay(workspaceId, days, automationId) {
      const since = new Date();
      since.setUTCHours(0, 0, 0, 0);
      since.setUTCDate(since.getUTCDate() - (days - 1));
      const rows = await client.$queryRaw<{ day: string; count: number }[]>(Prisma.sql`
        SELECT TO_CHAR(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, COUNT(DISTINCT "providerRecipientId")::int AS count
        FROM "AutomationExecution"
        WHERE "workspaceId" = ${workspaceId}
          AND "status" = 'SENT'
          AND "providerRecipientId" IS NOT NULL
          AND "createdAt" >= ${since}
          ${automationId ? Prisma.sql`AND "automationId" = ${automationId}` : Prisma.empty}
        GROUP BY 1
      `);
      return mergeDayCounts(rows, days);
    },

    async countParticipantsByMedia(workspaceId, automationId, sinceIso) {
      const scope = {
        workspaceId,
        ...(automationId ? { automationId } : {}),
        ...(sinceIso ? { createdAt: { gte: new Date(sinceIso) } } : {}),
      };
      // Three filtered group-bys are clearer and more portable than one raw query.
      const [matchedRows, deliveredRows, clickedRows] = await Promise.all([
        client.automationParticipant.groupBy({
          by: ["sourceMediaId"],
          where: scope,
          _count: { _all: true },
        }),
        client.automationParticipant.groupBy({
          by: ["sourceMediaId"],
          where: { ...scope, state: "LINK_SENT" },
          _count: { _all: true },
        }).catch(() => [] as { sourceMediaId: string; _count: { _all: number } }[]),
        client.automationParticipant.groupBy({
          by: ["sourceMediaId"],
          where: { ...scope, NOT: { deliveryClickedAt: null } },
          _count: { _all: true },
        }).catch(() => [] as { sourceMediaId: string; _count: { _all: number } }[]),
      ]);
      const delivered = new Map(deliveredRows.map((group) => [group.sourceMediaId, group._count._all]));
      const clicked = new Map(clickedRows.map((group) => [group.sourceMediaId, group._count._all]));
      return matchedRows.map((group) => ({
        mediaId: group.sourceMediaId,
        matched: group._count._all,
        delivered: delivered.get(group.sourceMediaId) ?? 0,
        clicked: clicked.get(group.sourceMediaId) ?? 0,
      }));
    },

    async countParticipantFunnel(workspaceId, automationId, sinceIso) {
      const rows = await client.automationParticipant.groupBy({
        by: ["state", "openingStatus", "followStatus", "finalDeliveryStatus"],
        where: {
          workspaceId,
          ...(automationId ? { automationId } : {}),
          ...(sinceIso ? { createdAt: { gte: new Date(sinceIso) } } : {}),
        },
        _count: { _all: true },
      });
      const result = { commented: 0, openingSent: 0, optedIn: 0, followed: 0, linkSent: 0 };
      // Use the shared classification sets so the funnel numbers agree with
      // the in-memory `computeFunnelSummary` (activity-summary.ts) - any new
      // ParticipantState added to the enum will need to be added in both
      // places at once, but only one place per file.
      for (const row of rows) {
        const count = row._count._all;
        result.commented += count;
        if (row.openingStatus === "SENT") result.openingSent += count;
        if (OPTED_IN_OR_LATER_STATES.has(row.state as ParticipantState)) result.optedIn += count;
        if (row.followStatus === true || FOLLOWED_STATES.has(row.state as ParticipantState)) result.followed += count;
        if (row.finalDeliveryStatus === "SENT") result.linkSent += count;
      }
      return result;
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

    async getPersonHolds(workspaceId, instagramAccountId, igScopedUserId) {
      // One statement: it stands in front of every reply.
      const person = Prisma.sql`"workspaceId" = ${workspaceId} AND "instagramAccountId" = ${instagramAccountId} AND "igScopedUserId" = ${igScopedUserId}`;
      const [holds] = await client.$queryRaw<Array<{ paused: boolean; optedOut: boolean }>>(Prisma.sql`
        SELECT EXISTS (SELECT 1 FROM "AutomationParticipant" WHERE ${person} AND "pausedAt" IS NOT NULL) AS "paused",
               EXISTS (SELECT 1 FROM "MessagingOptOut" WHERE ${person}) AS "optedOut"
      `);
      return holds;
    },

    async pauseContactAutomations(workspaceId, instagramAccountId, igScopedUserId, untilIso, reason) {
      const until = new Date(untilIso);
      const result = await client.automationContact.updateMany({
        where: {
          workspaceId,
          instagramAccountId,
          igScopedUserId,
          OR: [{ automationsPausedUntil: null }, { automationsPausedUntil: { lt: until } }],
        },
        data: { automationsPausedUntil: until, automationsPausedReason: reason },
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
        data: { automationsPausedUntil: null, automationsPausedReason: null },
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
      const member = await client.workspaceMember.findFirst({
        where: { email: email.toLowerCase() },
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

    async createAutomation(workspaceId, input: CreateAutomationInput) {
      const record = await client.automation.create({
        data: {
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
        },
      });
      return mapAutomation(record);
    },

    async updateAutomation(workspaceId, id, patch: UpdateAutomationInput, options?: { snapshotBy?: string }) {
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
      const record = await withSerializationRetry(() => client.$transaction(async (transaction) => {
        const existing = await transaction.automation.findFirst({ where: { workspaceId, id } });
        if (!existing) return null;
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
        return transaction.automation.update({ where: { id }, data });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
      return record ? mapAutomation(record) : null;
    },

    async listConnections(workspaceId) {
      const records = await client.instagramConnection.findMany({ where: { workspaceId } });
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

    async updateConnectionToken(id, accessTokenEncrypted, tokenExpiresAt) {
      await client.instagramConnection.update({
        where: { id },
        data: { accessTokenEncrypted, tokenExpiresAt: tokenExpiresAt ? new Date(tokenExpiresAt) : null },
      });
    },

    async updateConnectionStatus(id, status) {
      await client.instagramConnection.update({ where: { id }, data: { status } });
    },

    async findWorkspaceByInstagramAccount(igUserId) {
      const record = await client.instagramConnection.findUnique({
        where: { igUserId, status: "CONNECTED" },
      });
      return record ? { workspaceId: record.workspaceId, connection: mapConnection(record) } : null;
    },

    async deleteConnectionByInstagramAccount(igUserId) {
      await client.instagramConnection.deleteMany({ where: { igUserId } });
    },

    async deleteConnection(workspaceId, id) {
      const result = await client.instagramConnection.deleteMany({ where: { workspaceId, id } });
      return result.count > 0;
    },

    async beginInstagramDataDeletion(igUserId, confirmationCode, signedRequestHash) {
      const record = await client.$transaction(async (transaction) => {
        const connections = await transaction.instagramConnection.findMany({
          where: { igUserId },
          select: { workspaceId: true },
        });
        const workspaceIds = [...new Set(connections.map((connection) => connection.workspaceId))];
        // Automations pinned to the deleted account can never fire again; remove
        // them even when sibling connections keep the workspace alive.
        if (workspaceIds.length > 0) {
          await transaction.automation.deleteMany({
            where: { workspaceId: { in: workspaceIds }, instagramAccountId: igUserId },
          });
        }
        await transaction.automationContact.deleteMany({ where: { instagramAccountId: igUserId } });
        await transaction.automationParticipant.deleteMany({ where: { instagramAccountId: igUserId } });
        // Every message ever sent to/for this account - never covered before,
        // so a "delete my data" request left DM payloads and recipient IDs
        // behind indefinitely.
        await transaction.outboundDelivery.deleteMany({ where: { instagramAccountId: igUserId } });
        if (workspaceIds.length > 0) {
          // This account's own webhook events and the executions they
          // triggered go even when sibling connections keep the workspace
          // alive (an automation with a NULL instagramAccountId fires for
          // every account, so its executions are matched by event id).
          await transaction.$executeRaw(Prisma.sql`
            DELETE FROM "AutomationExecution" AS execution
            USING "WebhookEvent" AS event
            WHERE event."workspaceId" IN (${Prisma.join(workspaceIds)})
              AND event."accountId" = ${igUserId}
              AND execution."workspaceId" = event."workspaceId"
              AND execution."externalEventId" = event."providerEventId"
          `);
          await transaction.webhookEvent.deleteMany({
            where: { workspaceId: { in: workspaceIds }, accountId: igUserId },
          });
        }
        await transaction.instagramConnection.deleteMany({ where: { igUserId } });
        for (const workspaceId of workspaceIds) {
          const remainingConnections = await transaction.instagramConnection.count({ where: { workspaceId } });
          if (remainingConnections > 0) continue;
          // AutomationContact/AutomationParticipant/AutomationSequence/Broadcast are
          // Instagram-only concepts in this schema (their unique constraints require
          // instagramAccountId), so workspace-wide deletion is safe here. Automation
          // and AutomationExecution are not - a workspace can also have Facebook Page
          // automations, and those must survive an Instagram-only deletion request,
          // mirroring how beginFacebookDataDeletion already scopes by facebookPageId.
          // Filtered on `provider`, not `instagramAccountId` presence - a null
          // instagramAccountId means "applies to every connected Instagram account
          // in the workspace" (see the field comment above), not "not Instagram".
          await transaction.automationContact.deleteMany({ where: { workspaceId } });
          await transaction.automationParticipant.deleteMany({ where: { workspaceId } });
          await transaction.automationExecution.deleteMany({ where: { workspaceId, automation: { provider: "INSTAGRAM" } } });
          await transaction.webhookEvent.deleteMany({ where: { workspaceId } });
          await transaction.automationSequence.deleteMany({ where: { workspaceId } });
          await transaction.broadcast.deleteMany({ where: { workspaceId } });
          await transaction.automation.deleteMany({ where: { workspaceId, provider: "INSTAGRAM" } });
        }
        return transaction.dataDeletionRequest.create({
          data: {
            id: createId("deletion"),
            confirmationCode,
            signedRequestHash,
            status: "PENDING",
          },
        });
      }, DATA_DELETION_TRANSACTION);
      return mapDeletionRequest(record);
    },

    async completeDataDeletion(confirmationCode) {
      const record = await client.dataDeletionRequest.update({
        where: { confirmationCode },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      return mapDeletionRequest(record);
    },

    async findDataDeletionByRequestHash(signedRequestHash) {
      const record = await client.dataDeletionRequest.findUnique({ where: { signedRequestHash } });
      return record ? mapDeletionRequest(record) : null;
    },

    async getDataDeletionRequest(confirmationCode) {
      const record = await client.dataDeletionRequest.findUnique({ where: { confirmationCode } });
      return record ? mapDeletionRequest(record) : null;
    },

    async upsertConnection(input) {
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
        return mapConnection(await client.instagramConnection.create({ data: { id: createId("connection"), ...input } }));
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
      const records = await client.facebookPageConnection.findMany({ where: { workspaceId } });
      return records.map(mapFacebookPage);
    },
    async findWorkspaceByFacebookPage(pageId) {
      const record = await client.facebookPageConnection.findUnique({
        where: { pageId, status: "CONNECTED" },
      });
      return record ? { workspaceId: record.workspaceId, page: mapFacebookPage(record) } : null;
    },
    async upsertFacebookPage(input) {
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
        return mapFacebookPage(await client.facebookPageConnection.create({ data: { id: createId("facebook_page"), ...input } }));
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
    async updateFacebookPageStatus(id, status) {
      await client.facebookPageConnection.update({ where: { id }, data: { status } });
    },
    async deleteFacebookPageByPageId(pageId) {
      await client.facebookPageConnection.deleteMany({ where: { pageId } });
    },
    async deleteFacebookPagesByUserId(facebookUserId) {
      await client.$transaction(async (transaction) => {
        const pages = await transaction.facebookPageConnection.findMany({
          where: { facebookUserId },
          select: { pageId: true },
        });
        const pageIds = pages.map((page) => page.pageId);
        if (pageIds.length > 0) {
          await transaction.automation.updateMany({
            where: { facebookPageId: { in: pageIds } },
            data: { facebookPageId: null, status: "PAUSED", version: { increment: 1 } },
          });
        }
        await transaction.facebookPageConnection.deleteMany({ where: { facebookUserId } });
      });
    },
    async deleteFacebookPage(workspaceId, id) {
      // Two-step delete: unpin any automations first so the runner never
      // tries to dispatch to a missing page, then drop the connection.
      return await client.$transaction(async (transaction) => {
        const page = await transaction.facebookPageConnection.findFirst({ where: { id, workspaceId } });
        if (!page) return false;
        await transaction.automation.updateMany({
          where: { workspaceId, facebookPageId: page.pageId },
          data: { facebookPageId: null, status: "PAUSED", version: { increment: 1 } },
        });
        await transaction.facebookPageConnection.delete({ where: { id } });
        return true;
      });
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
    async listFacebookPageIdsByUserId(facebookUserId) {
      const pages = await client.facebookPageConnection.findMany({
        where: { facebookUserId },
        select: { pageId: true },
      });
      return pages.map((page) => page.pageId);
    },
    async beginFacebookDataDeletion(facebookUserId, confirmationCode, signedRequestHash) {
      const record = await client.$transaction(async (transaction) => {
        const pages = await transaction.facebookPageConnection.findMany({
          where: { facebookUserId },
          select: { pageId: true, workspaceId: true },
        });
        const pageIds = pages.map((page) => page.pageId);
        if (pageIds.length > 0) {
          // Deleting the automations cascades their executions and
          // FacebookReplyRecipient rows. The Facebook runner writes no
          // OutboundDelivery rows, so there is nothing to remove there.
          await transaction.automation.deleteMany({ where: { facebookPageId: { in: pageIds } } });
          // Facebook comment events keep the page id in the payload only
          // (accountId stays NULL); scope by workspace so the JSON filter
          // runs over the (workspaceId, receivedAt) index, not the table.
          await transaction.webhookEvent.deleteMany({
            where: {
              workspaceId: { in: [...new Set(pages.map((page) => page.workspaceId))] },
              eventType: { startsWith: "facebook." },
              OR: pageIds.map((pageId) => ({ payload: { path: ["pageId"], equals: pageId } })),
            },
          });
        }
        await transaction.facebookPageConnection.deleteMany({ where: { facebookUserId } });
        return transaction.dataDeletionRequest.create({
          data: { id: createId("deletion"), confirmationCode, signedRequestHash, status: "PENDING" },
        });
      }, DATA_DELETION_TRANSACTION);
      return mapDeletionRequest(record);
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
        where: { workspaceId, state: "FAILED" },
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
          RETURNING *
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
        SELECT 'current' AS "source", current_row.*, FALSE, FALSE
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
          retryable: false,
          resultCode: "SUPPRESSED",
          claimOwner: null,
          claimExpiresAt: null,
          lastError: "Monthly delivery limit reached",
        },
      });
      return { status: "QUOTA_REJECTED" as const, record: mapOutboundDelivery(rejected) };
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

    async completeOutboundDelivery(deliveryKey, owner, providerMessageId, sentAt) {
      // Raw on purpose: Prisma wraps updateMany in BEGIN/COMMIT, three round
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

    async clearUndeliveredStep(workspaceId, deliveryKey, executionKey) {
      const delivery = await client.outboundDelivery.findUnique({ where: { deliveryKey }, select: { state: true } });
      if (delivery && delivery.state !== "FAILED") return false;
      // The execution goes last: it is what keeps the step closed, so a crash
      // in between leaves nothing half open.
      await client.outboundDelivery.deleteMany({ where: { deliveryKey, workspaceId, state: "FAILED" } });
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

    async listOutboundDeliveryProblems(workspaceId, limit) {
      const records = await client.outboundDelivery.findMany({
        where: { workspaceId, state: { in: ["FAILED", "UNKNOWN"] } },
        orderBy: { updatedAt: "desc" },
        take: Math.min(100, Math.max(0, limit)),
      });
      return records.map(mapOutboundDelivery);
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
      const [record] = await client.automationParticipant.updateManyAndReturn({
        where: { id, state: { in: expectedStates } },
        data: mapParticipantPatch(patch),
      });
      return record ? mapParticipant(record) : null;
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

    async countExecutionsByStatusPerAutomation(workspaceId, sinceIso, automationId) {
      const grouped = await client.automationExecution.groupBy({
        by: ["automationId", "status"],
        where: {
          workspaceId,
          ...(automationId ? { automationId } : {}),
          createdAt: { gte: new Date(sinceIso) },
          status: { in: ["SENT", "FAILED", "SKIPPED"] },
        },
        _count: { _all: true },
      });
      const tallies = new Map<string, { automationId: string; sent: number; failed: number; skipped: number }>();
      for (const entry of grouped) {
        const tally = tallies.get(entry.automationId) ?? { automationId: entry.automationId, sent: 0, failed: 0, skipped: 0 };
        if (entry.status === "SENT") tally.sent += entry._count._all;
        else if (entry.status === "FAILED") tally.failed += entry._count._all;
        else tally.skipped += entry._count._all;
        tallies.set(entry.automationId, tally);
      }
      return [...tallies.values()];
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
      // Rows that never got an explicit window still expire 24h after they
      // were created - Meta's opening window cannot outlive that. The open
      // states are listed (not "not in terminal") so the (state, window)
      // index can serve the sweep.
      const createdCutoff = new Date(nowDate.getTime() - MESSAGING_WINDOW_MS);
      const where: Prisma.AutomationParticipantWhereInput = {
        state: { in: ["COMMENT_MATCHED", "OPENING_SENT", "OPTED_IN", "FOLLOW_REQUIRED", "FOLLOW_VERIFIED"] },
        OR: [
          { messagingWindowExpiresAt: { not: null, lte: nowDate } },
          { messagingWindowExpiresAt: null, createdAt: { lte: createdCutoff } },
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
          RETURNING *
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
      const current = await client.automationContact.findUniqueOrThrow({
        where: {
          workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId },
        },
      });
      const updated = await client.automationContact.update({
        where: { id: current.id },
        data: {
          suppressedAt: current.suppressedAt ?? new Date(atIso),
          state: current.email ? "CAPTURED" : "NONE",
          awaitingAutomationId: null,
          awaitingSince: null,
          awaitingFields: Prisma.DbNull,
          tags: current.tags.includes("opted_out") ? undefined : { push: "opted_out" },
          lastSeenAt: new Date(Math.max(new Date(atIso).getTime(), current.lastSeenAt.getTime())),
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

    async countCapturedContacts(workspaceId) {
      return client.automationContact.count({
        where: { workspaceId, state: { in: CAPTURED_STATES }, email: { not: null } },
      });
    },

    async countEmailCaptureFunnel(workspaceId, automationId, sinceIso) {
      const since = new Date(sinceIso);
      // "Messaged" counts people, not sends: one person who triggers the
      // automation three times was still messaged once.
      const [messaged, asked, captured] = await Promise.all([
        client.$queryRaw<Array<{ count: number }>>(Prisma.sql`
          SELECT COUNT(DISTINCT "recipientId")::int AS count
          FROM "OutboundDelivery"
          WHERE "workspaceId" = ${workspaceId}
            AND "kind" = 'CLASSIC_ACTION'
            AND "createdAt" >= ${since}
            AND "automationId" = ${automationId}
            AND "state" = 'SENT'
            AND "recipientId" IS NOT NULL
        `),
        client.automationContact.count({ where: { workspaceId, emailRequestedBy: automationId, emailRequestedAt: { gte: since } } }),
        client.automationContact.count({ where: { workspaceId, emailCapturedBy: automationId, emailCapturedAt: { gte: since } } }),
      ]);
      return { messaged: messaged[0]?.count ?? 0, asked, captured };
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
      const current = await client.automationContact.findUnique({
        where: {
          workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId },
        },
      });
      if (!current) return null;
      // Manual tags replace previous manual tags; automatic labels always survive.
      const automatic = current.tags.filter((tag) => (AUTOMATIC_CONTACT_TAGS as readonly string[]).includes(tag));
      const manual = [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))]
        .filter((tag) => !(AUTOMATIC_CONTACT_TAGS as readonly string[]).includes(tag))
        .slice(0, 20);
      const updated = await client.automationContact.update({
        where: { id: current.id },
        data: { tags: [...automatic, ...manual] },
      });
      return mapContact(updated);
    },

    async addContactTags(workspaceId, instagramAccountId, igScopedUserId, tags) {
      const current = await client.automationContact.findUnique({
        where: {
          workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId },
        },
      });
      if (!current) return null;
      const merged = [...new Set([...current.tags, ...tags.map((t) => t.trim().toLowerCase()).filter(Boolean)])].slice(0, 30);
      if (merged.length === current.tags.length) return mapContact(current);
      const updated = await client.automationContact.update({
        where: { id: current.id },
        data: { tags: merged },
      });
      return mapContact(updated);
    },

    async bumpContactScore(workspaceId, instagramAccountId, igScopedUserId, delta) {
      const current = await client.automationContact.findUnique({
        where: {
          workspaceId_instagramAccountId_igScopedUserId: { workspaceId, instagramAccountId, igScopedUserId },
        },
      });
      if (!current) return -1;
      const updated = await client.automationContact.update({
        where: { id: current.id },
        data: { score: Math.min(Math.max(current.score + delta, 0), 9999) },
      });
      return updated.score;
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

    async updateContactProfile(workspaceId, contactId, patch) {
      const current = await client.automationContact.findFirst({ where: { id: contactId, workspaceId } });
      if (!current) return null;
      const data: Prisma.AutomationContactUncheckedUpdateInput = {};
      let scoreDelta = 0;
      if (patch.leadStatus && patch.leadStatus !== current.leadStatus) {
        data.leadStatus = patch.leadStatus;
        scoreDelta = LEAD_STATUS_SCORE_DELTA[patch.leadStatus] - LEAD_STATUS_SCORE_DELTA[current.leadStatus];
      }
      if (patch.assigneeUserId !== undefined) {
        data.assigneeUserId = patch.assigneeUserId || null;
      }
      if (patch.notes !== undefined) {
        const trimmed = patch.notes?.trim();
        data.notes = trimmed ? trimmed.slice(0, 4000) : null;
      }
      if (patch.sourceAutomationId !== undefined) {
        data.sourceAutomationId = patch.sourceAutomationId || null;
      }
      if (Object.keys(data).length === 0 && scoreDelta === 0) return mapContact(current);
      if (scoreDelta !== 0) {
        data.score = Math.min(Math.max(current.score + scoreDelta, 0), 9999);
      }
      const updated = await client.automationContact.update({ where: { id: current.id }, data });
      return mapContact(updated);
    },

    async countContactsByLeadStatus(workspaceId, search) {
      if (search?.text.trim()) {
        const matched = await client.$queryRaw<{ leadStatus: LeadStatus; count: bigint | number }[]>(Prisma.sql`
          SELECT c."leadStatus" AS "leadStatus", COUNT(*) AS "count"
          FROM "AutomationContact" c
          WHERE c."workspaceId" = ${workspaceId} AND ${contactSearchSql(search)}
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
      if (options.search?.text.trim()) {
        // Tags are a text[] and need a substring match per element, which
        // Prisma's filters cannot express - so the search is one raw query,
        // workspace-scoped and with every value bound as a parameter.
        const conditions: Prisma.Sql[] = [Prisma.sql`c."workspaceId" = ${workspaceId}`, contactSearchSql(options.search)];
        if (options.leadStatus) conditions.push(Prisma.sql`c."leadStatus" = CAST(${options.leadStatus} AS "LeadStatus")`);
        if (after) {
          const at = new Date(after.lastSeenAt);
          conditions.push(Prisma.sql`(c."lastSeenAt" < ${at} OR (c."lastSeenAt" = ${at} AND c."id" > ${after.id}))`);
        }
        const rows = await client.$queryRaw<Parameters<typeof mapContact>[0][]>(Prisma.sql`
          SELECT c.* FROM "AutomationContact" c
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
      const conditions: Prisma.Sql[] = [Prisma.sql`c."workspaceId" = ${workspaceId}`, Prisma.sql`c."lastInboundAt" IS NOT NULL`];
      if (query.status) conditions.push(Prisma.sql`c."inboxStatus" = ${query.status}`);
      if (query.unread !== undefined) conditions.push(query.unread ? unreadSql : Prisma.sql`NOT ${unreadSql}`);
      if (query.assignment === "mine") conditions.push(Prisma.sql`c."assigneeUserId" = ${query.currentUserId ?? ""}`);
      if (query.assignment === "unassigned") conditions.push(Prisma.sql`c."assigneeUserId" IS NULL`);
      if (query.favorite !== undefined) conditions.push(Prisma.sql`c."inboxFavorite" = ${query.favorite}`);
      if (query.label) conditions.push(Prisma.sql`${query.label.toLowerCase()} = ANY(c."tags")`);
      if (query.reminder === "due") conditions.push(Prisma.sql`c."inboxReminderAt" IS NOT NULL AND c."inboxReminderAt" <= ${new Date(query.now)}`);
      if (query.reminder === "scheduled") conditions.push(Prisma.sql`c."inboxReminderAt" > ${new Date(query.now)}`);
      if (query.query?.trim()) {
        const pattern = `%${query.query.trim()}%`;
        conditions.push(Prisma.sql`(
          c."igScopedUserId" ILIKE ${pattern}
          OR COALESCE(c."email", '') ILIKE ${pattern}
          OR c."tags"::text ILIKE ${pattern}
          OR COALESCE(c."lastInboundPreview", '') ILIKE ${pattern}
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
      };
      const rows = await client.$queryRaw<RawRow[]>(Prisma.sql`
        SELECT c.*,
          c."lastInboundAt" AS "latestInboundAt",
          c."lastInboundPreview" AS "preview",
          ${unreadSql} AS "unread"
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
          ? { lastMessageDirection: row.lastMessageDirection }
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

    async listRecentWebhookEvents(workspaceId, limit, eventType) {
      const records = await client.webhookEvent.findMany({
        where: { workspaceId, ...(eventType ? { eventType } : {}) },
        orderBy: [{ receivedAt: "desc" }, { id: "asc" }],
        take: limit,
      });
      return records.map((record) => ({
        id: record.id,
        providerEventId: record.providerEventId,
        eventType: record.eventType,
        receivedAt: record.receivedAt.toISOString(),
        ...(record.processedAt ? { processedAt: record.processedAt.toISOString() } : {}),
        payload: record.payload as Record<string, unknown>,
      }));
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

    async listAutomationVersions(workspaceId, automationId, limit) {
      const records = await client.automationVersion.findMany({
        where: { automationId, workspaceId },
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

    async restoreAutomationVersion(workspaceId, automationId, versionId, restoredBy) {
      // One Serializable transaction: the pre-restore snapshot, its version
      // number and the overwrite either all land or none do, and a concurrent
      // edit or restore forces a retry instead of interleaving.
      const updated = await withSerializationRetry(() => client.$transaction(async (transaction) => {
        const current = await transaction.automation.findFirst({ where: { id: automationId, workspaceId } });
        if (!current) return null;
        const target = await transaction.automationVersion.findFirst({
          where: { id: versionId, automationId, workspaceId },
        });
        if (!target) return null;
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
            priority: target.priority,
            ...(target.activatedAt ? { activatedAt: target.activatedAt } : { activatedAt: null }),
            ...(target.boundMediaId ? { boundMediaId: target.boundMediaId } : { boundMediaId: null }),
            ...(target.instagramAccountId ? { instagramAccountId: target.instagramAccountId } : { instagramAccountId: null }),
            ...(target.facebookPageId ? { facebookPageId: target.facebookPageId } : { facebookPageId: null }),
          },
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
      return updated ? mapAutomation(updated) : null;
    },

    async createSequence(workspaceId, input) {
      const created = await client.automationSequence.create({
        data: {
          id: createId("sequence"),
          workspaceId,
          name: input.name.trim(),
          status: input.status,
          steps: input.steps,
          ...(input.sourceAutomationId ? { sourceAutomationId: input.sourceAutomationId } : {}),
        },
      });
      return mapSequenceRow(created);
    },

    async getSequence(workspaceId, id) {
      const record = await client.automationSequence.findFirst({ where: { workspaceId, id } });
      if (!record) return null;
      return mapSequenceRow(record);
    },

    async updateSequence(workspaceId, id, patch) {
      const updated = await client.automationSequence.updateMany({
        where: { workspaceId, id },
        data: {
          ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.steps !== undefined ? { steps: patch.steps } : {}),
          ...(patch.sourceAutomationId !== undefined ? { sourceAutomationId: patch.sourceAutomationId || null } : {}),
        },
      });
      if (updated.count === 0) return null;
      return this.getSequence(workspaceId, id);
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
        by: ["sequenceId"],
        where: { workspaceId, state: { not: "CANCELLED" } },
        _count: { _all: true },
      });
      return grouped.map((entry) => ({ sequenceId: entry.sequenceId, count: entry._count._all }));
    },

    async enrollContactInSequence(workspaceId, sequenceId, contactId, firstDelayHours, nowIso) {
      const [sequence, contact] = await Promise.all([
        client.automationSequence.findFirst({ where: { id: sequenceId, workspaceId } }),
        client.automationContact.findFirst({ where: { id: contactId, workspaceId } }),
      ]);
      if (!sequence || !contact) return { created: false };
      const existing = await client.sequenceEnrollment.findUnique({
        where: { sequenceId_contactId: { sequenceId, contactId } },
      });
      if (existing) return { created: false };
      try {
        await client.sequenceEnrollment.create({
          data: {
            id: createId("enrollment"),
            workspaceId,
            sequenceId,
            contactId,
            nextSendAt: new Date(Date.parse(nowIso) + firstDelayHours * 3_600_000),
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
          ...(input.total > 0 ? {} : { completedAt: new Date() }),
        },
      });
      return mapBroadcastRow(created);
    },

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
        await transaction.broadcast.updateMany({
          where: { id: broadcastId, workspaceId, status: { not: "CANCELLED" } },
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

    async setMessagingWindow(workspaceId, window) {
      await client.workspace.update({
        where: { id: workspaceId },
        data: window
          ? { quietStartHour: window.startHour, quietEndHour: window.endHour, timezone: window.timezone }
          : { quietStartHour: null, quietEndHour: null, timezone: null },
      });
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
          SELECT * FROM "WorkspaceOnboarding" WHERE "workspaceId" = ${workspaceId} FOR UPDATE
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
      // Only people inside Meta's 24-hour window can be messaged at all, so the
      // cap is spent on them - most recently active first - instead of on the
      // newest contact rows, most of which the runner would skip.
      const where: Prisma.AutomationContactWhereInput = {
        workspaceId,
        suppressedAt: null,
        lastInboundAt: { gte: new Date(now.getTime() - MESSAGING_WINDOW_MS) },
        ...(cutoff ? { lastSeenAt: { lt: cutoff } } : {}),
        ...(segment === "captured_email" ? { state: { in: CAPTURED_STATES }, email: { not: null } } : {}),
      };
      const [recipients, totalEligible] = await Promise.all([
        client.automationContact.findMany({
          where,
          orderBy: [{ lastInboundAt: "desc" }, { id: "asc" }],
          take: limit,
          select: { igScopedUserId: true, instagramAccountId: true },
        }),
        client.automationContact.count({ where }),
      ]);
      return { recipients, totalEligible };
    },

    async cancelBroadcast(workspaceId, id) {
      return client.$transaction(async (transaction) => {
        const now = new Date();
        const changed = await transaction.broadcast.updateMany({
          where: { id, workspaceId, status: { in: ["PENDING", "RUNNING"] } },
          data: { status: "CANCELLED", cancelledAt: now, completedAt: now, version: { increment: 1 } },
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
      const record = await client.trackedLink.create({
        data: {
          id: input.id ?? createId("tlink"),
          workspaceId,
          slug: input.slug,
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
        },
      }).catch((error: unknown) => {
        // Slugs are globally unique (one public /r/ namespace). Surface the
        // unique violation with the same message the memory repository uses so
        // /api/links maps it to 409 instead of a generic 500.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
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

    async listTrackedLinks(workspaceId, limit) {
      const records = await client.trackedLink.findMany({
        where: { workspaceId },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        take: limit,
      });
      return records.map(mapTrackedLink);
    },

    async deleteTrackedLink(workspaceId, id) {
      const result = await client.trackedLink.deleteMany({ where: { workspaceId, id } });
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
      const [total, last, countryRows] = await Promise.all([
        client.trackedLinkClick.count({ where: { linkId: id } }),
        client.trackedLinkClick.findFirst({ where: { linkId: id }, orderBy: { clickedAt: "desc" } }),
        client.trackedLinkClick.groupBy({
          by: ["country"],
          where: { linkId: id, country: { not: null } },
          _count: { _all: true },
        }),
      ]);
      // Unique clicks are deduplicated via the salted IP hash.
      const uniqueRows = await client.trackedLinkClick.groupBy({
        by: ["ipHash"],
        where: { linkId: id },
        _count: { _all: true },
      });
      const stats: TrackedLinkStats = {
        link: mapTrackedLink(link),
        totalClicks: total,
        uniqueClicks: uniqueRows.length,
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
