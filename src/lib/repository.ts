import type { WorkspaceMembershipStore } from "./auth/membership";
import type { PauseReason } from "./automation/pause-reason";
import type { BroadcastClosedReason, BroadcastRecipient, BroadcastStartStore } from "./broadcast-store";
import type { ReplyExportStore } from "./reply-export";
import type { ParticipantFunnelSummary } from "./automation/activity-summary";
import type { ReplyCounts, ReplyOutcome } from "./reply-counts";
import type { FlowDefinition, MediaSnapshot } from "./automation/types";
import type { AnswerSource, CaptureQuestion, ContactAnswer } from "./contact-answers";
import type { ContactProfileBase, ContactProfilePatch } from "./contact-changes";
import type { ContactFilter } from "./contact-filter";

export type AutomationStatus = "DRAFT" | "ACTIVE" | "PAUSED";
export type AutomationProvider = "INSTAGRAM" | "FACEBOOK";
export type ConnectionStatus = "CONNECTED" | "DISCONNECTED" | "EXPIRED";
export type ExecutionStatus = "PROCESSING" | "SENT" | "SKIPPED" | "FAILED";
export type ExecutionDispatchStatus = "CLAIMED" | "DISPATCHING";
export type OutboundDeliveryState =
  | "PENDING"
  | "CLAIMED"
  | "SENT"
  | "FAILED"
  | "UNKNOWN"
  | "CANCELLED";
export type OutboundDeliveryResultCode =
  | "DELIVERED"
  | "PROVIDER_REJECTED"
  | "RETRYABLE_REJECTION"
  | "SUPPRESSED"
  | "WINDOW_CLOSED"
  | "AMBIGUOUS";
export type OutboundDeliveryKind =
  | "CLASSIC_ACTION"
  | "EMAIL_CAPTURE"
  | "CAMPAIGN_ACTION"
  | "SEQUENCE_STEP"
  | "BROADCAST_RECIPIENT"
  | "LEAD_EMAIL"
  | "LEAD_WEBHOOK"
  | "FLOW_FOLLOWUP"
  | "MANUAL_INBOX";
export type ParticipantState =
  | "COMMENT_MATCHED" | "OPENING_SENT" | "OPTED_IN" | "FOLLOW_REQUIRED"
  | "FOLLOW_VERIFIED" | "LINK_SENT" | "EXPIRED" | "FAILED";

export type AutomationRecord = {
  id: string;
  workspaceId: string;
  provider: AutomationProvider;
  /** igUserId this automation is pinned to; undefined = all connected accounts. */
  instagramAccountId?: string;
  /** Facebook Page this automation is pinned to. Mutually exclusive with
   * instagramAccountId: an automation pins to one channel or the other, never
   * both. The runner treats the two columns as separate dispatch keys. */
  facebookPageId?: string;
  name: string;
  status: AutomationStatus;
  version: number;
  definition: FlowDefinition;
  activatedAt?: string;
  boundMediaId?: string;
  /** Higher priority automations are evaluated first. Default 0. */
  priority: number;
  /** Set while the automation is paused; see ./automation/pause-reason. */
  pausedAt?: string;
  pausedReason?: PauseReason;
  createdAt: string;
  updatedAt: string;
};

/** Append-only snapshot of an automation's full state. The activation-time
 * fields (status, activatedAt, boundMediaId, priority, instagramAccountId) are
 * stored so a `restoreAutomationVersion` round-trip is exact: otherwise a
 * campaign restored from a pre-edit snapshot would silently lose its
 * next-media binding and (with the publishedAt > activatedAt check) re-bind to
 * the next-published post instead of the originally targeted one. */
export type AutomationVersionRecord = {
  id: string;
  automationId: string;
  workspaceId: string;
  version: number;
  name: string;
  definition: FlowDefinition;
  status: AutomationStatus;
  priority: number;
  activatedAt?: string;
  boundMediaId?: string;
  instagramAccountId?: string;
  facebookPageId?: string;
  /** Channel at snapshot time; absent on snapshots that predate the column. */
  provider?: AutomationProvider;
  snapshotBy?: string;
  snapshotAt: string;
};

/**
 * The channel a restore puts the automation back on. Snapshots taken before
 * AutomationVersion.provider existed fall back to their pin columns; an
 * unpinned legacy snapshot keeps the automation's current channel.
 */
export function resolveSnapshotProvider(
  snapshot: Pick<AutomationVersionRecord, "provider" | "instagramAccountId" | "facebookPageId">,
  currentProvider: AutomationProvider,
): AutomationProvider {
  if (snapshot.provider) return snapshot.provider;
  if (snapshot.facebookPageId) return "FACEBOOK";
  if (snapshot.instagramAccountId) return "INSTAGRAM";
  return currentProvider;
}

export type AutomationParticipantRecord = {
  id: string;
  workspaceId: string;
  automationId: string;
  instagramAccountId: string;
  igScopedUserId?: string;
  /** The commenter's Instagram name, as it came with the comment. */
  username?: string;
  /** Set while this row holds the person's one turn in a campaign that replies once per person. */
  oncePerPersonKey?: string;
  sourceCommentId: string;
  sourceMediaId: string;
  sourceMediaSnapshot: MediaSnapshot;
  matchedKeyword?: string;
  state: ParticipantState;
  publicReplyStatus: string;
  publicReplyProviderId?: string;
  publicReplySentAt?: string;
  publicReplyError?: string;
  openingStatus: string;
  openingProviderId?: string;
  openingSentAt?: string;
  openingError?: string;
  followStatus?: boolean;
  followCheckedAt?: string;
  followCheckError?: string;
  finalDeliveryStatus: string;
  finalProviderId?: string;
  finalDeliveredAt?: string;
  finalDeliveryError?: string;
  messagingWindowExpiresAt?: string;
  recheckCount: number;
  deliveryClickedAt?: string;
  /** A/B opening-message variant label recorded by campaign deliveries ("A", "B", ...). */
  variantLabel?: string;
  /** The same for the link message. */
  deliveryVariantLabel?: string;
  /** When a teammate took over the conversation; the runner skips while set. */
  pausedAt?: string;
  /** Free-form reason captured by the teammate who paused the participant. */
  pausedReason?: string;
  /** Team-member id who paused the participant. */
  pausedByUserId?: string;
  createdAt: string;
  updatedAt: string;
};

export type InstagramConnectionRecord = {
  id: string;
  workspaceId: string;
  igUserId: string;
  /** Meta's other id for the account, which its deauthorize and data deletion callbacks may use. */
  appScopedUserId?: string;
  username: string;
  accessTokenEncrypted: string;
  tokenExpiresAt?: string;
  status: ConnectionStatus;
  connectedAt: string;
  /** Since when it is one account more than the plan allows: connected, but it answers nobody. */
  planLimitedAt?: string;
};

/** An Instagram account (igUserId) or Facebook Page behind an id from one of Meta's callbacks. */
export type MetaAccountMatch = { accountId: string; connected: boolean };

export class InstagramAccountOwnershipError extends Error {
  readonly code = "INSTAGRAM_ACCOUNT_ALREADY_CONNECTED";

  constructor() {
    super("This Instagram account is already connected to another workspace");
    this.name = "InstagramAccountOwnershipError";
  }
}

export type FacebookPageConnectionRecord = {
  id: string;
  workspaceId: string;
  pageId: string;
  pageName: string;
  facebookUserId?: string;
  accessTokenEncrypted: string;
  tokenExpiresAt?: string;
  status: ConnectionStatus;
  connectedAt: string;
  /** As on an Instagram account. */
  planLimitedAt?: string;
};

export type ClaimFacebookReplyRecipientInput = {
  automationId: string;
  pageId: string;
  senderId: string;
  eventId: string;
  claimedAt: string;
  claimExpiresAt: string;
};

export class FacebookPageOwnershipError extends Error {
  readonly code = "FACEBOOK_PAGE_ALREADY_CONNECTED";

  constructor() {
    super("This Facebook Page is already connected to another workspace");
    this.name = "FacebookPageOwnershipError";
  }
}

export type ExecutionRecord = {
  id: string;
  workspaceId: string;
  automationId: string;
  externalEventId: string;
  dedupeKey: string;
  status: ExecutionStatus;
  dispatchStatus: ExecutionDispatchStatus;
  dispatchOwner?: string;
  dispatchStartedAt?: string;
  dispatchLeaseExpiresAt?: string;
  reason?: string;
  providerMessageId?: string;
  providerRecipientId?: string;
  createdAt: string;
};

export type OutboundDeliveryRecord = {
  id: string;
  deliveryKey: string;
  workspaceId: string;
  kind: OutboundDeliveryKind;
  recipientId?: string;
  instagramAccountId?: string;
  automationId?: string;
  participantId?: string;
  sequenceEnrollmentId?: string;
  broadcastId?: string;
  payload: Record<string, unknown>;
  state: OutboundDeliveryState;
  retryable: boolean;
  resultCode?: OutboundDeliveryResultCode;
  claimOwner?: string;
  claimExpiresAt?: string;
  attemptCount: number;
  providerMessageId?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  sentAt?: string;
};

export type EnsureOutboundDeliveryInput = Omit<
  OutboundDeliveryRecord,
  | "id"
  | "state"
  | "retryable"
  | "resultCode"
  | "claimOwner"
  | "claimExpiresAt"
  | "attemptCount"
  | "providerMessageId"
  | "lastError"
  | "createdAt"
  | "updatedAt"
  | "sentAt"
>;

export type OutboundDeliveryClaimResult =
  | { claimed: true; record: OutboundDeliveryRecord }
  | { claimed: false; record: OutboundDeliveryRecord };

export type PrepareOutboundDeliveryInput = EnsureOutboundDeliveryInput & {
  owner: string;
  leaseUntil: string;
  periodStart: string;
  monthlyLimit: number | null;
};

export type PrepareOutboundDeliveryResult =
  | { status: "CLAIMED"; record: OutboundDeliveryRecord }
  | { status: "TERMINAL"; record: OutboundDeliveryRecord }
  | { status: "BUSY"; record: OutboundDeliveryRecord }
  | { status: "QUOTA_REJECTED"; record: OutboundDeliveryRecord };

export type AutomationDailySendCounterRecord = {
  automationId: string;
  utcDate: string;
  reserved: number;
  updatedAt: string;
};

export type CreateAutomationInput = {
  /** Caller-chosen id, for idempotent creates (the API derives it from the
   * request's idempotency key). A second create with the same id fails with
   * a unique violation instead of making a duplicate. Omitted: a fresh id. */
  id?: string;
  /** Required at API boundaries. Optional only for legacy repository callers,
   * which are deterministically treated as Instagram unless Page-pinned. */
  provider?: AutomationProvider;
  name: string;
  definition: FlowDefinition;
  instagramAccountId?: string;
  facebookPageId?: string;
  priority?: number;
  status?: Extract<AutomationStatus, "DRAFT" | "ACTIVE">;
  activatedAt?: string;
  boundMediaId?: string;
};

export type CreateBroadcastInput = {
  /** Caller-chosen id (see CreateAutomationInput.id). Omitted: a fresh id. */
  id?: string;
  name: string;
  text: string;
  segment: BroadcastSegment;
  total: number;
  status?: BroadcastStatus;
  /** When it is due; the people are chosen then (see broadcast-store.ts). */
  startsAt?: string;
  /** False when none of the month's broadcasts was taken for it (nobody to send to). */
  countsTowardMonth?: boolean;
};

export type UpdateAutomationInput = Partial<Pick<AutomationRecord, "name" | "status" | "definition" | "activatedAt" | "priority">> & {
  provider?: AutomationProvider;
  boundMediaId?: string | null;
  /** Pin/unpin the automation: a string pins it to that account, null unpins it. */
  instagramAccountId?: string | null;
  /** Pin/unpin the automation to a Facebook Page. Mutually exclusive with
   * instagramAccountId; setting both on the same request is rejected by the
   * route. */
  facebookPageId?: string | null;
  /** Why this change pauses it. Only read together with status "PAUSED"; "customer" when left out. */
  pausedReason?: PauseReason;
};

/** A lasting "do not message" record for one person on one Instagram account. */
export type MessagingOptOutRecord = {
  workspaceId: string;
  instagramAccountId: string;
  igScopedUserId: string;
  source: "stop" | "contact_deleted";
  optedOutAt: string;
};

export type CreateParticipantInput = Pick<
  AutomationParticipantRecord,
  "workspaceId" | "automationId" | "instagramAccountId" | "sourceCommentId" | "sourceMediaId" | "sourceMediaSnapshot"
> & Partial<Omit<AutomationParticipantRecord, "id" | "workspaceId" | "automationId" | "instagramAccountId" | "sourceCommentId" | "sourceMediaId" | "sourceMediaSnapshot" | "createdAt" | "updatedAt">>;

export type ParticipantPatch = Partial<Pick<
  AutomationParticipantRecord,
  "igScopedUserId" | "matchedKeyword" | "state" | "publicReplyStatus" | "publicReplyProviderId" | "publicReplySentAt" | "publicReplyError" | "openingStatus" | "openingProviderId" | "openingSentAt" | "openingError" | "followStatus" | "followCheckedAt" | "followCheckError" | "finalDeliveryStatus" | "finalProviderId" | "finalDeliveredAt" | "finalDeliveryError" | "deliveryClickedAt" | "messagingWindowExpiresAt" | "recheckCount" | "variantLabel" | "deliveryVariantLabel"
>> & {
  /** Takes the person's one turn, unless another row holds it: then nothing changes. Null gives it back. */
  oncePerPersonKey?: string | null;
};

/** Comments matched on one post, and how many people got the link and opened it. */
export type MediaPerformance = { mediaId: string; matched: number; delivered: number; clicked: number };

/**
 * Workspace-wide registry of people who interacted with a connected Instagram account.
 * Doubles as the "have we seen this sender before" source for first_contact triggers and
 * the store for emails captured by DM email-capture flows.
 */
export type ContactState = "NONE" | "AWAITING_EMAIL" | "AWAITING_FIELD" | "CAPTURED";

/** States of a contact whose email address counts as captured: the form's other questions may still be open. */
export const CAPTURED_STATES: ContactState[] = ["CAPTURED", "AWAITING_FIELD"];

/** Mini-CRM pipeline stage for a contact. */
export type LeadStatus = "NEW" | "ENGAGED" | "QUALIFIED" | "CUSTOMER";
export type InboxStatus = "OPEN" | "CLOSED";

export const LEAD_STATUSES: readonly LeadStatus[] = ["NEW", "ENGAGED", "QUALIFIED", "CUSTOMER"];

/** Score delta applied when a contact's lead status advances. */
export const LEAD_STATUS_SCORE_DELTA: Record<LeadStatus, number> = {
  NEW: 0,
  ENGAGED: 3,
  QUALIFIED: 8,
  CUSTOMER: 15,
};

export type AutomationContactRecord = {
  id: string;
  workspaceId: string;
  instagramAccountId: string;
  igScopedUserId: string;
  /** Instagram handle without "@", when known. */
  instagramUsername?: string;
  email?: string;
  state: ContactState;
  /** Automation that asked for the email while state is AWAITING_EMAIL. */
  awaitingAutomationId?: string;
  awaitingSince?: string;
  /** Invalid email replies received while awaiting (retry budget). */
  attempts: number;
  /** Answers collected by conversational field questions, keyed by field id. */
  fields?: Record<string, string>;
  /** The same answers with the question each one answers; older ones are only in `fields`. */
  fieldAnswers?: ContactAnswer[];
  /** Remaining questions while state is AWAITING_FIELD. */
  awaitingFields?: { id: string; question: string; kind?: "text" | "email" | "phone" | "number"; exitKeywords?: string[] }[];
  /** Set when the person opted out (STOP/unsubscribe); every automated send is skipped. */
  suppressedAt?: string;
  /** Automations stay silent for this person until then (a teammate replied by hand). */
  automationsPausedUntil?: string;
  /** Why automations are paused ("manual_reply" or a handoff reason). */
  automationsPausedReason?: string;
  /** When that pause began, and the teammate (user id) who set it, when known. */
  automationsPausedAt?: string;
  automationsPausedBy?: string;
  /** Manual + automatic labels ("email_captured", "opted_out", "clicked", ...). */
  tags: string[];
  /** Engagement score; the repository bumps it on notable interactions. */
  score: number;
  /** Mini-CRM pipeline stage. */
  leadStatus: LeadStatus;
  /** Team member currently responsible for this contact. Null = unassigned. */
  assigneeUserId?: string;
  /** Free-form internal notes. */
  notes?: string;
  /** Automation that first brought this contact into the workspace. */
  sourceAutomationId?: string;
  /** Human-inbox workflow state; independent from opt-out/suppression. */
  inboxStatus: InboxStatus;
  inboxFavorite: boolean;
  inboxReminderAt?: string;
  inboxLastReadAt?: string;
  /** Automation that last asked this person for an email, and when. */
  emailRequestedBy?: string;
  emailRequestedAt?: string;
  /** Automation that captured this person's email, and when. */
  emailCapturedBy?: string;
  emailCapturedAt?: string;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
};

/** One email-capture automation's funnel, in people. */
export type EmailCaptureFunnelCounts = { asked: number; captured: number };

export type InboxContactSort = "newest" | "oldest" | "unread";
export type InboxContactQuery = {
  limit: number;
  cursor?: string;
  query?: string;
  status?: InboxStatus;
  unread?: boolean;
  assignment?: "mine" | "unassigned";
  currentUserId?: string;
  favorite?: boolean;
  label?: string;
  reminder?: "due" | "scheduled";
  /** Only chats with this connected Instagram account. */
  accountId?: string;
  /** Only this person, also when they have not written yet. */
  contactId?: string;
  sort: InboxContactSort;
  now: string;
};
export type InboxContactRow = {
  record: AutomationContactRecord;
  preview: string;
  latestInboundAt?: string;
  unread: boolean;
  /**
   * Who spoke last: the person (INBOUND) or the workspace, by hand or by an
   * automation (OUTBOUND). Sends that answer nothing (answersTheChat) do not
   * count while they are all that went out since the person wrote. Undefined
   * when no history is left to tell.
   */
  lastMessageDirection?: "INBOUND" | "OUTBOUND";
};
export type InboxContactPage = { rows: InboxContactRow[]; nextCursor?: string };

/**
 * Directory search (Contacts page, ⌘K palette). `text` matches, case-
 * insensitively and as a plain substring (no wildcards), the Instagram
 * handle, the email or any tag. `assigneeUserIds` also matches contacts owned
 * by those members (the route resolves owner emails to ids).
 */
export type ContactSearch = { text: string; assigneeUserIds?: string[] };

/** True when `contact` answers `search` - the rule both repositories apply. */
export function contactMatchesSearch(
  contact: Pick<AutomationContactRecord, "instagramUsername" | "email" | "tags" | "assigneeUserId">,
  search: ContactSearch,
): boolean {
  const needle = search.text.trim().toLowerCase();
  if (!needle) return true;
  if (contact.assigneeUserId && search.assigneeUserIds?.includes(contact.assigneeUserId)) return true;
  return [contact.instagramUsername ?? "", contact.email ?? "", ...contact.tags].some((value) => value.toLowerCase().includes(needle));
}

/** What an inbox search looks for: `name` in the person's own details ("@aanya" as shown), `text` in their latest message. */
export function inboxSearchTerms(query: string | undefined): { name: string; text: string } | null {
  const text = query?.trim() ?? "";
  const name = text.replace(/^@+/, "").trim();
  return name ? { name, text } : null;
}

/** `text` as an ILIKE pattern: %, _ and \ match themselves (ESCAPE '\'). */
export function containsPattern(text: string): string {
  return `%${text.trim().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}
export type InboxRecordPage<T> = { records: T[]; nextCursor?: string };

/** A chat somebody gave to a teammate who has not opened it yet. */
export type AssignmentNoticeRecord = {
  contactId: string;
  username?: string;
  byUserId?: string;
  reason?: string;
  createdAt: string;
};
export type InboxStatePatch =
  | { action: "mark_read"; readAt: string }
  | { action: "set_status"; status: InboxStatus }
  | { action: "set_favorite"; favorite: boolean }
  | { action: "set_reminder"; reminderAt: string | null }
  | { action: "set_assignment"; assigneeUserId: string | null };

/** Labels set automatically by the engine; manual tag editing never removes them. */
export const AUTOMATIC_CONTACT_TAGS = ["email_captured", "opted_out", "clicked"] as const;

/** A branded short link, optionally with UTM params and a conversion callback. */
export type TrackedLinkRecord = {
  id: string;
  workspaceId: string;
  slug: string;
  destination: string;
  expiresAt?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  conversionUrl?: string;
  notes?: string;
  createdByUserId?: string;
  /** Set by the owner console to take a link offline; public lookups skip it. */
  disabledAt?: string;
  /** Set when the workspace deleted the link: offline, but its clicks and its name stay. */
  deletedAt?: string;
  createdAt: string;
  updatedAt: string;
};

/** One click on a tracked link. The raw IP is never stored. */
export type TrackedLinkClickRecord = {
  id: string;
  linkId: string;
  workspaceId: string;
  ipHash: string;
  userAgent?: string;
  country?: string;
  clickedAt: string;
};

/** Roll-up analytics for a single tracked link. */
export type TrackedLinkStats = {
  link: TrackedLinkRecord;
  totalClicks: number;
  uniqueClicks: number;
  lastClickedAt?: string;
  topCountries: { country: string; count: number }[];
};

/** Marks the sender as seen; `created` is true when this was their first interaction. */
export type TouchContactResult = { created: boolean; record: AutomationContactRecord };

/** A sender found in recent activity, with the first and last time they were seen there. */
export type ContactReconcileCandidate = {
  instagramAccountId: string;
  igScopedUserId: string;
  firstSeenAt: string;
  lastSeenAt: string;
};

export type CapturedContactSummary = {
  id: string;
  email: string;
  instagramAccountId: string;
  automationId?: string;
  capturedAt: string;
};

/** One row in a contact's interaction timeline, newest first. */
export type ContactTimelineEntry = {
  id: string;
  kind: "interaction" | "email_captured" | "opted_out" | "sequence";
  at: string;
  label: string;
  detail?: string;
};

export type HelpSearchRecord = {
  id: string;
  workspaceId: string;
  query: string;
  resultCount: number;
  createdAt: string;
};

export type HelpFeedbackRecord = {
  id: string;
  workspaceId: string;
  articleKey: string;
  helpful: boolean;
  createdAt: string;
};

/** Per-variant A/B performance for one campaign. */
export type VariantPerformance = {
  variant: string;
  participants: number;
  delivered: number;
  clicked: number;
};

/** Persisted webhook activity for the workspace inbox. */
export type WebhookEventRecord = {
  id: string;
  providerEventId: string;
  eventType: string;
  receivedAt: string;
  processedAt?: string;
  payload: Record<string, unknown>;
};

export type RecordWebhookEventInput = {
  providerEventId: string;
  eventType: string;
  receivedAt: string;
  payload: Record<string, unknown>;
};

/** Something an Instagram account received: a message with the person who wrote it, or a comment. */
export type RecordInboundEventInput = RecordWebhookEventInput & {
  /** Decides the workspace. */
  instagramAccountId: string;
  /** Who wrote it, and when. Left out for a comment, which makes nobody a contact. */
  contact?: { igScopedUserId: string; seenAt: string };
};

export type RecordInboundEventResult = {
  workspaceId: string;
  contact?: TouchContactResult;
  /** They took the message back before it was handled: its text is gone and nothing should answer it. */
  unsent: boolean;
};

/** A message the account sent that did not go through the delivery queue. */
export type RecordSentMessageInput = EnsureOutboundDeliveryInput & {
  instagramAccountId: string;
  recipientId: string;
  providerMessageId?: string;
  sentAt: string;
};

/** A message somebody took back in Instagram ("Unsend"). */
export type UnsentMessage = {
  messageId: string;
  accountId: string;
  /** The person in the conversation, whoever of the two took it back. */
  personId: string;
  /** True for a message of the account's own. */
  byAccount: boolean;
  timestamp: number;
};

export type SequenceStep = {
  id: string;
  /** Hours to wait after the previous step (0 = immediately on enrollment). */
  delayHours: number;
  text: string;
};

export type SequenceStatus = "DRAFT" | "ACTIVE" | "PAUSED";

export type AutomationSequenceRecord = {
  id: string;
  workspaceId: string;
  name: string;
  status: SequenceStatus;
  steps: SequenceStep[];
  /** When set, contacts captured by this automation enroll automatically. */
  sourceAutomationId?: string;
  /** Set while it is paused; see ./automation/pause-reason. */
  pausedAt?: string;
  pausedReason?: PauseReason;
  createdAt: string;
  updatedAt: string;
};

/** With a limit (null: unlimited), counting and creating are one step, and one too many is an EntitlementError. */
export type PlanRoom = { limit?: number | null };

/** With a limit on live ones, switching one on beyond it, or on an account over the plan's limit, is an EntitlementError. */
export type ActivePlanRoom = { activeLimit?: number | null };

export type AutomationSequencePatch = Partial<Pick<AutomationSequenceRecord, "name" | "status" | "steps">> & {
  sourceAutomationId?: string | null;
};

export type EnrollmentState = "ACTIVE" | "COMPLETED" | "CANCELLED";

export type SequenceEnrollmentRecord = {
  id: string;
  workspaceId: string;
  sequenceId: string;
  contactId: string;
  currentStepIndex: number;
  nextSendAt?: string;
  state: EnrollmentState;
  enrolledAt: string;
  updatedAt: string;
};

/** People per sequence: `count` is everyone still in it or finished, `stopped` whoever left before the end. */
export type SequenceEnrollmentCount = { sequenceId: string; count: number; finished: number; stopped: number };

/** One scheduler-ready send: enrollment plus everything needed to deliver it. */
export type DueSequenceSend = {
  enrollment: SequenceEnrollmentRecord;
  sequence: AutomationSequenceRecord;
  contact: AutomationContactRecord;
};

/** Optional do-not-disturb window, evaluated in the workspace timezone. */
export type MessagingWindow = { startHour: number; endHour: number; timezone: string };

/**
 * First-time onboarding state for a workspace (the owner's answers). Answers
 * are stored as validated JSON (OnboardingAnswersSchema); `existingWorkspace`
 * marks rows backfilled for workspaces that predate onboarding.
 */
export type WorkspaceOnboardingRecord = {
  workspaceId: string;
  answers: Record<string, unknown>;
  step: number;
  completedAt?: string;
  skippedAt?: string;
  existingWorkspace: boolean;
  inviteDismissedAt?: string;
  planDismissedAt?: string;
  createdAt: string;
  updatedAt: string;
};

/** Fields to change; null clears a timestamp, undefined leaves it alone. Answers replace the stored object. */
export type WorkspaceOnboardingPatch = {
  answers?: Record<string, unknown>;
  step?: number;
  completedAt?: string | null;
  skippedAt?: string | null;
  inviteDismissedAt?: string | null;
  planDismissedAt?: string | null;
};

/** Per-person onboarding: display name and (for team members) their focus. */
export type MemberOnboardingRecord = {
  workspaceId: string;
  email: string;
  displayName?: string;
  focus?: string;
  step: number;
  completedAt?: string;
  skippedAt?: string;
  existingMember: boolean;
  createdAt: string;
  updatedAt: string;
};

export type MemberOnboardingPatch = {
  displayName?: string | null;
  focus?: string | null;
  step?: number;
  completedAt?: string | null;
  skippedAt?: string | null;
};

export type BroadcastSegment =
  | "all_contacts"
  | "captured_email"
  // Win-back: contacts Meta's 24h window has almost certainly closed on. Delivery
  // attempts will mostly be skipped unless the person messaged again recently -
  // these segments exist so owners can see and prune the inactive tail.
  // Legacy, not creatable - see broadcastSegmentCutoff below.
  | "inactive_7d"
  | "inactive_30d";

/** Cutoff instant for a win-back segment: contacts last seen before it qualify. */
/**
 * Recipient cutoff for a segment. The two `inactive_*` values are legacy: they
 * remain in the union so broadcasts created before they were withdrawn still
 * read back, but the API no longer accepts them for new blasts because every
 * recipient they select is outside Meta's 24-hour messaging window.
 */
export function broadcastSegmentCutoff(segment: BroadcastSegment, now: Date): Date | null {
  const days = segment === "inactive_7d" ? 7 : segment === "inactive_30d" ? 30 : 0;
  return days === 0 ? null : new Date(now.getTime() - days * 24 * 60 * 60 * 1_000);
}
export type BroadcastStatus = "PENDING" | "RUNNING" | "COMPLETED" | "CANCELLED";

export type BroadcastRecord = {
  id: string;
  workspaceId: string;
  name: string;
  text: string;
  segment: BroadcastSegment;
  status: BroadcastStatus;
  total: number;
  sent: number;
  failed: number;
  skipped: number;
  createdAt: string;
  completedAt?: string;
  cancelledAt?: string;
  /** When it is due. Missing on broadcasts saved before people were chosen at the start. */
  startsAt?: string;
  /** Every message has been handed to the queue. */
  queuedAt?: string;
  /** Holds none of the month's broadcasts: given back, or never taken. */
  usageReleasedAt?: string;
  /** Why Linkar closed it when nobody cancelled it. */
  closedReason?: BroadcastClosedReason;
};

export type RecordExecutionInput = Omit<ExecutionRecord, "id" | "createdAt" | "dispatchStatus"> & {
  dispatchStatus?: ExecutionDispatchStatus;
};
export type ClaimExecutionInput = Pick<ExecutionRecord, "workspaceId" | "automationId" | "externalEventId" | "dedupeKey">;

/**
 * How long a claimExecution claim (PROCESSING/CLAIMED) is held before another
 * worker may take it over. A worker that dies mid-event would otherwise strand
 * the event forever; the outbound ledger, not this claim, is what prevents a
 * second send of anything that already went out.
 */
export const EXECUTION_CLAIM_LEASE_MS = 5 * 60 * 1_000;

/** Until when (epoch ms) the holder of a claim may still be at it. */
export function executionClaimEndsAt(record: Pick<ExecutionRecord, "dispatchLeaseExpiresAt" | "createdAt">): number {
  return record.dispatchLeaseExpiresAt
    ? Date.parse(record.dispatchLeaseExpiresAt)
    : Date.parse(record.createdAt) + EXECUTION_CLAIM_LEASE_MS;
}

/** A claimExecution claim whose holder never completed or released it within its lease. */
export function isAbandonedExecutionClaim(
  record: Pick<ExecutionRecord, "status" | "dispatchStatus" | "dispatchLeaseExpiresAt" | "createdAt">,
  nowMs = Date.now(),
): boolean {
  return record.status === "PROCESSING" && record.dispatchStatus === "CLAIMED" && executionClaimEndsAt(record) <= nowMs;
}
/**
 * A PROCESSING execution whose claim lease ended at or before `cutoffMs`
 * (claims without a lease count from createdAt). Mirrors the Prisma filter in
 * listStaleExecutionClaims / failStaleExecutionClaim.
 */
export function isStaleExecutionClaim(
  record: Pick<ExecutionRecord, "status" | "dispatchLeaseExpiresAt" | "createdAt">,
  cutoffMs: number,
): boolean {
  if (record.status !== "PROCESSING" || !Number.isFinite(cutoffMs)) return false;
  return record.dispatchLeaseExpiresAt
    ? Date.parse(record.dispatchLeaseExpiresAt) <= cutoffMs
    : Date.parse(record.createdAt) <= cutoffMs;
}

export type ClaimExecutionDispatchInput = ClaimExecutionInput & Required<Pick<
  ExecutionRecord,
  "dispatchOwner" | "dispatchStartedAt" | "dispatchLeaseExpiresAt"
>>;
export type CompleteExecutionResult = Pick<
  RecordExecutionInput,
  "status" | "reason" | "providerMessageId" | "providerRecipientId"
>;

export type RecordExecutionResult =
  | { created: true; record: ExecutionRecord }
  | { created: false; record: ExecutionRecord };

export type DataDeletionRequestRecord = {
  confirmationCode: string;
  signedRequestHash: string;
  status: "PENDING" | "COMPLETED";
  requestedAt: string;
  completedAt?: string;
  /** Missing on requests from before they were recorded first and worked on afterwards. */
  provider?: AutomationProvider;
  /** Who asked, and the accounts or Pages found for them. Both are erased on completion. */
  metaUserId?: string;
  accountIds: string[];
  /** How many accounts or Pages were found. Missing = not looked up yet. */
  matchedAccounts?: number;
  attempts: number;
  lastAttemptAt?: string;
  lastErrorCode?: string;
};

export type OpenDataDeletionInput = {
  provider: AutomationProvider;
  metaUserId: string;
  confirmationCode: string;
  signedRequestHash: string;
};

export type MemberRole = "OWNER" | "ADMIN" | "MEMBER";

export type MemberRecord = {
  id: string;
  workspaceId: string;
  email: string;
  role: MemberRole;
  userId?: string;
};

export type WorkspaceStatus = "ACTIVE" | "SUSPENDED" | "DELETION_PENDING";
export type PlatformUserStatus = "ACTIVE" | "SUSPENDED";

export type WorkspaceLifecycleChange = {
  status: WorkspaceStatus;
  reason: string;
  actorUserId: string;
  at: string;
  deletionScheduledAt?: string;
};

export type ApplicationAccessState = {
  userStatus: PlatformUserStatus;
  workspaceStatus: WorkspaceStatus;
  sessionInvalidBefore: string | null;
  /** Compared with when the session began, not with its latest token. */
  signInInvalidBefore?: string | null;
};

/**
 * Everything session validation needs in one round trip: the membership the
 * caller has open (with the workspace lifecycle status joined in) plus their
 * platform control flags. Replaces the serial
 * listWorkspaceMembershipsByUserId -> getApplicationAccessState pair that
 * put two to three sequential database queries on every authenticated
 * request; the two underlying lookups run in parallel instead.
 */
export type SessionAccessSnapshot = ApplicationAccessState & {
  workspaceId: string;
  email: string;
};

export type PlatformUserControlState = {
  status: PlatformUserStatus;
  sessionInvalidBefore: string | null;
  signInInvalidBefore?: string | null;
};

export type InvitationRecord = {
  id: string;
  workspaceId: string;
  email: string;
  role: Exclude<MemberRole, "OWNER">;
  tokenHash: string;
  invitedByUserId: string;
  expiresAt: string;
  acceptedAt?: string;
  revokedAt?: string;
  createdAt: string;
};

export type CreateInvitationInput = Omit<InvitationRecord, "id" | "acceptedAt" | "revokedAt" | "createdAt">;

export interface AutomationRepository extends WorkspaceMembershipStore, BroadcastStartStore, ReplyExportStore {
  ensureWorkspace(workspaceId: string, ownerEmail: string, ownerUserId?: string): Promise<void>;
  listMembers(workspaceId: string): Promise<MemberRecord[]>;
  listWorkspaceMembershipsByUserId(userId: string): Promise<MemberRecord[]>;
  /**
   * `preferredWorkspaceId` is used when the user is a member there and it is
   * open. Otherwise their first open workspace, and only when none is open
   * the first one of all, so the caller can say why.
   */
  getSessionAccessSnapshot(userId: string, preferredWorkspaceId?: string | null): Promise<SessionAccessSnapshot | null>;
  findWorkspaceIdByMemberUserId(userId: string): Promise<string | null>;
  bindMemberUserId(workspaceId: string, email: string, userId: string): Promise<boolean>;
  setWorkspaceLifecycle(workspaceId: string, change: WorkspaceLifecycleChange): Promise<boolean>;
  getWorkspaceStatus(workspaceId: string): Promise<WorkspaceStatus | null>;
  getApplicationAccessState(userId: string, workspaceId: string): Promise<ApplicationAccessState | null>;
  getPlatformUserControlState(userId: string): Promise<PlatformUserControlState>;
  /**
   * Rejects every session this user started before `at` (password reset, "sign
   * out everywhere"), and every access token issued before it. Supabase's
   * signOut only revokes refresh tokens; already-issued JWTs stay valid until
   * expiry without this.
   */
  revokeUserSessions(userId: string, at: string): Promise<void>;
  getMemberRole(workspaceId: string, email: string): Promise<MemberRole | null>;
  addMember(workspaceId: string, email: string, role: MemberRole, userId?: string): Promise<{ created: boolean }>;
  updateMemberRole(workspaceId: string, email: string, role: MemberRole): Promise<boolean>;
  removeMember(workspaceId: string, email: string): Promise<boolean>;
  /**
   * Replaces the invitation this address already has in the workspace. With a
   * `memberLimit` it throws SeatLimitError when members and open invitations
   * leave no seat.
   */
  createInvitation(input: CreateInvitationInput, memberLimit?: number | null): Promise<InvitationRecord>;
  /** Open ones only, newest first. */
  listInvitations(workspaceId: string): Promise<InvitationRecord[]>;
  findInvitationByTokenHash(tokenHash: string): Promise<InvitationRecord | null>;
  /**
   * Null when it cannot be used any more, or its workspace is not open. With a
   * `memberLimit` it throws SeatLimitError, and stays open, when the team is full.
   */
  acceptInvitation(id: string, now: string, userId?: string, memberLimit?: number | null): Promise<InvitationRecord | null>;
  revokeInvitation(workspaceId: string, id: string): Promise<boolean>;
  countParticipantsByState(workspaceId: string, automationId?: string): Promise<Record<string, number>>;
  /** Returns the number of participants for one sender on a single automation (for once-per-user). */
  countParticipantsBySender(
    automationId: string,
    instagramAccountId: string,
    igScopedUserId: string,
  ): Promise<number>;
  /**
   * Classic (v1) replies this automation sent, or may have sent, to one person:
   * CLASSIC_ACTION ledger rows that are SENT, CLAIMED or UNKNOWN, excluding the
   * rows of `excludeEventId` so a retried first reply is not mistaken for a prior one.
   */
  countClassicRepliesToRecipient(
    workspaceId: string,
    automationId: string,
    instagramAccountId: string,
    recipientId: string,
    excludeEventId: string,
  ): Promise<number>;
  /** When such an automation last replied to this person. Campaigns: see listCommenterParticipants. */
  lastClassicReplyAt(
    workspaceId: string,
    automationId: string,
    /** Null for a Facebook Page: its replies carry no Instagram account. */
    instagramAccountId: string | null,
    recipientId: string,
  ): Promise<string | null>;
  countExecutionsSentSince(automationId: string, sinceIso: string): Promise<number>;
  countParticipantsCreatedSince(workspaceId: string, sinceIso: string): Promise<number>;
  /**
   * Replies sent and people reached (see reply-counts.ts), for days that begin
   * at `dayStarts` (oldest first, an even number) and for each half of them.
   */
  countReplies(workspaceId: string, dayStarts: string[], automationId?: string): Promise<ReplyCounts>;
  /** What became of the replies each automation had to send since then. */
  countReplyOutcomes(workspaceId: string, sinceIso: string, automationId?: string): Promise<ReplyOutcome[]>;
  /** Per-post numbers; `sinceIso` keeps only people who commented from then on. */
  countParticipantsByMedia(workspaceId: string, automationId?: string, sinceIso?: string): Promise<MediaPerformance[]>;
  /**
   * Cumulative funnel for one automation, or the whole workspace when
   * automationId is omitted, over the people who commented from `sinceIso` on
   * and before `untilIso`. Without them it covers everyone still on record,
   * which the retention clean-up keeps to about 90 days.
   */
  countParticipantFunnel(workspaceId: string, automationId?: string, sinceIso?: string, untilIso?: string): Promise<ParticipantFunnelSummary>;
  // Click tracking for delivered links.
  getParticipantById(id: string): Promise<AutomationParticipantRecord | null>;
  markDeliveryClicked(id: string, atIso: string): Promise<boolean>;
  /**
   * Marks the participant as paused. The runner treats any participant whose
   * `pausedAt` is non-null as "do not send automated messages". Idempotent.
   */
  pauseParticipant(id: string, reason: string, userId: string, atIso: string): Promise<AutomationParticipantRecord | null>;
  /** Clears the pause flags so the runner resumes normal delivery. */
  resumeParticipant(id: string, atIso: string): Promise<AutomationParticipantRecord | null>;
  /** Pauses every active participant for one sender (used by the handoff action). */
  pauseParticipantsBySender(
    workspaceId: string,
    instagramAccountId: string,
    igScopedUserId: string,
    reason: string,
    userId: string,
    atIso: string,
  ): Promise<number>;
  /** Clears the handoff pause on every participant for one sender; returns how many resumed. */
  resumeParticipantsBySender(
    workspaceId: string,
    instagramAccountId: string,
    igScopedUserId: string,
  ): Promise<number>;
  /** Returns the most recent paused participants for SLA dashboards. */
  listPausedParticipantsByWorkspace(workspaceId: string, limit: number): Promise<AutomationParticipantRecord[]>;
  /** Hot-path handoff check for one exact Instagram sender. */
  hasPausedParticipant(workspaceId: string, instagramAccountId: string, igScopedUserId: string): Promise<boolean>;
  /** The newest handed-off participant of one sender: who paused it, when and why. */
  findPausedParticipant(workspaceId: string, instagramAccountId: string, igScopedUserId: string): Promise<AutomationParticipantRecord | null>;
  /** The same check, together with whether they opted out: that holds also when their contact is gone. */
  getPersonHolds(workspaceId: string, instagramAccountId: string, igScopedUserId: string): Promise<{ paused: boolean; optedOut: boolean }>;
  /**
   * Silences every automation for one person until `untilIso`. Never shortens
   * an existing pause. Returns false when there is no contact row to pause.
   * `by` is the teammate who set it and when (default: nobody known, now).
   */
  pauseContactAutomations(
    workspaceId: string,
    instagramAccountId: string,
    igScopedUserId: string,
    untilIso: string,
    reason: string,
    by?: { userId?: string; atIso?: string },
  ): Promise<boolean>;
  /** Clears the contact-level pause; returns whether a pause was cleared. */
  resumeContactAutomations(workspaceId: string, contactId: string): Promise<boolean>;
  /** Whether an automated delivery (anything but a manual inbox reply) produced this Meta message id. */
  hasAutomatedOutboundMessage(workspaceId: string, providerMessageId: string): Promise<boolean>;
  /** Payloads of automated (non-manual) deliveries from this account created since `sinceIso`, newest first. */
  listRecentAutomatedDeliveryPayloads(
    workspaceId: string,
    instagramAccountId: string,
    sinceIso: string,
    limit: number,
  ): Promise<Record<string, unknown>[]>;
  /** Whether an automated delivery from this account is mid-send (claimed, no outcome yet). */
  hasInFlightAutomatedDelivery(workspaceId: string, instagramAccountId: string, sinceIso: string): Promise<boolean>;
  /** Whether an automation step (not a person) sent this Meta message id since `sinceIso`. */
  hasExecutionWithProviderMessage(workspaceId: string, providerMessageId: string, sinceIso: string): Promise<boolean>;
  findWorkspaceIdByMemberEmail(email: string): Promise<string | null>;
  listAutomations(workspaceId: string): Promise<AutomationRecord[]>;
  /** Active Instagram automations that are unpinned or pinned to this account. */
  listActiveAutomationsForInstagramAccount(workspaceId: string, instagramAccountId: string): Promise<AutomationRecord[]>;
  getAutomation(workspaceId: string, id: string): Promise<AutomationRecord | null>;
  createAutomation(workspaceId: string, input: CreateAutomationInput, options?: PlanRoom): Promise<AutomationRecord>;
  updateAutomation(
    workspaceId: string,
    id: string,
    patch: UpdateAutomationInput,
    /**
     * `expectedStatus` is what the editor shows; see ./automation/status-changed.
     * `expectedVersion` is the `version` the change was worked out from; see ./automation/changed-meanwhile.
     */
    options?: { snapshotBy?: string; expectedStatus?: AutomationStatus; expectedVersion?: number } & ActivePlanRoom,
  ): Promise<AutomationRecord | null>;
  listConnections(workspaceId: string): Promise<InstagramConnectionRecord[]>;
  listConnectionsExpiringBefore(before: string): Promise<InstagramConnectionRecord[]>;
  /**
   * Both: with `holding`, the sealed token that was read before Meta was asked,
   * only while the account still has it. False when it was connected again or
   * disconnected since.
   */
  updateConnectionToken(id: string, accessTokenEncrypted: string, tokenExpiresAt?: string, holding?: string): Promise<boolean>;
  updateConnectionStatus(id: string, status: ConnectionStatus, holding?: string): Promise<boolean>;
  findWorkspaceByInstagramAccount(igUserId: string): Promise<{
    workspaceId: string;
    connection: InstagramConnectionRecord;
  } | null>;
  deleteConnectionByInstagramAccount(igUserId: string): Promise<void>;
  deleteConnection(workspaceId: string, id: string): Promise<boolean>;
  /** Connected accounts whose app-scoped id is not known yet. */
  listConnectionsWithoutAppScopedId(): Promise<InstagramConnectionRecord[]>;
  updateConnectionAppScopedId(id: string, appScopedUserId: string): Promise<void>;
  /** What an id from one of Meta's callbacks stands for, still connected or not. */
  findMetaAccounts(provider: AutomationProvider, metaId: string): Promise<MetaAccountMatch[]>;
  /**
   * Deletes everything stored for one Instagram account, in every workspace, or
   * for one Page, in the workspaces where `metaUserId` had connected it. Call it
   * once the account is disconnected. Safe to repeat.
   */
  deleteMetaAccountData(provider: AutomationProvider, accountId: string, metaUserId: string): Promise<void>;
  // Facebook Page connections (parallel to the IG block above; never the
  // two are bridged - an automation pins to either one or the other).
  listFacebookPages(workspaceId: string): Promise<FacebookPageConnectionRecord[]>;
  /** Also yes after the last one is disconnected. */
  hasHadFacebookPage(workspaceId: string): Promise<boolean>;
  findWorkspaceByFacebookPage(pageId: string): Promise<{
    workspaceId: string;
    page: FacebookPageConnectionRecord;
  } | null>;
  upsertFacebookPage(input: Omit<FacebookPageConnectionRecord, "id" | "connectedAt" | "planLimitedAt">, options?: PlanRoom): Promise<FacebookPageConnectionRecord>;
  updateFacebookPageToken(id: string, accessTokenEncrypted: string, tokenExpiresAt?: string): Promise<void>;
  /** With `holding` as in updateConnectionStatus. */
  updateFacebookPageStatus(id: string, status: ConnectionStatus, holding?: string): Promise<boolean>;
  deleteFacebookPageByPageId(pageId: string): Promise<void>;
  deleteFacebookPagesByUserId(facebookUserId: string): Promise<void>;
  deleteFacebookPage(workspaceId: string, id: string): Promise<boolean>;
  /** The comment that has the claim may always go on with it, also once its reply is out. */
  claimFacebookReplyRecipient(input: ClaimFacebookReplyRecipientInput): Promise<boolean>;
  completeFacebookReplyRecipient(
    automationId: string,
    pageId: string,
    senderId: string,
    eventId: string,
    repliedAt: string,
  ): Promise<void>;
  releaseFacebookReplyRecipient(automationId: string, pageId: string, senderId: string, eventId: string): Promise<void>;
  /** List the active automations pinned to a given Facebook Page. */
  listAutomationsForFacebookPage(workspaceId: string, pageId: string): Promise<AutomationRecord[]>;
  /** Writes a deletion request down. The same signed request again returns the first one. */
  openDataDeletion(input: OpenDataDeletionInput): Promise<DataDeletionRequestRecord>;
  /**
   * Takes an open request to work on it, or null when it is done or someone
   * else is at it. An attempt that began before `staleBefore` counts as dead.
   */
  claimDataDeletion(confirmationCode: string, at: string, staleBefore: string): Promise<DataDeletionRequestRecord | null>;
  /** Keeps what was found for a request, or why its last attempt failed. */
  updateDataDeletion(confirmationCode: string, patch: { accountIds?: string[]; lastErrorCode?: string }): Promise<void>;
  /** Open requests, oldest first. */
  listOpenDataDeletions(limit: number): Promise<DataDeletionRequestRecord[]>;
  completeDataDeletion(confirmationCode: string): Promise<DataDeletionRequestRecord>;
  findDataDeletionByRequestHash(signedRequestHash: string): Promise<DataDeletionRequestRecord | null>;
  getDataDeletionRequest(confirmationCode: string): Promise<DataDeletionRequestRecord | null>;
  upsertConnection(input: Omit<InstagramConnectionRecord, "id" | "connectedAt" | "planLimitedAt">, options?: PlanRoom): Promise<InstagramConnectionRecord>;
  recordExecution(input: RecordExecutionInput): Promise<RecordExecutionResult>;
  /** Inserts execution outcomes in one duplicate-safe batch. */
  recordExecutions(inputs: RecordExecutionInput[]): Promise<number>;
  claimExecution(input: ClaimExecutionInput): Promise<boolean>;
  /**
   * Advances (or creates) the execution row to DISPATCHING under a one-shot
   * owner token. `onlyIfNew` claims only when nothing is recorded for the key
   * yet - one statement on the realtime path - and otherwise returns false so
   * the caller can inspect the existing row.
   */
  claimExecutionDispatch(input: ClaimExecutionDispatchInput, options?: { onlyIfNew?: boolean }): Promise<boolean>;
  getExecution(workspaceId: string, dedupeKey: string): Promise<ExecutionRecord | null>;
  listAutomationExecutions(workspaceId: string, automationId: string, limit: number): Promise<ExecutionRecord[]>;
  completeExecution(workspaceId: string, dedupeKey: string, result: CompleteExecutionResult): Promise<void>;
  completeOwnedExecution(workspaceId: string, dedupeKey: string, dispatchOwner: string, result: CompleteExecutionResult): Promise<boolean>;
  failAbandonedExecution(workspaceId: string, dedupeKey: string, observedAt: string, reason: string): Promise<boolean>;
  /**
   * PROCESSING executions (any dispatch status) whose claim lease ended at or
   * before `cutoffIso` - claims written without a lease count from createdAt.
   * Oldest first, across workspaces.
   */
  listStaleExecutionClaims(cutoffIso: string, limit: number): Promise<ExecutionRecord[]>;
  /** Fails one stale claim, only if it is still PROCESSING and still stale at `cutoffIso`. */
  failStaleExecutionClaim(id: string, cutoffIso: string, reason: string): Promise<boolean>;
  releaseExecutionClaim(workspaceId: string, dedupeKey: string): Promise<void>;
  /** Removes up to `limit` rows from before `beforeIso` that say an event was not for an automation; they are no longer written. */
  deleteUnmatchedExecutions(beforeIso: string, limit: number): Promise<number>;
  releaseOwnedExecutionClaim(workspaceId: string, dedupeKey: string, dispatchOwner: string): Promise<boolean>;
  hasExecution(workspaceId: string, dedupeKey: string): Promise<boolean>;
  /** Lists the most recent FAILED outbound deliveries (newest first) for the dashboard, without those left out on purpose. */
  listRecentOutboundFailures(workspaceId: string, limit: number): Promise<OutboundDeliveryRecord[]>;
  /** Conversation deliveries for one exact Instagram identity, newest first. */
  listOutboundDeliveriesForRecipient(
    workspaceId: string,
    instagramAccountId: string,
    recipientId: string,
    limit: number,
  ): Promise<OutboundDeliveryRecord[]>;
  ensureOutboundDelivery(input: EnsureOutboundDeliveryInput): Promise<OutboundDeliveryRecord>;
  /**
   * ensureOutboundDelivery for many rows at once: per 500 inputs, one insert
   * that skips delivery keys already stored, then one read. Returns the
   * stored rows in input order.
   */
  ensureOutboundDeliveries(inputs: EnsureOutboundDeliveryInput[]): Promise<OutboundDeliveryRecord[]>;
  getOutboundDelivery(deliveryKey: string): Promise<OutboundDeliveryRecord | null>;
  /** Replaces the message of a delivery that has not gone out and may still. */
  setUnsentDeliveryPayload(deliveryKey: string, payload: Record<string, unknown>): Promise<void>;
  /** Atomically creates/claims the delivery and reserves its monthly usage slot. */
  prepareOutboundDelivery(input: PrepareOutboundDeliveryInput): Promise<PrepareOutboundDeliveryResult>;
  /**
   * Lets a reply typed by hand be sent again under the same key, after Meta
   * definitely refused it. False for every other outcome: what may have
   * arrived is never sent twice.
   */
  reopenRefusedReply(deliveryKey: string, atIso: string): Promise<boolean>;
  /** Releases an idempotent monthly reservation after a known provider rejection. */
  releaseOutboundDeliveryReservation(deliveryKey: string): Promise<boolean>;
  claimOutboundDelivery(
    deliveryKey: string,
    owner: string,
    leaseUntil: string,
  ): Promise<OutboundDeliveryClaimResult>;
  completeOutboundDelivery(
    deliveryKey: string,
    owner: string,
    providerMessageId: string | undefined,
    sentAt: string,
    /** Who got it, when only Instagram's answer says so: a message that answers a comment. */
    recipientId?: string,
  ): Promise<boolean>;
  failOutboundDelivery(
    deliveryKey: string,
    owner: string,
    error: string,
    retryable: boolean,
    resultCode:
      | "PROVIDER_REJECTED"
      | "RETRYABLE_REJECTION"
      | "SUPPRESSED"
      | "WINDOW_CLOSED",
  ): Promise<boolean>;
  /**
   * Forgets a step that certainly never reached the person - its ledger row
   * and its execution - so that it can be tried again under the same keys.
   * False, with nothing changed, when it was delivered, may have been (unless
   * `evenIfUnsure`), or is on its way.
   */
  clearUndeliveredStep(workspaceId: string, deliveryKey: string, executionKey: string, evenIfUnsure?: boolean): Promise<boolean>;
  markOutboundDeliveryUnknown(
    deliveryKey: string,
    owner: string | undefined,
    error: string,
  ): Promise<boolean>;
  listExpiredDeliveryClaims(
    nowIso: string,
    limit: number,
  ): Promise<OutboundDeliveryRecord[]>;
  /** Messages that failed or whose outcome is not known, newest first, without those left out on purpose. */
  listOutboundDeliveryProblems(
    workspaceId: string,
    limit: number,
    automationId?: string,
  ): Promise<OutboundDeliveryRecord[]>;
  /** How many of them each automation has had since then, without those still being tried again. */
  countDeliveryProblemsByAutomation(workspaceId: string, sinceIso: string): Promise<Record<string, number>>;
  claimAutomationSendSlots(
    automationId: string,
    utcDate: string,
    amount: number,
    limit: number,
  ): Promise<boolean>;
  releaseAutomationSendSlots(
    automationId: string,
    utcDate: string,
    amount: number,
  ): Promise<void>;
  /**
   * `created: false` returns the row that is there already: the one of this
   * comment, or with `oncePerPersonKey` the one holding the person's turn.
   */
  createParticipant(input: CreateParticipantInput): Promise<{ created: boolean; record: AutomationParticipantRecord }>;
  getParticipant(workspaceId: string, instagramAccountId: string, id: string): Promise<AutomationParticipantRecord | null>;
  findParticipantBySource(workspaceId: string, instagramAccountId: string, sourceCommentId: string): Promise<AutomationParticipantRecord | null>;
  findPendingParticipant(igAccountId: string, igScopedUserId: string): Promise<AutomationParticipantRecord | null>;
  /** The record that holds this `oncePerPersonKey`. */
  findTurnHolder(turn: string): Promise<AutomationParticipantRecord | null>;
  /**
   * What campaigns know when a comment comes in: the row of the comment
   * itself, and those of the person whose first message went out, newest
   * first. At most 100.
   */
  listCommenterParticipants(
    workspaceId: string,
    instagramAccountId: string,
    sourceCommentId: string,
    igScopedUserId: string | undefined,
  ): Promise<AutomationParticipantRecord[]>;
  /** Null when the row is in another state by now, or somebody else holds the turn it asks for. */
  transitionParticipant(id: string, expectedStates: ParticipantState[], patch: ParticipantPatch): Promise<AutomationParticipantRecord | null>;
  bindNextMedia(workspaceId: string, automationId: string, mediaId: string, publishedAt: string): Promise<boolean>;
  listParticipants(workspaceId: string, automationId: string, limit: number): Promise<AutomationParticipantRecord[]>;
  listRecentParticipants(workspaceId: string, limit: number, automationId?: string): Promise<AutomationParticipantRecord[]>;
  /**
   * How the versions of one campaign message do ("A" = base text), among the
   * people who got that message. People whose link message went out before its
   * version was stored are left out of "delivery".
   */
  countParticipantsByVariant(
    workspaceId: string,
    automationId: string,
    message: "opening" | "delivery",
  ): Promise<VariantPerformance[]>;
  expireParticipantsByInstagramAccount(igAccountId: string, reason: string): Promise<number>;
  deleteParticipantsByWorkspaceIds(workspaceIds: string[]): Promise<number>;
  expireStaleParticipants(now: string, reason: string): Promise<number>;
  deleteStaleTerminalParticipants(before: string): Promise<number>;
  /** Removes the automation and (by cascade) its participants/executions. */
  deleteAutomation(workspaceId: string, id: string): Promise<boolean>;
  /**
   * Snapshots the current state of an automation into the version history.
   * Returns the new version record. No-op if the automation does not exist.
   */
  snapshotAutomation(
    workspaceId: string,
    id: string,
    snapshotBy?: string,
  ): Promise<AutomationVersionRecord | null>;
  /** Lists version snapshots, newest first. */
  /** Newest first; `beforeVersion` continues a list after that version number. */
  listAutomationVersions(workspaceId: string, automationId: string, limit: number, beforeVersion?: number): Promise<AutomationVersionRecord[]>;
  /** Returns one specific version, or null if not found. */
  getAutomationVersion(workspaceId: string, automationId: string, versionId: string): Promise<AutomationVersionRecord | null>;
  /**
   * Restores the named version as the current definition. Bumps the automation
   * version counter and snapshots the current state before overwriting.
   */
  restoreAutomationVersion(
    workspaceId: string,
    automationId: string,
    versionId: string,
    restoredBy?: string,
    options?: ActivePlanRoom,
  ): Promise<AutomationRecord | null>;
  // Contact registry (first-contact detection + DM email capture).
  /**
   * `known` is the caller's own read of this contact from the same event
   * (null = not found). Passing it skips the lookup, making the touch a single
   * write on the realtime path; leave it undefined to look the contact up.
   */
  touchContact(
    workspaceId: string,
    instagramAccountId: string,
    igScopedUserId: string,
    seenAt: string,
    known?: AutomationContactRecord | null,
  ): Promise<TouchContactResult>;
  getContact(workspaceId: string, instagramAccountId: string, igScopedUserId: string): Promise<AutomationContactRecord | null>;
  /**
   * Backfills contacts from recent activity in one statement: creates the
   * missing ones and widens createdAt / lastSeenAt on existing ones. Unlike
   * touchContact it never reopens a conversation (inboxStatus) and never
   * moves updatedAt. Returns how many contacts were created.
   */
  reconcileContacts(workspaceId: string, candidates: ContactReconcileCandidate[]): Promise<number>;
  /** Stores Instagram handles resolved from Meta so they survive restarts and replicas. */
  rememberContactUsernames(
    workspaceId: string,
    entries: Array<{ instagramAccountId: string; igScopedUserId: string; username: string }>,
  ): Promise<void>;
  /** Resolves the distinct Instagram identities needed by read-heavy inbox views in one operation. */
  getContactsByInstagramIdentities(
    workspaceId: string,
    identities: Array<{ instagramAccountId: string; igScopedUserId: string }>,
  ): Promise<AutomationContactRecord[]>;
  setContactAwaitingEmail(
    workspaceId: string,
    instagramAccountId: string,
    igScopedUserId: string,
    automationId: string,
    atIso: string,
  ): Promise<AutomationContactRecord>;
  /** Stores the email; `automationId` records which automation captured it (per-automation analytics). */
  captureContactEmail(
    workspaceId: string,
    instagramAccountId: string,
    igScopedUserId: string,
    email: string,
    atIso: string,
    automationId?: string,
  ): Promise<AutomationContactRecord>;
  /** Records one invalid reply; returns the updated attempts count. `atIso` is when the question was asked again. */
  bumpContactEmailAttempt(workspaceId: string, instagramAccountId: string, igScopedUserId: string, atIso?: string): Promise<number>;
  clearContactAwaitingEmail(workspaceId: string, instagramAccountId: string, igScopedUserId: string): Promise<void>;
  /** Remembers an opt-out even if the contact is deleted later. Keeps the first date. */
  recordMessagingOptOut(record: MessagingOptOutRecord): Promise<void>;
  /** Forgets an opt-out, when the person asks to hear from the account again. */
  clearMessagingOptOut(workspaceId: string, instagramAccountId: string, igScopedUserId: string): Promise<boolean>;
  findMessagingOptOut(workspaceId: string, instagramAccountId: string, igScopedUserId: string): Promise<MessagingOptOutRecord | null>;
  /**
   * Marks the person as opted out, since their latest STOP. All automated sends
   * skip them afterwards. Null when they are no contact; it counts all the same.
   */
  suppressContact(workspaceId: string, instagramAccountId: string, igScopedUserId: string, atIso: string): Promise<AutomationContactRecord | null>;
  /**
   * Undoes an opt-out made before `atIso`, on the contact and in the lasting
   * list. Only for a person who asked for messages again themselves. False
   * when there was none to undo.
   */
  liftOptOut(workspaceId: string, instagramAccountId: string, igScopedUserId: string, atIso: string): Promise<boolean>;
  /** Starts the conversational field queue after the email is stored. */
  beginContactFieldCollection(
    workspaceId: string,
    instagramAccountId: string,
    igScopedUserId: string,
    remainingFields: { id: string; question: string }[],
    automationId: string,
    atIso: string,
  ): Promise<AutomationContactRecord>;
  /**
   * Stores one answer and advances the queue; completes collection on the last field.
   * `atIso` is also when the next question was asked.
   * Compare-and-set: applies only while `fieldId` is still the outstanding question
   * and returns null otherwise, so two concurrent replies cannot both consume it.
   */
  recordContactFieldAnswer(
    workspaceId: string,
    instagramAccountId: string,
    igScopedUserId: string,
    fieldId: string,
    answer: string,
    remainingAfter: { id: string; question: string }[],
    atIso: string,
  ): Promise<AutomationContactRecord | null>;
  /**
   * Whether this person got the closing message of an automation's lead form
   * before `beforeIso`, or one of the deliveries in `leadKeys` exists since
   * before then.
   */
  hasFinishedLeadForm(input: {
    workspaceId: string;
    automationId: string;
    instagramAccountId: string;
    igScopedUserId: string;
    leadKeys: string[];
    beforeIso: string;
  }): Promise<boolean>;
  /**
   * The questions the workspace's automations ask, then those they (and
   * `automationIds`, which may be deleted by now) asked in saved versions,
   * newest first.
   */
  listCaptureQuestions(workspaceId: string, automationIds: string[]): Promise<CaptureQuestion[]>;
  /** Every distinct question answered in the workspace, shaped like a contact with that one answer. */
  listAnswerShapes(workspaceId: string): Promise<AnswerSource[]>;
  /** People whose email address is known, also while a form's other questions are still open. */
  countCapturedContacts(workspaceId: string): Promise<number>;
  /**
   * One email-capture automation since `sinceIso`, in people: who it messaged
   * (distinct recipients of its sent replies), who it asked for an email, and
   * whose email it captured.
   */
  countEmailCaptureFunnel(workspaceId: string, automationId: string, sinceIso: string): Promise<EmailCaptureFunnelCounts>;
  listCapturedContacts(workspaceId: string, limit: number): Promise<CapturedContactSummary[]>;
  countSuppressedContacts(workspaceId: string): Promise<number>;
  // Contact engagement: tags, score, and timeline.
  getContactById(workspaceId: string, contactId: string): Promise<AutomationContactRecord | null>;
  /** Replaces the manual tag set; automatic labels are preserved. */
  setContactTags(
    workspaceId: string,
    instagramAccountId: string,
    igScopedUserId: string,
    tags: string[],
  ): Promise<AutomationContactRecord | null>;
  /** Idempotently adds automatic labels; returns the updated record or null when unknown. */
  addContactTags(
    workspaceId: string,
    instagramAccountId: string,
    igScopedUserId: string,
    tags: string[],
  ): Promise<AutomationContactRecord | null>;
  /** Adds delta (clamped to >= 0, capped at 9999); returns the new score, or -1 when unknown. */
  bumpContactScore(workspaceId: string, instagramAccountId: string, igScopedUserId: string, delta: number): Promise<number>;
  /** Interaction timeline for one contact (participants + milestones), newest first. */
  getContactTimeline(workspaceId: string, contactId: string, limit: number): Promise<ContactTimelineEntry[]>;
  /**
   * Partial update of the mini-CRM fields on a contact, in one statement. Any
   * field left undefined is untouched; passing `null` clears it. Unknown contact
   * IDs return null. Status changes auto-bump the engagement score using
   * {@link LEAD_STATUS_SCORE_DELTA}. With `base` (what the changed fields held
   * when the person began editing) nothing is written, and null returned, when
   * somebody else changed one of those fields meanwhile.
   */
  updateContactProfile(
    workspaceId: string,
    contactId: string,
    patch: ContactProfilePatch,
    base?: ContactProfileBase,
  ): Promise<AutomationContactRecord | null>;
  /**
   * Workspace-wide count of contacts grouped by lead status (for the dashboard).
   * With `search` or `filter`, only contacts matching them are counted.
   */
  countContactsByLeadStatus(workspaceId: string, search?: ContactSearch, filter?: ContactFilter): Promise<Record<LeadStatus, number>>;
  /** Returns contacts matching an optional lead status, search and filter, newest first. */
  listContactsByLeadStatus(
    workspaceId: string,
    options: {
      leadStatus?: LeadStatus;
      search?: ContactSearch;
      filter?: ContactFilter;
      limit: number;
      offset?: number;
      /**
       * Keyset position (rows strictly after this one in lastSeenAt DESC,
       * id ASC order). Takes precedence over `offset`, which shifts when
       * contacts are touched or change stage between pages.
       */
      after?: { lastSeenAt: string; id: string };
    },
  ): Promise<AutomationContactRecord[]>;
  listInboxContacts(workspaceId: string, query: InboxContactQuery): Promise<InboxContactPage>;
  updateInboxState(workspaceId: string, contactId: string, patch: InboxStatePatch): Promise<AutomationContactRecord | null>;
  /** Remembers that a chat was given to a teammate, until they open it. A second time renews the notice. */
  recordAssignmentNotice(input: { workspaceId: string; contactId: string; userId: string; byUserId?: string; reason?: string; atIso: string }): Promise<void>;
  /** Chats given to this teammate that they have not opened and still own, newest first. */
  listAssignmentNotices(workspaceId: string, userId: string, limit: number): Promise<AssignmentNoticeRecord[]>;
  markAssignmentNoticeSeen(workspaceId: string, contactId: string, userId: string, atIso: string): Promise<void>;
  deleteContactsByWorkspaceIds(workspaceIds: string[]): Promise<number>;
  // Tracked short links.
  /** A name this workspace deleted earlier is taken up again, with its clicks; any other taken name is refused. */
  createTrackedLink(
    workspaceId: string,
    input: Omit<TrackedLinkRecord, "id" | "workspaceId" | "createdAt" | "updatedAt" | "deletedAt"> & { id?: string },
  ): Promise<TrackedLinkRecord>;
  getTrackedLinkBySlug(workspaceId: string, slug: string): Promise<TrackedLinkRecord | null>;
  /**
   * Public redirect lookup: slugs are globally unique, so this resolves any
   * slug in the system - but only while the link is servable (not disabled by
   * the owner console, and its workspace is ACTIVE).
   */
  getTrackedLinkBySlugPublic(slug: string): Promise<TrackedLinkRecord | null>;
  /** Newest first: the links in use, or with `deleted` the deleted ones. */
  listTrackedLinks(workspaceId: string, limit: number, options?: { offset?: number; deleted?: boolean }): Promise<TrackedLinkRecord[]>;
  countTrackedLinks(workspaceId: string): Promise<{ inUse: number; deleted: number }>;
  /** Clicks on each of these links, by link id; 0 for one that nobody opened or that is not this workspace's. */
  countTrackedLinkClicks(workspaceId: string, linkIds: string[]): Promise<Record<string, number>>;
  /** Takes the link offline for good; the row, its clicks and its name stay. */
  deleteTrackedLink(workspaceId: string, id: string): Promise<boolean>;
  /** Records a single click. Returns the inserted row. */
  recordTrackedLinkClick(
    linkId: string,
    input: { workspaceId: string; ipHash: string; userAgent?: string; country?: string },
  ): Promise<TrackedLinkClickRecord>;
  getTrackedLinkStats(workspaceId: string, id: string): Promise<TrackedLinkStats | null>;
  // Sequences (timed drip campaigns over DM).
  createSequence(
    workspaceId: string,
    input: { name: string; status: SequenceStatus; steps: SequenceStep[]; sourceAutomationId?: string },
    options?: PlanRoom,
  ): Promise<AutomationSequenceRecord>;
  getSequence(workspaceId: string, id: string): Promise<AutomationSequenceRecord | null>;
  updateSequence(
    workspaceId: string,
    id: string,
    patch: AutomationSequencePatch,
    options?: ActivePlanRoom,
  ): Promise<AutomationSequenceRecord | null>;
  deleteSequence(workspaceId: string, id: string): Promise<boolean>;
  listSequences(workspaceId: string): Promise<AutomationSequenceRecord[]>;
  listActiveSequencesForSource(workspaceId: string, sourceAutomationId: string): Promise<AutomationSequenceRecord[]>;
  countEnrollmentsBySequence(workspaceId: string): Promise<SequenceEnrollmentCount[]>;
  /**
   * Idempotent per (sequenceId, contactId); schedules step 0 at now + firstDelayHours.
   * Someone whose enrollment was cancelled starts again under a new enrollment id,
   * because the id is part of every step's delivery key. With `onlyAgain`
   * nobody else joins.
   */
  enrollContactInSequence(
    workspaceId: string,
    sequenceId: string,
    contactId: string,
    firstDelayHours: number,
    nowIso: string,
    options?: { onlyAgain?: boolean },
  ): Promise<{ created: boolean }>;
  listDueSequenceSends(nowIso: string, limit: number): Promise<DueSequenceSend[]>;
  /** Advances one step; nextIndex beyond the last step completes the enrollment. */
  /**
   * Moves an ACTIVE enrollment to `nextIndex` (COMPLETED when `nextSendAtIso` is null).
   * With `expectedStepIndex` it is a compare-and-set that applies only while the
   * enrollment is still on that step, so a slower replica cannot rewind it.
   * Returns whether the enrollment was updated.
   */
  advanceSequenceEnrollment(
    id: string,
    nextIndex: number,
    nextSendAtIso: string | null,
    expectedStepIndex?: number,
  ): Promise<boolean>;
  /** Cancels one ACTIVE enrollment; returns whether it was cancelled. */
  cancelSequenceEnrollment(id: string): Promise<boolean>;
  cancelEnrollmentsForContact(contactId: string): Promise<number>;
  // Broadcasts (one-off DM blasts to a segment).
  /** `id` is optional: the API passes one derived from the request's
   * idempotency key, so a retried send finds (or collides with) the first
   * broadcast instead of creating a second one. */
  createBroadcast(
    workspaceId: string,
    input: CreateBroadcastInput,
  ): Promise<BroadcastRecord>;
  getBroadcast(workspaceId: string, id: string): Promise<BroadcastRecord | null>;
  listBroadcasts(workspaceId: string, limit: number): Promise<BroadcastRecord[]>;
  incrementBroadcastCounters(id: string, delta: { sent?: number; failed?: number; skipped?: number }): Promise<void>;
  finalizeBroadcastIfDone(workspaceId: string, id: string): Promise<void>;
  reconcileBroadcastCounters(
    workspaceId: string,
    broadcastId: string,
  ): Promise<{ total: number; sent: number; failed: number; skipped: number; pending: number }>;
  /**
   * User cancel: PENDING/RUNNING -> CANCELLED (+cancelledAt) and every
   * not-yet-sent recipient delivery -> CANCELLED, atomically. `closedReason`
   * is given when Linkar closes it itself.
   */
  cancelBroadcast(workspaceId: string, id: string, closedReason?: BroadcastClosedReason): Promise<
    | { status: "cancelled"; broadcast: BroadcastRecord }
    | { status: "not_cancellable"; broadcast: BroadcastRecord }
    | { status: "not_found" }
  >;
  /**
   * Atomically counts one broadcast against the workspace's monthly
   * allowance (WorkspaceUsagePeriod.broadcastsCreated). `reserved: false`
   * means the limit was already reached; `used` is the count afterwards.
   */
  reserveMonthlyBroadcast(workspaceId: string, periodStart: string, limit: number | null): Promise<{ reserved: boolean; used: number }>;
  /** Gives back a reservation whose broadcast could not be created. */
  releaseMonthlyBroadcast(workspaceId: string, periodStart: string): Promise<void>;
  /** Monthly usage counters for one period (zeros when nothing was used). */
  getWorkspaceUsage(workspaceId: string, periodStart: string): Promise<{ deliveriesReserved: number; broadcastsCreated: number }>;
  // Workspace messaging quiet hours (null when disabled).
  getMessagingWindow(workspaceId: string): Promise<MessagingWindow | null>;
  /** Null switches quiet hours off. The workspace keeps its time zone, or gets `timezone`. */
  setMessagingWindow(workspaceId: string, window: MessagingWindow | null, timezone?: string): Promise<void>;
  /** The time zone the workspace chose, null until it does; workspaceTimeZone() says which one counts then. */
  getSavedTimeZone(workspaceId: string): Promise<string | null>;
  // First-time onboarding (null = this workspace / person has never started it).
  getWorkspaceOnboarding(workspaceId: string): Promise<WorkspaceOnboardingRecord | null>;
  /** Creates the row on first save (existingWorkspace false), otherwise applies the patch. */
  saveWorkspaceOnboarding(workspaceId: string, patch: WorkspaceOnboardingPatch): Promise<WorkspaceOnboardingRecord>;
  /**
   * Read-modify-write under a row lock: `change` gets the current row (null
   * before the first save) and returns the patch to apply. Two saves at the
   * same time are applied one after the other, so neither overwrites the
   * answers the other just stored.
   */
  updateWorkspaceOnboarding(
    workspaceId: string,
    change: (current: WorkspaceOnboardingRecord | null) => WorkspaceOnboardingPatch,
  ): Promise<WorkspaceOnboardingRecord>;
  /** Email is matched case-insensitively, like workspace members. */
  getMemberOnboarding(workspaceId: string, email: string): Promise<MemberOnboardingRecord | null>;
  saveMemberOnboarding(workspaceId: string, email: string, patch: MemberOnboardingPatch): Promise<MemberOnboardingRecord>;
  /**
   * Recipients for a broadcast segment: not suppressed, and only people whose
   * last inbound message is inside Meta's 24-hour window (anyone else would be
   * skipped as WINDOW_CLOSED), and nobody whose chat a teammate has taken
   * over. The `limit` most recently active are chosen, and listed with the
   * one whose 24 hours end soonest first, so nobody runs out of time behind
   * people who can wait. `totalEligible` is the uncapped count so callers can
   * report truncation.
   */
  listBroadcastRecipients(
    workspaceId: string,
    segment: BroadcastSegment,
    limit: number,
  ): Promise<{ recipients: BroadcastRecipient[]; totalEligible: number }>;
  // Webhook activity inbox (persisted summaries of every inbound event).
  /** Idempotent per (workspaceId, providerEventId); never throws on duplicates. */
  recordWebhookEvent(workspaceId: string, input: RecordWebhookEventInput): Promise<void>;
  /**
   * Stores what an account received in the workspace it belongs to, also while
   * its connection has expired. A message and its sender are one write: both
   * are there afterwards, or neither is. Storing the same event again keeps the
   * first. Null when no active workspace has the account.
   */
  recordInboundEvent(input: RecordInboundEventInput): Promise<RecordInboundEventResult | null>;
  /**
   * The active workspace that keeps an account's conversations, also while its
   * connection has expired. With `evenSwitchedOff` also one that isn't active.
   */
  findConversationWorkspace(instagramAccountId: string, evenSwitchedOff?: boolean): Promise<string | null>;
  /**
   * Adds a message that is already sent to the conversation, or confirms one
   * Instagram had not answered for. Uses none of the plan's messages. A reply
   * typed by the team also marks what the person wrote before it as read.
   * False when it was there already.
   */
  recordSentMessage(input: RecordSentMessageInput): Promise<boolean>;
  /** Replaces the text of a message that was taken back, whether it is stored or still on its way. */
  forgetMessage(message: UnsentMessage): Promise<void>;
  /** Writes down when Linkar finished handling a stored event. */
  markWebhookEventProcessed(workspaceId: string, providerEventId: string, atIso: string): Promise<void>;
  /** One stored event, or null when it was never stored or is gone by now. */
  findWebhookEvent(workspaceId: string, providerEventId: string): Promise<WebhookEventRecord | null>;
  listRecentWebhookEvents(workspaceId: string, limit: number, eventType?: string): Promise<WebhookEventRecord[]>;
  listInboundEventsForRecipient(
    workspaceId: string,
    instagramAccountId: string,
    recipientId: string,
    options: { limit: number; cursor?: string },
  ): Promise<InboxRecordPage<WebhookEventRecord>>;
  listOutboundDeliveriesForRecipientPage(
    workspaceId: string,
    instagramAccountId: string,
    recipientId: string,
    options: { limit: number; cursor?: string },
  ): Promise<InboxRecordPage<OutboundDeliveryRecord>>;
  listWebhookEventsPage(
    workspaceId: string,
    options: { limit: number; cursor?: string; eventType?: string },
  ): Promise<InboxRecordPage<WebhookEventRecord>>;
  deleteOldWebhookEvents(before: string): Promise<number>;
  /** Re-applies inbound events received since `since` to their contacts' inbox ordering. */
  reconcileContactLastInbound(since: string): Promise<number>;
  recordHelpSearch(
    workspaceId: string,
    input: Omit<HelpSearchRecord, "id" | "workspaceId">,
  ): Promise<HelpSearchRecord>;
  listHelpSearches(workspaceId: string, limit: number): Promise<HelpSearchRecord[]>;
  recordHelpFeedback(
    workspaceId: string,
    input: Omit<HelpFeedbackRecord, "id" | "workspaceId">,
  ): Promise<HelpFeedbackRecord>;
  listHelpFeedback(workspaceId: string, limit: number): Promise<HelpFeedbackRecord[]>;
}
