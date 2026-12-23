import { pauseColumnsFor } from "./automation/pause-reason";
import { AutomationChangedMeanwhileError } from "./automation/changed-meanwhile";
import { AutomationStatusChangedError, meantForAnotherStatus } from "./automation/status-changed";
import { createId } from "./id";
import { describeInboundWithoutText } from "./inbox";
import { tallyVariantPerformance } from "./insights/variant-performance";
import type {
  AutomationRecord,
  AutomationParticipantRecord,
  AutomationRepository,
  AutomationVersionRecord,
  TrackedLinkRecord,
  TrackedLinkClickRecord,
  TrackedLinkStats,
  CreateAutomationInput,
  CreateParticipantInput,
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
  CreateInvitationInput,
  AutomationContactRecord,
  MessagingOptOutRecord,
  AssignmentNoticeRecord,
  CapturedContactSummary,
  LeadStatus,
  TouchContactResult,
  ContactReconcileCandidate,
  ContactTimelineEntry,
  VariantPerformance,
  WebhookEventRecord,
  RecordWebhookEventInput,
  AutomationSequenceRecord,
  SequenceStep,
  SequenceStatus,
  SequenceEnrollmentRecord,
  EnrollmentState,
  SequenceEnrollmentCount,
  DueSequenceSend,
  BroadcastRecord,
  BroadcastSegment,
  MessagingWindow,
  WorkspaceOnboardingRecord,
  WorkspaceOnboardingPatch,
  MemberOnboardingRecord,
  MemberOnboardingPatch,
  EnsureOutboundDeliveryInput,
  OutboundDeliveryRecord,
  HelpSearchRecord,
  HelpFeedbackRecord,
  InboxContactQuery,
  InboxContactRow,
} from "./repository";
import { assertRoom, EntitlementError } from "./entitlements/error";
import { broadcastSegmentCutoff, InstagramAccountOwnershipError, FacebookPageOwnershipError, resolveSnapshotProvider } from "./repository";
import { CAPTURED_STATES, EXECUTION_CLAIM_LEASE_MS, isAbandonedExecutionClaim, isStaleExecutionClaim } from "./repository";
import { createMemoryBroadcastStartStore } from "./broadcast-store";
import { createMemoryReplyExportStore } from "./reply-export";
import { answersTheChat } from "./automation/chat-answer";
import { LEAD_FORM_CLOSINGS } from "./automation/lead-form-keys";
import { cutText } from "./automation/cut-text";
import { computeFunnelSummary } from "./automation/activity-summary";
import { isRetryComing, REPLY_KINDS, skipReason, type ReplyOutcome } from "./reply-counts";
import { contactMatchesSearch, inboxSearchTerms } from "./repository";
import { applyContactPatch, baseStillHolds } from "./contact-changes";
import { contactMatchesFilter } from "./contact-filter";
import { answeredQuestion, answerShapes, rememberAnswer } from "./contact-answers";
import { NO_MATCH_REASON } from "./automation/engine";
import type { EmailCaptureField } from "./automation/types";
import { MESSAGING_WINDOW_MS } from "./messaging-window";
import { normalizeHelpQuery } from "./help-search";
import { decodeInboxCursor, encodeInboxCursor } from "./inbox-cursor";
import { SeatLimitError } from "./auth/membership";
import { memoryMembershipStore, type MemoryWorkspace } from "./auth/membership-memory";
import { createMemoryMetaAccountStore, metaAccountKey } from "./meta/account-store-memory";
import type { MetaChannel } from "./meta/channel-link";
import { unsentPayload } from "./meta/unsent-messages";

function now(): string {
  return new Date().toISOString();
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

/** Same shape as Prisma's unique-constraint error, so callers that recover
 * from a create race (P2002) behave the same against this repository. */
function uniqueViolation(model: string, field: string): Error {
  return Object.assign(new Error(`Unique constraint failed on ${model}.${field}`), {
    code: "P2002",
    meta: { modelName: model, target: [field] },
  });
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

type LegacyAutomationSeed = Omit<AutomationRecord, "provider"> & { provider?: AutomationRecord["provider"] };

export function createMemoryRepository(seed: LegacyAutomationSeed[] = []): AutomationRepository {
  const automations = new Map(seed.map((automation) => {
    const normalized: AutomationRecord = {
      ...copy(automation),
      provider: automation.provider ?? (automation.facebookPageId ? "FACEBOOK" : "INSTAGRAM"),
    };
    return [normalized.id, normalized];
  }));
  const connections = new Map<string, InstagramConnectionRecord>();
  const facebookPages = new Map<string, FacebookPageConnectionRecord>();
  const facebookReplyRecipients = new Map<string, {
    eventId: string;
    claimExpiresAt: string;
    repliedAt?: string;
  }>();
  const executions = new Map<string, ExecutionRecord>();
  const outboundDeliveries = new Map<string, OutboundDeliveryRecord>();
  const outboundUsageReservations = new Map<string, string>();
  const outboundMonthlyUsage = new Map<string, number>();
  // WorkspaceUsagePeriod.broadcastsCreated, keyed like outboundMonthlyUsage.
  const broadcastMonthlyUsage = new Map<string, number>();
  const automationDailySendCounters = new Map<string, number>();
  const participants = new Map<string, AutomationParticipantRecord>();
  const participantIdsBySource = new Map<string, string>();
  const contacts = new Map<string, AutomationContactRecord>();
  const messagingOptOuts = new Map<string, MessagingOptOutRecord>();
  const disconnectedMetaAccounts = new Map<string, MetaChannel>();
  const assignmentNotices = new Map<string, AssignmentNoticeRecord & { workspaceId: string; userId: string; seen: boolean }>();
  const contactIdsBySender = new Map<string, string>();
  const sequences = new Map<string, AutomationSequenceRecord>();
  const enrollments = new Map<string, SequenceEnrollmentRecord>();
  const enrollmentIdsByPair = new Map<string, string>();
  const broadcasts = new Map<string, BroadcastRecord>();
  const messagingWindows = new Map<string, MessagingWindow>();
  const timeZones = new Map<string, string>();
  const workspaceOnboarding = new Map<string, WorkspaceOnboardingRecord>();
  // Keyed by `${workspaceId}:${lowercased email}`, like WorkspaceMember rows.
  const memberOnboarding = new Map<string, MemberOnboardingRecord>();
  // Keyed by automationId so we can answer "what is the next version number?" in O(1).
  const automationVersions = new Map<string, AutomationVersionRecord[]>();
  // Tracked short links: keyed by link id; clicks keyed by link id too.
  const trackedLinks = new Map<string, TrackedLinkRecord>();
  const userSessionCutoffs = new Map<string, { sessionInvalidBefore: string; signInInvalidBefore: string }>();
  const trackedLinkSlugs = new Map<string, string>(); // slug (globally unique) -> link id
  const trackedLinkClicks = new Map<string, TrackedLinkClickRecord[]>();
  const membersByEmail = new Map<string, MemberRecord>();
  const invitationsById = new Map<string, InvitationRecord>();
  const workspaceLifecycle = new Map<string, MemoryWorkspace>();
  // Keyed by `${workspaceId}:${providerEventId}` so replays stay idempotent.
  const webhookEvents = new Map<string, WebhookEventRecord & { workspaceId: string }>();
  const helpSearches = new Map<string, HelpSearchRecord>();
  const helpFeedback = new Map<string, HelpFeedbackRecord>();

  // Named function (not `this.addMember`) so acceptInvitation still works when
  // the repository method is passed as a bare reference without its receiver.
  async function addMember(workspaceId: string, email: string, role: MemberRole, userId?: string): Promise<{ created: boolean }> {
    const key = `${workspaceId}:${email.toLowerCase()}`;
    if (membersByEmail.has(key)) return { created: false };
    membersByEmail.set(key, { id: createId("member"), workspaceId, email: email.toLowerCase(), role, userId });
    return { created: true };
  }

  function sentReplies(workspaceId: string, automationId?: string): OutboundDeliveryRecord[] {
    return [...outboundDeliveries.values()].filter((delivery) => delivery.workspaceId === workspaceId
      && delivery.automationId && (!automationId || delivery.automationId === automationId)
      && REPLY_KINDS.includes(delivery.kind) && delivery.state === "SENT" && delivery.sentAt);
  }

  /** Who got a reply. A campaign's first messages name only the comment, so later ones to the same person help. */
  function replyPerson(replies: OutboundDeliveryRecord[]): (delivery: OutboundDeliveryRecord) => string {
    const known = new Map(replies.filter((delivery) => delivery.participantId && delivery.recipientId)
      .map((delivery) => [delivery.participantId!, delivery.recipientId!]));
    return ({ recipientId, participantId, id }) => recipientId
      ?? (participantId ? participants.get(participantId)?.igScopedUserId ?? known.get(participantId) ?? participantId : id);
  }

  function openInvitations(workspaceId: string): InvitationRecord[] {
    return [...invitationsById.values()].filter((invitation) => invitation.workspaceId === workspaceId
      && !invitation.acceptedAt && !invitation.revokedAt && invitation.expiresAt > now());
  }

  function sessionCutoff(userId: string) {
    return userSessionCutoffs.get(userId) ?? { sessionInvalidBefore: null, signInInvalidBefore: null };
  }

  function campaignParticipants(workspaceId: string, automationId?: string, sinceIso?: string, untilIso?: string): AutomationParticipantRecord[] {
    return [...participants.values()].filter((participant) => participant.workspaceId === workspaceId
      && (!automationId || participant.automationId === automationId)
      && (!sinceIso || Date.parse(participant.createdAt) >= Date.parse(sinceIso))
      && (!untilIso || Date.parse(participant.createdAt) < Date.parse(untilIso)));
  }

  function latestSenderUsername(workspaceId: string, accountId: string, recipientId: string): { instagramUsername?: string } {
    const latest = [...webhookEvents.values()]
      .filter((event) => event.workspaceId === workspaceId && event.payload.accountId === accountId
        && event.payload.recipientId === recipientId
        && typeof event.payload.senderUsername === "string" && event.payload.senderUsername.trim())
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))[0];
    return latest ? { instagramUsername: latest.payload.senderUsername as string } : {};
  }

  /** Mirrors the AutomationContact_opt_out_on_create trigger. */
  function rememberedOptOut(workspaceId: string, accountId: string, recipientId: string): Partial<AutomationContactRecord> {
    const optOut = messagingOptOuts.get(`${workspaceId}:${accountId}:${recipientId}`);
    return optOut ? { suppressedAt: optOut.optedOutAt, tags: ["opted_out"] } : {};
  }

  function rememberContactUsernames(workspaceId: string, entries: Array<{ instagramAccountId: string; igScopedUserId: string; username: string }>): void {
    for (const { instagramAccountId, igScopedUserId, username } of entries) {
      const id = contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      const existing = id ? contacts.get(id) : undefined;
      if (id && existing && existing.instagramUsername !== username) contacts.set(id, { ...existing, instagramUsername: username, updatedAt: now() });
    }
  }

  function ensureDeliveryRecord(input: EnsureOutboundDeliveryInput): OutboundDeliveryRecord {
    const existing = outboundDeliveries.get(input.deliveryKey);
    if (existing) return copy(existing);
    const timestamp = now();
    const record: OutboundDeliveryRecord = {
      ...copy(input),
      id: createId("delivery"),
      state: "PENDING",
      retryable: false,
      attemptCount: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    outboundDeliveries.set(record.deliveryKey, record);
    return copy(record);
  }

  function applyWorkspaceOnboarding(workspaceId: string, patch: WorkspaceOnboardingPatch): WorkspaceOnboardingRecord {
    const stamp = new Date().toISOString();
    const current: WorkspaceOnboardingRecord = workspaceOnboarding.get(workspaceId) ?? {
      workspaceId,
      answers: {},
      step: 1,
      existingWorkspace: false,
      createdAt: stamp,
      updatedAt: stamp,
    };
    const next: WorkspaceOnboardingRecord = {
      ...current,
      ...(patch.answers !== undefined ? { answers: copy(patch.answers) } : {}),
      ...(patch.step !== undefined ? { step: patch.step } : {}),
      updatedAt: stamp,
    };
    for (const key of ["completedAt", "skippedAt", "inviteDismissedAt", "planDismissedAt"] as const) {
      const value = patch[key];
      if (value === null) delete next[key];
      else if (value !== undefined) next[key] = value;
    }
    workspaceOnboarding.set(workspaceId, next);
    return copy(next);
  }

  /** How many of these a workspace has. */
  function countIn(rows: Map<string, { workspaceId: string }>, workspaceId: string): number {
    return [...rows.values()].filter((row) => row.workspaceId === workspaceId).length;
  }

  /** The rule of assertAutomationMayRun (entitlements/plan-room.ts) for this store. */
  function assertMayRun(
    workspaceId: string,
    before: AutomationRecord | null,
    after: Pick<AutomationRecord, "status" | "instagramAccountId" | "facebookPageId">,
    limit: number | null,
  ): void {
    if (after.status !== "ACTIVE") return;
    const wasOn = before?.status === "ACTIVE";
    if (!wasOn && limit !== null) {
      assertRoom("automations", [...automations.values()].filter((row) => row.workspaceId === workspaceId && row.status === "ACTIVE" && row.id !== before?.id).length, limit);
    }
    const account = after.facebookPageId ?? after.instagramAccountId;
    if (!account || (wasOn && account === (before.facebookPageId ?? before.instagramAccountId))) return;
    const accounts = (after.facebookPageId
      ? [...facebookPages.values()].map((row) => ({ ...row, account: row.pageId }))
      : [...connections.values()].map((row) => ({ ...row, account: row.igUserId }))).filter((row) => row.workspaceId === workspaceId);
    const waiting = accounts.filter((row) => row.planLimitedAt);
    if (waiting.some((row) => row.account === account)) {
      throw new EntitlementError("account_over_limit", after.facebookPageId ? "facebook" : "instagram", accounts.length, accounts.length - waiting.length);
    }
  }

  return {
    ...memoryMembershipStore({ members: membersByEmail, workspaces: workspaceLifecycle, connections, facebookPages }),

    async ensureWorkspace(workspaceId, ownerEmail, ownerUserId) {
      if (!ownerEmail) return;
      const email = ownerEmail.toLowerCase();
      workspaceLifecycle.set(workspaceId, workspaceLifecycle.get(workspaceId) ?? { status: "ACTIVE" });
      const key = `${workspaceId}:${email}`;
      if (!membersByEmail.has(key)) {
        membersByEmail.set(key, {
          id: createId("member"),
          workspaceId,
          email,
          role: "OWNER",
          userId: ownerUserId,
        });
      } else if (ownerUserId) {
        membersByEmail.set(key, { ...membersByEmail.get(key)!, userId: ownerUserId });
      }
    },

    async listMembers(workspaceId) {
      return copy([...membersByEmail.values()].filter((member) => member.workspaceId === workspaceId));
    },

    async listWorkspaceMembershipsByUserId(userId) {
      return copy([...membersByEmail.values()].filter((member) => member.userId === userId));
    },

    async getSessionAccessSnapshot(userId, preferredWorkspaceId) {
      const members = [...membersByEmail.values()]
        .filter((candidate) => candidate.userId === userId && workspaceLifecycle.has(candidate.workspaceId))
        .sort((a, b) => a.workspaceId.localeCompare(b.workspaceId) || a.id.localeCompare(b.id));
      const open = members.filter((candidate) => workspaceLifecycle.get(candidate.workspaceId)!.status === "ACTIVE");
      const member = open.find((candidate) => candidate.workspaceId === preferredWorkspaceId) ?? open[0] ?? members[0];
      if (!member) return null;
      return {
        workspaceId: member.workspaceId,
        email: member.email,
        userStatus: "ACTIVE",
        workspaceStatus: workspaceLifecycle.get(member.workspaceId)!.status,
        ...sessionCutoff(userId),
      };
    },

    async findWorkspaceIdByMemberUserId(userId) {
      return [...membersByEmail.values()].find((member) => member.userId === userId)?.workspaceId ?? null;
    },

    async bindMemberUserId(workspaceId, email, userId) {
      const key = `${workspaceId}:${email.toLowerCase()}`;
      const member = membersByEmail.get(key);
      // As in Postgres: a seat another sign-in account holds stays theirs.
      if (!member || (member.userId && member.userId !== userId)) return false;
      const collision = [...membersByEmail.values()].some(
        (candidate) => candidate.workspaceId === workspaceId && candidate.userId === userId && candidate.id !== member.id,
      );
      if (collision) return false;
      membersByEmail.set(key, { ...member, userId });
      return true;
    },

    async setWorkspaceLifecycle(workspaceId, change) {
      if (!workspaceLifecycle.has(workspaceId)) return false;
      workspaceLifecycle.set(workspaceId, {
        name: workspaceLifecycle.get(workspaceId)?.name,
        status: change.status,
        ...(change.status === "SUSPENDED" ? {
          suspendedAt: change.at,
          suspendedReason: change.reason,
          suspendedByUserId: change.actorUserId,
        } : {}),
        ...(change.status === "DELETION_PENDING" && change.deletionScheduledAt
          ? { deletionScheduledAt: change.deletionScheduledAt }
          : {}),
      });
      return true;
    },

    async getWorkspaceStatus(workspaceId) {
      return workspaceLifecycle.get(workspaceId)?.status ?? "ACTIVE";
    },

    async getApplicationAccessState(userId, workspaceId) {
      const isMember = [...membersByEmail.values()].some(
        (member) => member.workspaceId === workspaceId && member.userId === userId,
      );
      const lifecycle = workspaceLifecycle.get(workspaceId);
      if (!isMember || !lifecycle) return null;
      return {
        userStatus: "ACTIVE",
        workspaceStatus: lifecycle.status,
        ...sessionCutoff(userId),
      };
    },

    async getPlatformUserControlState(userId) {
      return { status: "ACTIVE", ...sessionCutoff(userId) };
    },

    async revokeUserSessions(userId, at) {
      const cutoff = new Date(at).toISOString();
      userSessionCutoffs.set(userId, { sessionInvalidBefore: cutoff, signInInvalidBefore: cutoff });
    },

    async getMemberRole(workspaceId, email) {
      return membersByEmail.get(`${workspaceId}:${email.toLowerCase()}`)?.role ?? null;
    },

    async addMember(workspaceId, email, role: MemberRole, userId) {
      return addMember(workspaceId, email, role, userId);
    },

    async updateMemberRole(workspaceId, email, role: MemberRole) {
      const key = `${workspaceId}:${email.toLowerCase()}`;
      const member = membersByEmail.get(key);
      // As in Postgres: the owner's seat never changes here.
      if (!member || member.role === "OWNER") return false;
      membersByEmail.set(key, { ...member, role });
      return true;
    },

    async removeMember(workspaceId, email) {
      const key = `${workspaceId}:${email.toLowerCase()}`;
      const member = membersByEmail.get(key);
      if (!member || member.role === "OWNER") return false;
      membersByEmail.delete(key);
      memberOnboarding.delete(key);
      for (const invitation of [...invitationsById.values()]) {
        if (invitation.workspaceId === workspaceId && invitation.email === member.email && invitation.acceptedAt) invitationsById.delete(invitation.id);
      }
      for (const [id, contact] of contacts) {
        if (member.userId && contact.workspaceId === workspaceId && contact.assigneeUserId === member.userId) contacts.set(id, { ...contact, assigneeUserId: undefined });
      }
      return true;
    },

    async createInvitation(input: CreateInvitationInput, memberLimit = null) {
      const email = input.email.toLowerCase();
      if (memberLimit !== null) {
        const members = [...membersByEmail.values()].filter((member) => member.workspaceId === input.workspaceId).length;
        const waiting = openInvitations(input.workspaceId).filter((invitation) => invitation.email !== email).length;
        if (members + waiting >= memberLimit) throw new SeatLimitError(members + waiting, memberLimit);
      }
      // One invitation per address and workspace, as in Postgres.
      for (const invitation of [...invitationsById.values()]) {
        if (invitation.workspaceId === input.workspaceId && invitation.email === email) invitationsById.delete(invitation.id);
      }
      const record: InvitationRecord = { id: createId("invitation"), createdAt: now(), ...input, email };
      invitationsById.set(record.id, record);
      return copy(record);
    },

    async listInvitations(workspaceId) {
      return copy(openInvitations(workspaceId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    },

    async findInvitationByTokenHash(tokenHash) {
      const record = [...invitationsById.values()].find((invitation) => invitation.tokenHash === tokenHash);
      return record ? copy(record) : null;
    },

    async acceptInvitation(id, nowIso, userId, memberLimit = null) {
      const record = invitationsById.get(id);
      if (!record || record.acceptedAt || record.revokedAt || record.expiresAt <= nowIso) return null;
      if (workspaceLifecycle.get(record.workspaceId)?.status !== "ACTIVE") return null;
      const members = [...membersByEmail.values()].filter((member) => member.workspaceId === record.workspaceId);
      const seated = members.find((member) => member.email === record.email || (userId && member.userId === userId));
      if (!seated) {
        if (memberLimit !== null && members.length >= memberLimit) throw new SeatLimitError(members.length, memberLimit);
        await addMember(record.workspaceId, record.email, record.role, userId);
      } else if (!seated.userId && userId) {
        membersByEmail.set(`${record.workspaceId}:${seated.email}`, { ...seated, userId });
      }
      const accepted: InvitationRecord = { ...record, acceptedAt: nowIso };
      invitationsById.set(id, accepted);
      return copy(accepted);
    },

    async revokeInvitation(workspaceId, id) {
      const record = invitationsById.get(id);
      if (!record || record.workspaceId !== workspaceId || record.acceptedAt || record.revokedAt) return false;
      invitationsById.set(id, { ...record, revokedAt: now() });
      return true;
    },

    async countParticipantsByState(workspaceId, automationId) {
      const counts: Record<string, number> = {};
      for (const participant of participants.values()) {
        if (participant.workspaceId !== workspaceId) continue;
        if (automationId && participant.automationId !== automationId) continue;
        counts[participant.state] = (counts[participant.state] ?? 0) + 1;
      }
      return counts;
    },

    async countParticipantsBySender(automationId, instagramAccountId, igScopedUserId) {
      let count = 0;
      for (const participant of participants.values()) {
        if (participant.automationId !== automationId) continue;
        if (participant.instagramAccountId !== instagramAccountId) continue;
        if (participant.igScopedUserId !== igScopedUserId) continue;
        count += 1;
      }
      return count;
    },

    async countClassicRepliesToRecipient(workspaceId, automationId, instagramAccountId, recipientId, excludeEventId) {
      const excludedPrefix = `automation:${automationId}:event:${excludeEventId}:`;
      return [...outboundDeliveries.values()].filter((delivery) =>
        delivery.workspaceId === workspaceId
        && delivery.automationId === automationId
        && delivery.instagramAccountId === instagramAccountId
        && delivery.recipientId === recipientId
        && delivery.kind === "CLASSIC_ACTION"
        && ["SENT", "CLAIMED", "UNKNOWN"].includes(delivery.state)
        && !delivery.deliveryKey.startsWith(excludedPrefix)).length;
    },

    async lastClassicReplyAt(workspaceId, automationId, instagramAccountId, recipientId) {
      return [...outboundDeliveries.values()]
        .filter((delivery) =>
          delivery.workspaceId === workspaceId
          && delivery.automationId === automationId
          && (delivery.instagramAccountId ?? null) === instagramAccountId
          && delivery.recipientId === recipientId
          && delivery.kind === "CLASSIC_ACTION"
          && ["SENT", "CLAIMED", "UNKNOWN"].includes(delivery.state))
        .map((delivery) => delivery.createdAt)
        .sort()
        .at(-1) ?? null;
    },

    async countExecutionsSentSince(automationId, sinceIso) {
      return [...executions.values()].filter(
        (execution) => execution.automationId === automationId && execution.status === "SENT" && execution.createdAt >= sinceIso,
      ).length;
    },

    async countParticipantsCreatedSince(workspaceId, sinceIso) {
      return [...participants.values()].filter(
        (participant) => participant.workspaceId === workspaceId && participant.createdAt >= sinceIso,
      ).length;
    },

    async countReplies(workspaceId, dayStarts, automationId) {
      const starts = dayStarts.map((at) => Date.parse(at));
      const tally = () => ({ sent: 0, people: new Set<string>() });
      const [days, recent, before] = [starts.map(tally), tally(), tally()];
      const replies = sentReplies(workspaceId, automationId);
      const personOf = replyPerson(replies);
      for (const delivery of replies) {
        const day = starts.findLastIndex((at) => at <= Date.parse(delivery.sentAt!));
        if (day < 0) continue;
        for (const bucket of [days[day], day < starts.length / 2 ? before : recent]) {
          bucket.sent += 1;
          bucket.people.add(personOf(delivery));
        }
      }
      const count = (bucket: ReturnType<typeof tally>) => ({ sent: bucket.sent, people: bucket.people.size });
      return { days: days.map(count), recent: count(recent), before: count(before) };
    },

    async countReplyOutcomes(workspaceId, sinceIso, automationId) {
      const outcomes = new Map<string, ReplyOutcome>();
      for (const delivery of outboundDeliveries.values()) {
        const id = delivery.automationId;
        if (!id || delivery.workspaceId !== workspaceId || (automationId && id !== automationId)) continue;
        if (!REPLY_KINDS.includes(delivery.kind) || !["SENT", "FAILED", "UNKNOWN"].includes(delivery.state)) continue;
        if ((delivery.sentAt ?? delivery.updatedAt) < sinceIso) continue;
        const row = outcomes.get(id) ?? { automationId: id, sent: 0, failed: 0, tooLate: 0, notNeeded: 0 };
        outcomes.set(id, row);
        if (delivery.state === "SENT") row.sent += 1;
        else if (skipReason(delivery)) row[skipReason(delivery)!] += 1;
        else if (!isRetryComing(delivery)) row.failed += 1;
      }
      return [...outcomes.values()];
    },

    async countParticipantsByMedia(workspaceId, automationId, sinceIso) {
      const comments = campaignParticipants(workspaceId, automationId, sinceIso);
      return [...new Set(comments.map((participant) => participant.sourceMediaId))].map((mediaId) => {
        const funnel = computeFunnelSummary(comments.filter((participant) => participant.sourceMediaId === mediaId));
        return { mediaId, matched: funnel.comments, delivered: funnel.linkSent, clicked: funnel.clicked };
      });
    },

    async countParticipantFunnel(workspaceId, automationId, sinceIso, untilIso) {
      return computeFunnelSummary(campaignParticipants(workspaceId, automationId, sinceIso, untilIso));
    },

    async getParticipantById(id) {
      const record = participants.get(id);
      return record ? copy(record) : null;
    },

    async markDeliveryClicked(id, atIso) {
      const record = participants.get(id);
      if (!record || record.deliveryClickedAt) return false;
      participants.set(id, { ...record, deliveryClickedAt: atIso, updatedAt: now() });
      // Engagement hook: tag + score the contact when the click is attributable.
      if (record.igScopedUserId) {
        await this.addContactTags(record.workspaceId, record.instagramAccountId, record.igScopedUserId, ["clicked"]);
        await this.bumpContactScore(record.workspaceId, record.instagramAccountId, record.igScopedUserId, 5);
      }
      return true;
    },

    async pauseParticipant(id, reason, userId, atIso) {
      const record = participants.get(id);
      if (!record) return null;
      const updated: AutomationParticipantRecord = {
        ...record,
        pausedAt: atIso,
        pausedReason: reason,
        pausedByUserId: userId,
        updatedAt: now(),
      };
      participants.set(id, updated);
      return copy(updated);
    },

    async resumeParticipant(id, atIso) {
      const record = participants.get(id);
      if (!record || !record.pausedAt) return record ? copy(record) : null;
      const updated: AutomationParticipantRecord = {
        ...record,
        pausedAt: undefined,
        pausedReason: undefined,
        pausedByUserId: undefined,
        updatedAt: atIso,
      };
      participants.set(id, updated);
      return copy(updated);
    },

    async pauseParticipantsBySender(workspaceId, instagramAccountId, igScopedUserId, reason, userId, atIso) {
      let count = 0;
      for (const [id, participant] of participants.entries()) {
        if (
          participant.workspaceId !== workspaceId
          || participant.instagramAccountId !== instagramAccountId
          || participant.igScopedUserId !== igScopedUserId
        ) continue;
        if (participant.pausedAt) continue;
        participants.set(id, {
          ...participant,
          pausedAt: atIso,
          pausedReason: reason,
          pausedByUserId: userId,
          updatedAt: now(),
        });
        count += 1;
      }
      return count;
    },

    async resumeParticipantsBySender(workspaceId, instagramAccountId, igScopedUserId) {
      let count = 0;
      for (const [id, participant] of participants.entries()) {
        if (
          participant.workspaceId !== workspaceId
          || participant.instagramAccountId !== instagramAccountId
          || participant.igScopedUserId !== igScopedUserId
          || !participant.pausedAt
        ) continue;
        participants.set(id, { ...participant, pausedAt: undefined, pausedReason: undefined, pausedByUserId: undefined, updatedAt: now() });
        count += 1;
      }
      return count;
    },

    async listPausedParticipantsByWorkspace(workspaceId, limit) {
      return copy(
        [...participants.values()]
          .filter((participant) => participant.workspaceId === workspaceId && Boolean(participant.pausedAt))
          .sort((a, b) => (b.pausedAt ?? "").localeCompare(a.pausedAt ?? ""))
          .slice(0, limit),
      );
    },

    async hasPausedParticipant(workspaceId, instagramAccountId, igScopedUserId) {
      return [...participants.values()].some((participant) =>
        participant.workspaceId === workspaceId
        && participant.instagramAccountId === instagramAccountId
        && participant.igScopedUserId === igScopedUserId
        && Boolean(participant.pausedAt));
    },

    async findPausedParticipant(workspaceId, instagramAccountId, igScopedUserId) {
      const [newest] = [...participants.values()]
        .filter((participant) => participant.workspaceId === workspaceId
          && participant.instagramAccountId === instagramAccountId
          && participant.igScopedUserId === igScopedUserId
          && Boolean(participant.pausedAt))
        .sort((a, b) => (b.pausedAt ?? "").localeCompare(a.pausedAt ?? "") || a.id.localeCompare(b.id));
      return newest ? copy(newest) : null;
    },

    async getPersonHolds(workspaceId, instagramAccountId, igScopedUserId) {
      return {
        paused: await this.hasPausedParticipant(workspaceId, instagramAccountId, igScopedUserId),
        optedOut: messagingOptOuts.has(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`),
      };
    },

    async pauseContactAutomations(workspaceId, instagramAccountId, igScopedUserId, untilIso, reason, by) {
      const id = contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      const contact = id ? contacts.get(id) : undefined;
      if (!id || !contact) return false;
      if (!contact.automationsPausedUntil || contact.automationsPausedUntil < untilIso) {
        contacts.set(id, {
          ...contact,
          automationsPausedUntil: untilIso,
          automationsPausedReason: reason,
          automationsPausedAt: by?.atIso ?? now(),
          automationsPausedBy: by?.userId,
          updatedAt: now(),
        });
      }
      return true;
    },

    async resumeContactAutomations(workspaceId, contactId) {
      const contact = contacts.get(contactId);
      if (!contact || contact.workspaceId !== workspaceId || !contact.automationsPausedUntil) return false;
      contacts.set(contactId, {
        ...contact,
        automationsPausedUntil: undefined,
        automationsPausedReason: undefined,
        automationsPausedAt: undefined,
        automationsPausedBy: undefined,
        updatedAt: now(),
      });
      return true;
    },

    async hasAutomatedOutboundMessage(workspaceId, providerMessageId) {
      return [...outboundDeliveries.values()].some((delivery) =>
        delivery.workspaceId === workspaceId
        && delivery.providerMessageId === providerMessageId
        && delivery.kind !== "MANUAL_INBOX");
    },

    async listRecentAutomatedDeliveryPayloads(workspaceId, instagramAccountId, sinceIso, limit) {
      return copy([...outboundDeliveries.values()]
        .filter((delivery) => delivery.workspaceId === workspaceId
          && delivery.instagramAccountId === instagramAccountId
          && delivery.kind !== "MANUAL_INBOX"
          && delivery.createdAt >= sinceIso)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, limit)
        .map((delivery) => delivery.payload as Record<string, unknown>));
    },

    async hasInFlightAutomatedDelivery(workspaceId, instagramAccountId, sinceIso) {
      return [...outboundDeliveries.values()].some((delivery) =>
        delivery.workspaceId === workspaceId
        && delivery.instagramAccountId === instagramAccountId
        && delivery.state === "CLAIMED"
        && delivery.kind !== "MANUAL_INBOX"
        && delivery.createdAt >= sinceIso);
    },

    async hasExecutionWithProviderMessage(workspaceId, providerMessageId, sinceIso) {
      return [...executions.values()].some((execution) =>
        execution.workspaceId === workspaceId
        && execution.providerMessageId === providerMessageId
        && execution.createdAt >= sinceIso);
    },

    async findWorkspaceIdByMemberEmail(email) {
      // As in Postgres: a seat nobody has claimed yet comes first.
      const member = [...membersByEmail.values()]
        .filter((candidate) => candidate.email === email.toLowerCase())
        .sort((a, b) => (a.userId ?? "").localeCompare(b.userId ?? "") || a.workspaceId.localeCompare(b.workspaceId))[0];
      return member?.workspaceId ?? null;
    },

    async listAutomations(workspaceId) {
      return copy(
        [...automations.values()]
          .filter((automation) => automation.workspaceId === workspaceId)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)),
      );
    },

    async listActiveAutomationsForInstagramAccount(workspaceId, instagramAccountId) {
      return copy(
        [...automations.values()]
          .filter((automation) =>
            automation.workspaceId === workspaceId
            && automation.status === "ACTIVE"
            && automation.provider === "INSTAGRAM"
            && (automation.instagramAccountId === undefined || automation.instagramAccountId === instagramAccountId))
          .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
      );
    },

    async getAutomation(workspaceId, id) {
      const automation = automations.get(id);
      return automation?.workspaceId === workspaceId ? copy(automation) : null;
    },

    async createAutomation(workspaceId, input: CreateAutomationInput, options) {
      if (typeof options?.limit === "number") assertRoom("automations", countIn(automations, workspaceId), options.limit);
      if (options?.limit !== undefined) assertMayRun(workspaceId, null, { ...input, status: input.status ?? "DRAFT" }, null);
      if (input.id && automations.has(input.id)) throw uniqueViolation("Automation", "id");
      const timestamp = now();
      const automation: AutomationRecord = {
        id: input.id ?? createId("automation"),
        workspaceId,
        provider: input.provider ?? (input.facebookPageId ? "FACEBOOK" : "INSTAGRAM"),
        name: input.name.trim(),
        status: input.status ?? "DRAFT",
        // Write counter, not the definition schema version (see prisma.ts).
        version: 1,
        definition: copy(input.definition),
        priority: input.priority ?? 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      if (input.activatedAt) automation.activatedAt = input.activatedAt;
      if (input.boundMediaId) automation.boundMediaId = input.boundMediaId;
      if (input.instagramAccountId) automation.instagramAccountId = input.instagramAccountId;
      if (input.facebookPageId) automation.facebookPageId = input.facebookPageId;
      automations.set(automation.id, automation);
      return copy(automation);
    },

    async updateAutomation(workspaceId, id, patch: UpdateAutomationInput, options) {
      const current = automations.get(id);
      if (!current || current.workspaceId !== workspaceId) return null;
      if (meantForAnotherStatus(current.status, patch.status, options?.expectedStatus)) throw new AutomationStatusChangedError(copy(current));
      if (options?.expectedVersion !== undefined && options.expectedVersion !== current.version) throw new AutomationChangedMeanwhileError(copy(current));
      const { boundMediaId, instagramAccountId, facebookPageId, provider, pausedReason, ...rest } = patch;
      if (options?.activeLimit !== undefined) {
        assertMayRun(workspaceId, current, {
          status: patch.status ?? current.status,
          instagramAccountId: (instagramAccountId === undefined && !facebookPageId ? current.instagramAccountId : instagramAccountId) ?? undefined,
          facebookPageId: (facebookPageId === undefined && !instagramAccountId ? current.facebookPageId : facebookPageId) ?? undefined,
        }, options.activeLimit);
      }
      // Awaited only after the save: like in the transaction of prisma.ts,
      // nobody else's save comes between the checks above and this one.
      const snapshot = options?.snapshotBy ? this.snapshotAutomation(workspaceId, id, options.snapshotBy) : undefined;
      // Saving a paused one again says nothing new about why it is paused.
      const stillPaused = current.status === "PAUSED" && patch.status === "PAUSED" && pausedReason === undefined;
      const pause = stillPaused ? {} : pauseColumnsFor(patch.status, pausedReason, new Date());
      // Mutual exclusion: clearing one channel implicitly unpins the other so
      // a single PATCH never leaves an automation pinned to two channels at
      // once. The route layer also rejects explicit dual-pins; this is the
      // last line of defense.
      const clearingInstagram = instagramAccountId === null;
      const clearingFacebook = facebookPageId === null;
      const updated: AutomationRecord = {
        ...current,
        ...rest,
        ...("pausedAt" in pause ? { pausedAt: pause.pausedAt?.toISOString(), pausedReason: pause.pausedReason ?? undefined } : {}),
        provider: provider
          ?? (facebookPageId ? "FACEBOOK" : instagramAccountId ? "INSTAGRAM" : current.provider),
        ...(boundMediaId === undefined ? {} : { boundMediaId: boundMediaId ?? undefined }),
        ...(instagramAccountId === undefined
          ? clearingFacebook
            ? { instagramAccountId: undefined }
            : {}
          : { instagramAccountId: instagramAccountId ?? undefined }),
        ...(facebookPageId === undefined
          ? clearingInstagram
            ? { facebookPageId: undefined }
            : {}
          : { facebookPageId: facebookPageId ?? undefined }),
        name: patch.name?.trim() || current.name,
        definition: patch.definition ? copy(patch.definition) : current.definition,
        version: current.version + 1,
        updatedAt: now(),
      };
      automations.set(id, updated);
      await snapshot;
      return copy(updated);
    },

    async listConnections(workspaceId) {
      return copy([...connections.values()]
        .filter((connection) => connection.workspaceId === workspaceId)
        .sort((a, b) => a.connectedAt.localeCompare(b.connectedAt)));
    },

    async listConnectionsExpiringBefore(before) {
      return copy([...connections.values()].filter((connection) =>
        connection.status === "CONNECTED" && (!connection.tokenExpiresAt || connection.tokenExpiresAt <= before),
      ));
    },

    async updateConnectionToken(id, accessTokenEncrypted, tokenExpiresAt, holding) {
      const connection = connections.get(id);
      if (!connection || (holding && connection.accessTokenEncrypted !== holding)) return false;
      connections.set(id, { ...connection, accessTokenEncrypted, tokenExpiresAt });
      return true;
    },

    async updateConnectionStatus(id, status, holding) {
      const connection = connections.get(id);
      if (!connection || (holding && connection.accessTokenEncrypted !== holding)) return false;
      connections.set(id, { ...connection, status });
      return true;
    },

    async findWorkspaceByInstagramAccount(igUserId) {
      const connection = [...connections.values()].find(
        (candidate) => candidate.igUserId === igUserId && candidate.status === "CONNECTED",
      );
      return connection ? { workspaceId: connection.workspaceId, connection: copy(connection) } : null;
    },

    async listConnectionsWithoutAppScopedId() {
      return copy([...connections.values()].filter((connection) => connection.status === "CONNECTED" && !connection.appScopedUserId));
    },

    async updateConnectionAppScopedId(id, appScopedUserId) {
      const connection = connections.get(id);
      if (connection) connections.set(id, { ...connection, appScopedUserId });
    },

    // Disconnecting, reconnecting, and Meta's data deletion requests.
    ...createMemoryMetaAccountStore({
      automations, automationVersions, connections, facebookPages, executions, outboundDeliveries,
      outboundUsageReservations, participants, participantIdsBySource, contacts, contactIdsBySender,
      messagingOptOuts, sequences, enrollments, enrollmentIdsByPair, broadcasts, webhookEvents,
      disconnectedMetaAccounts,
    }),

    // Facebook Page support (parallel to the IG block above). Only a tiny
    // surface for v1 (comment-reply automation) - no participants, contacts,
    // or sequences yet.
    async listFacebookPages(workspaceId) {
      return copy([...facebookPages.values()]
        .filter((page) => page.workspaceId === workspaceId)
        .sort((a, b) => a.connectedAt.localeCompare(b.connectedAt)));
    },
    async findWorkspaceByFacebookPage(pageId) {
      const page = [...facebookPages.values()].find(
        (candidate) => candidate.pageId === pageId && candidate.status === "CONNECTED",
      );
      return page ? { workspaceId: page.workspaceId, page: copy(page) } : null;
    },
    async upsertFacebookPage(input, options) {
      const existing = [...facebookPages.values()].find((page) => page.pageId === input.pageId);
      if (existing && existing.workspaceId !== input.workspaceId) {
        throw new FacebookPageOwnershipError();
      }
      if (!existing && typeof options?.limit === "number") assertRoom("facebook", countIn(facebookPages, input.workspaceId), options.limit);
      const record: FacebookPageConnectionRecord = {
        id: existing?.id ?? createId("facebook_page"),
        ...input,
        connectedAt: existing?.connectedAt ?? now(),
        ...(existing?.planLimitedAt ? { planLimitedAt: existing.planLimitedAt } : {}),
      };
      facebookPages.set(record.id, record);
      disconnectedMetaAccounts.delete(metaAccountKey({ workspaceId: record.workspaceId, provider: "FACEBOOK", accountId: record.pageId }));
      return copy(record);
    },
    async updateFacebookPageToken(id, accessTokenEncrypted, tokenExpiresAt) {
      const page = facebookPages.get(id);
      if (!page) return;
      facebookPages.set(id, { ...page, accessTokenEncrypted, ...(tokenExpiresAt ? { tokenExpiresAt } : {}) });
    },
    async updateFacebookPageStatus(id, status, holding) {
      const page = facebookPages.get(id);
      if (!page || (holding && page.accessTokenEncrypted !== holding)) return false;
      facebookPages.set(id, { ...page, status });
      return true;
    },
    async claimFacebookReplyRecipient(input) {
      const key = `${input.automationId}\0${input.pageId}\0${input.senderId}`;
      const existing = facebookReplyRecipients.get(key);
      if (
        existing && existing.eventId !== input.eventId
        && (existing.repliedAt || existing.claimExpiresAt > input.claimedAt)
      ) return false;
      facebookReplyRecipients.set(key, {
        ...existing,
        eventId: input.eventId,
        claimExpiresAt: input.claimExpiresAt,
      });
      return true;
    },
    async completeFacebookReplyRecipient(automationId, pageId, senderId, eventId, repliedAt) {
      const key = `${automationId}\0${pageId}\0${senderId}`;
      const existing = facebookReplyRecipients.get(key);
      if (existing?.eventId === eventId) facebookReplyRecipients.set(key, { ...existing, repliedAt });
    },
    async releaseFacebookReplyRecipient(automationId, pageId, senderId, eventId) {
      const key = `${automationId}\0${pageId}\0${senderId}`;
      const existing = facebookReplyRecipients.get(key);
      if (existing?.eventId === eventId && !existing.repliedAt) facebookReplyRecipients.delete(key);
    },
    async listAutomationsForFacebookPage(workspaceId, pageId) {
      return copy(
        [...automations.values()].filter(
          (automation) =>
            automation.workspaceId === workspaceId
            && automation.facebookPageId === pageId
            && automation.status === "ACTIVE",
        ),
      );
    },

    async upsertConnection(input, options) {
      // Several professional accounts may live in one workspace; keep siblings.
      const existing = [...connections.values()].find((connection) => connection.igUserId === input.igUserId);
      if (existing && existing.workspaceId !== input.workspaceId) throw new InstagramAccountOwnershipError();
      if (!existing && typeof options?.limit === "number") assertRoom("instagram", countIn(connections, input.workspaceId), options.limit);
      const connection: InstagramConnectionRecord = {
        id: existing?.id ?? createId("connection"),
        ...input,
        appScopedUserId: input.appScopedUserId ?? existing?.appScopedUserId,
        connectedAt: existing?.connectedAt ?? now(),
        ...(existing?.planLimitedAt ? { planLimitedAt: existing.planLimitedAt } : {}),
      };
      connections.set(connection.id, connection);
      disconnectedMetaAccounts.delete(metaAccountKey({ workspaceId: connection.workspaceId, provider: "INSTAGRAM", accountId: connection.igUserId }));
      return copy(connection);
    },

    async recordExecution(input: RecordExecutionInput): Promise<RecordExecutionResult> {
      const existing = [...executions.values()].find(
        (record) => record.workspaceId === input.workspaceId && record.dedupeKey === input.dedupeKey,
      );
      if (existing) return { created: false, record: copy(existing) };
      const record: ExecutionRecord = {
        id: createId("execution"),
        createdAt: now(),
        ...input,
        dispatchStatus: input.dispatchStatus ?? "CLAIMED",
      };
      executions.set(record.id, record);
      return { created: true, record: copy(record) };
    },

    async recordExecutions(inputs) {
      let created = 0;
      for (const input of inputs) {
        const existing = [...executions.values()].some(
          (record) => record.workspaceId === input.workspaceId && record.dedupeKey === input.dedupeKey,
        );
        if (existing) continue;
        const record: ExecutionRecord = {
          id: createId("execution"),
          createdAt: now(),
          ...input,
          dispatchStatus: input.dispatchStatus ?? "CLAIMED",
        };
        executions.set(record.id, record);
        created += 1;
      }
      return created;
    },

    async claimExecution(input) {
      const nowMs = Date.now();
      const dispatchLeaseExpiresAt = new Date(nowMs + EXECUTION_CLAIM_LEASE_MS).toISOString();
      const existing = [...executions.values()].find(
        (record) => record.workspaceId === input.workspaceId && record.dedupeKey === input.dedupeKey,
      );
      if (existing) {
        // Mirrors Prisma: take over only an abandoned PROCESSING claim.
        if (!isAbandonedExecutionClaim(existing, nowMs)) return false;
        executions.set(existing.id, { ...existing, dispatchLeaseExpiresAt });
        return true;
      }
      const record: ExecutionRecord = {
        id: createId("execution"),
        createdAt: now(),
        status: "PROCESSING",
        dispatchStatus: "CLAIMED",
        ...input,
        dispatchLeaseExpiresAt,
      };
      executions.set(record.id, record);
      return true;
    },

    async claimExecutionDispatch(input, options) {
      // The same dedupeKey is first written by recordExecution (PROCESSING/CLAIMED)
      // and then advanced to DISPATCHING here. Look for the prior row by
      // (workspaceId, dedupeKey) and only succeed if it is still in a
      // claimable state. The dispatchOwner collision check stays as a
      // secondary guard so two concurrent dispatchers cannot both win,
      // and the global dispatchOwner uniqueness check rejects token reuse
      // across executions.
      const ownerInUse = [...executions.values()].some(
        (record) => record.dispatchOwner === input.dispatchOwner,
      );
      if (ownerInUse) return false;
      const existing = [...executions.values()].find(
        (record) =>
          record.workspaceId === input.workspaceId
          && record.dedupeKey === input.dedupeKey,
      );
      if (existing && options?.onlyIfNew) return false;
      if (!existing) {
        // No prior recordExecution for this key - create one (rare; happens
        // for the first time a brand-new action is claimed).
        const record: ExecutionRecord = {
          id: createId("execution"),
          createdAt: now(),
          status: "PROCESSING",
          dispatchStatus: "DISPATCHING",
          ...input,
        };
        executions.set(record.id, record);
        return true;
      }
      // If the prior row already has a different dispatch owner actively
      // dispatching, refuse to clobber it. The owner above is unused, so
      // the conflict is the existing dispatch.
      if (
        existing.status === "PROCESSING"
        && existing.dispatchStatus === "DISPATCHING"
        && existing.dispatchOwner
        && existing.dispatchOwner !== input.dispatchOwner
      ) {
        return false;
      }
      // Existing record must still be PROCESSING (CLAIMED) to be claimable.
      // A terminal status (SENT/FAILED/SKIPPED) means the work is already
      // done; return false so the caller can short-circuit.
      if (existing.status !== "PROCESSING") return false;
      const updated: ExecutionRecord = {
        ...existing,
        dispatchStatus: "DISPATCHING",
        dispatchOwner: input.dispatchOwner,
        dispatchStartedAt: input.dispatchStartedAt,
        dispatchLeaseExpiresAt: input.dispatchLeaseExpiresAt,
      };
      executions.set(existing.id, updated);
      return true;
    },

    async getExecution(workspaceId, dedupeKey) {
      const record = [...executions.values()].find(
        (candidate) => candidate.workspaceId === workspaceId && candidate.dedupeKey === dedupeKey,
      );
      return record ? copy(record) : null;
    },

    async listAutomationExecutions(workspaceId, automationId, limit) {
      return [...executions.values()]
        .filter((record) => record.workspaceId === workspaceId && record.automationId === automationId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, Math.min(100, Math.max(0, limit)))
        .map(copy);
    },

    async completeExecution(workspaceId, dedupeKey, result) {
      const entry = [...executions.entries()].find(([, record]) =>
        record.workspaceId === workspaceId && record.dedupeKey === dedupeKey && record.status === "PROCESSING",
      );
      if (!entry) return;
      executions.set(entry[0], { ...entry[1], ...result });
    },

    async completeOwnedExecution(workspaceId, dedupeKey, dispatchOwner, result) {
      const entry = [...executions.entries()].find(([, record]) =>
        record.workspaceId === workspaceId
        && record.dedupeKey === dedupeKey
        && record.status === "PROCESSING"
        && record.dispatchStatus === "DISPATCHING"
        && record.dispatchOwner === dispatchOwner,
      );
      if (!entry) return false;
      executions.set(entry[0], { ...entry[1], ...result });
      return true;
    },

    async failAbandonedExecution(workspaceId, dedupeKey, observedAt, reason) {
      const observedAtMs = Date.parse(observedAt);
      if (!Number.isFinite(observedAtMs)) throw new Error("observedAt must be a valid timestamp");
      const entry = [...executions.entries()].find(([, record]) => {
        if (
          record.workspaceId !== workspaceId
          || record.dedupeKey !== dedupeKey
          || record.status !== "PROCESSING"
          || record.dispatchStatus !== "DISPATCHING"
        ) return false;
        const startedAtMs = record.dispatchStartedAt ? Date.parse(record.dispatchStartedAt) : Number.NaN;
        const leaseExpiresAtMs = record.dispatchLeaseExpiresAt
          ? Date.parse(record.dispatchLeaseExpiresAt)
          : Number.NaN;
        return !record.dispatchOwner
          || !Number.isFinite(startedAtMs)
          || !Number.isFinite(leaseExpiresAtMs)
          || leaseExpiresAtMs <= observedAtMs;
      });
      if (!entry) return false;
      executions.set(entry[0], { ...entry[1], status: "FAILED", reason });
      return true;
    },

    async listStaleExecutionClaims(cutoffIso, limit) {
      const cutoffMs = Date.parse(cutoffIso);
      return [...executions.values()]
        .filter((record) => isStaleExecutionClaim(record, cutoffMs))
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        .slice(0, Math.max(0, limit))
        .map(copy);
    },

    async failStaleExecutionClaim(id, cutoffIso, reason) {
      const record = executions.get(id);
      if (!record || !isStaleExecutionClaim(record, Date.parse(cutoffIso))) return false;
      executions.set(id, { ...record, status: "FAILED", reason });
      return true;
    },

    async releaseExecutionClaim(workspaceId, dedupeKey) {
      const entry = [...executions.entries()].find(([, record]) =>
        record.workspaceId === workspaceId && record.dedupeKey === dedupeKey && record.status === "PROCESSING",
      );
      if (entry) executions.delete(entry[0]);
    },

    async deleteUnmatchedExecutions(beforeIso, limit) {
      const old = [...executions.values()]
        .filter((execution) => execution.status === "SKIPPED" && execution.reason === NO_MATCH_REASON && execution.createdAt < beforeIso)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .slice(0, Math.max(0, limit));
      for (const execution of old) executions.delete(execution.id);
      return old.length;
    },

    async releaseOwnedExecutionClaim(workspaceId, dedupeKey, dispatchOwner) {
      const entry = [...executions.entries()].find(([, record]) =>
        record.workspaceId === workspaceId
        && record.dedupeKey === dedupeKey
        && record.status === "PROCESSING"
        && record.dispatchStatus === "DISPATCHING"
        && record.dispatchOwner === dispatchOwner,
      );
      if (!entry) return false;
      executions.delete(entry[0]);
      return true;
    },

    async hasExecution(workspaceId, dedupeKey) {
      return [...executions.values()].some(
        (record) => record.workspaceId === workspaceId && record.dedupeKey === dedupeKey,
      );
    },

    async listRecentOutboundFailures(workspaceId, limit) {
      return copy(
        [...outboundDeliveries.values()]
          .filter((record) => record.workspaceId === workspaceId && record.state === "FAILED" && !skipReason(record))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
          .slice(0, limit),
      );
    },

    async listOutboundDeliveriesForRecipient(workspaceId, instagramAccountId, recipientId, limit) {
      return copy(
        [...outboundDeliveries.values()]
          .filter((record) => record.workspaceId === workspaceId
            && record.instagramAccountId === instagramAccountId
            && record.recipientId === recipientId)
          .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
          .slice(0, Math.max(0, limit)),
      );
    },

    async listOutboundDeliveriesForRecipientPage(workspaceId, instagramAccountId, recipientId, options) {
      const sorted = [...outboundDeliveries.values()]
        .filter((record) => record.workspaceId === workspaceId
          && record.instagramAccountId === instagramAccountId
          && record.recipientId === recipientId)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
      const cursor = options.cursor ? decodeInboxCursor(options.cursor, "messages") : undefined;
      // Keyset, matching prisma.ts: the id tie-break applies only to a cursor
      // id from this table; a cross-source cursor (`~`) keeps every row at the
      // boundary timestamp.
      const after = cursor
        ? sorted.filter((record) => record.createdAt < cursor.at || (record.createdAt === cursor.at
          && (!cursor.id.startsWith("delivery_") || record.id.localeCompare(cursor.id) < 0)))
        : sorted;
      const page = after.slice(0, options.limit + 1);
      const hasMore = page.length > options.limit;
      const records = page.slice(0, options.limit);
      const last = records.at(-1);
      return {
        records: copy(records),
        ...(hasMore && last ? { nextCursor: encodeInboxCursor({ kind: "messages", at: last.createdAt, id: last.id }) } : {}),
      };
    },

    async ensureOutboundDelivery(input: EnsureOutboundDeliveryInput) {
      return ensureDeliveryRecord(input);
    },

    async ensureOutboundDeliveries(inputs: EnsureOutboundDeliveryInput[]) {
      return inputs.map(ensureDeliveryRecord);
    },

    async getOutboundDelivery(deliveryKey) {
      const record = outboundDeliveries.get(deliveryKey);
      return record ? copy(record) : null;
    },

    async setUnsentDeliveryPayload(deliveryKey, payload) {
      const record = outboundDeliveries.get(deliveryKey);
      if (!record || (record.state !== "PENDING" && !(record.state === "FAILED" && record.retryable))) return;
      outboundDeliveries.set(deliveryKey, { ...record, payload: copy(payload), updatedAt: now() });
    },

    async prepareOutboundDelivery(input) {
      const { owner, leaseUntil, periodStart, monthlyLimit, ...deliveryInput } = input;
      validateUtcDate(periodStart);
      if (monthlyLimit !== null && (!Number.isInteger(monthlyLimit) || monthlyLimit < 0)) {
        throw new Error("monthlyLimit must be a non-negative integer or null");
      }

      let existing = outboundDeliveries.get(input.deliveryKey);
      if (!existing) {
        const timestamp = now();
        existing = {
          ...copy(deliveryInput),
          id: createId("delivery"),
          state: "PENDING",
          retryable: false,
          attemptCount: 0,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        outboundDeliveries.set(input.deliveryKey, existing);
      }
      if (
        existing.state === "SENT"
        || existing.state === "UNKNOWN"
        // Prisma only claims PENDING / retryable FAILED rows, so a cancelled
        // broadcast recipient is terminal there too.
        || existing.state === "CANCELLED"
        || (existing.state === "FAILED" && !existing.retryable)
      ) {
        return { status: "TERMINAL" as const, record: existing };
      }
      if (existing.state === "CLAIMED") {
        return { status: "BUSY" as const, record: existing };
      }

      const claimed: OutboundDeliveryRecord = {
        ...existing,
        state: "CLAIMED",
        retryable: false,
        resultCode: undefined,
        claimOwner: owner,
        claimExpiresAt: leaseUntil,
        attemptCount: existing.attemptCount + 1,
        lastError: undefined,
        updatedAt: now(),
      };
      outboundDeliveries.set(input.deliveryKey, claimed);

      if (outboundUsageReservations.has(input.deliveryKey)) {
        return { status: "CLAIMED" as const, record: copy(claimed) };
      }

      const usageKey = `${existing.workspaceId}:${periodStart}`;
      const used = outboundMonthlyUsage.get(usageKey) ?? 0;
      if (monthlyLimit !== null && used >= monthlyLimit) {
        const rejected: OutboundDeliveryRecord = {
          ...claimed,
          state: "FAILED",
          retryable: input.kind === "SEQUENCE_STEP",
          resultCode: "SUPPRESSED",
          claimOwner: undefined,
          claimExpiresAt: undefined,
          lastError: "Monthly delivery limit reached",
          updatedAt: now(),
        };
        outboundDeliveries.set(input.deliveryKey, rejected);
        return { status: "QUOTA_REJECTED" as const, record: copy(rejected) };
      }

      outboundUsageReservations.set(input.deliveryKey, usageKey);
      outboundMonthlyUsage.set(usageKey, used + 1);
      return { status: "CLAIMED" as const, record: copy(claimed) };
    },

    async reopenRefusedReply(deliveryKey, atIso) {
      const record = outboundDeliveries.get(deliveryKey);
      if (record?.kind !== "MANUAL_INBOX" || record.state !== "FAILED") return false;
      outboundDeliveries.set(deliveryKey, { ...record, retryable: true, createdAt: atIso, updatedAt: now() });
      return true;
    },

    async releaseOutboundDeliveryReservation(deliveryKey) {
      const usageKey = outboundUsageReservations.get(deliveryKey);
      if (!usageKey) return false;
      outboundUsageReservations.delete(deliveryKey);
      outboundMonthlyUsage.set(usageKey, Math.max(0, (outboundMonthlyUsage.get(usageKey) ?? 0) - 1));
      return true;
    },

    async claimOutboundDelivery(deliveryKey, owner, leaseUntil) {
      const record = outboundDeliveries.get(deliveryKey);
      if (!record) throw new Error("Outbound delivery not found");
      if (record.state !== "PENDING" && !(record.state === "FAILED" && record.retryable)) {
        return { claimed: false, record: copy(record) };
      }
      const claimed: OutboundDeliveryRecord = {
        ...record,
        state: "CLAIMED",
        retryable: false,
        resultCode: undefined,
        claimOwner: owner,
        claimExpiresAt: leaseUntil,
        attemptCount: record.attemptCount + 1,
        lastError: undefined,
        updatedAt: now(),
      };
      outboundDeliveries.set(deliveryKey, claimed);
      return { claimed: true, record: copy(claimed) };
    },

    async completeOutboundDelivery(deliveryKey, owner, providerMessageId, sentAt, recipientId) {
      const record = outboundDeliveries.get(deliveryKey);
      if (record?.state !== "CLAIMED" || record.claimOwner !== owner) return false;
      outboundDeliveries.set(deliveryKey, {
        ...record,
        state: "SENT",
        retryable: false,
        resultCode: "DELIVERED",
        claimOwner: undefined,
        claimExpiresAt: undefined,
        providerMessageId,
        recipientId: record.recipientId ?? recipientId,
        lastError: undefined,
        sentAt,
        updatedAt: now(),
      });
      return true;
    },

    async failOutboundDelivery(deliveryKey, owner, error, retryable, resultCode) {
      const record = outboundDeliveries.get(deliveryKey);
      if (record?.state !== "CLAIMED" || record.claimOwner !== owner) return false;
      outboundDeliveries.set(deliveryKey, {
        ...record,
        state: "FAILED",
        retryable,
        resultCode,
        claimOwner: undefined,
        claimExpiresAt: undefined,
        lastError: error,
        updatedAt: now(),
      });
      return true;
    },

    async clearUndeliveredStep(workspaceId, deliveryKey, executionKey, evenIfUnsure = false) {
      const delivery = outboundDeliveries.get(deliveryKey);
      if (delivery && delivery.state !== "FAILED" && !(evenIfUnsure && delivery.state === "UNKNOWN")) return false;
      outboundDeliveries.delete(deliveryKey);
      for (const [id, execution] of executions) {
        if (execution.workspaceId === workspaceId && execution.dedupeKey === executionKey && execution.status === "FAILED") executions.delete(id);
      }
      return true;
    },

    async markOutboundDeliveryUnknown(deliveryKey, owner, error) {
      const record = outboundDeliveries.get(deliveryKey);
      if (record?.state !== "CLAIMED" || (owner !== undefined && record.claimOwner !== owner)) {
        return false;
      }
      outboundDeliveries.set(deliveryKey, {
        ...record,
        state: "UNKNOWN",
        retryable: false,
        resultCode: "AMBIGUOUS",
        claimOwner: undefined,
        claimExpiresAt: undefined,
        lastError: error,
        updatedAt: now(),
      });
      return true;
    },

    async listExpiredDeliveryClaims(nowIso, limit) {
      return copy([...outboundDeliveries.values()]
        .filter((record) =>
          record.state === "CLAIMED"
          && record.claimExpiresAt !== undefined
          && record.claimExpiresAt <= nowIso)
        .sort((left, right) =>
          (left.claimExpiresAt ?? "").localeCompare(right.claimExpiresAt ?? ""))
        .slice(0, Math.max(0, limit)));
    },

    async listOutboundDeliveryProblems(workspaceId, limit, automationId) {
      return copy([...outboundDeliveries.values()]
        .filter((record) => record.workspaceId === workspaceId && (!automationId || record.automationId === automationId)
          && (record.state === "FAILED" || record.state === "UNKNOWN") && !skipReason(record))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, Math.min(100, Math.max(0, limit))));
    },

    async countDeliveryProblemsByAutomation(workspaceId, sinceIso) {
      const counts: Record<string, number> = {};
      for (const record of outboundDeliveries.values()) {
        const id = record.automationId;
        if (!id || record.workspaceId !== workspaceId || record.updatedAt < sinceIso) continue;
        if ((record.state !== "FAILED" && record.state !== "UNKNOWN") || skipReason(record) || isRetryComing(record)) continue;
        counts[id] = (counts[id] ?? 0) + 1;
      }
      return counts;
    },

    async claimAutomationSendSlots(automationId, utcDate, amount, limit) {
      validateQuotaRequest(utcDate, amount, limit);
      const key = `${automationId}:${utcDate}`;
      const reserved = automationDailySendCounters.get(key) ?? 0;
      if (reserved + amount > limit) return false;
      automationDailySendCounters.set(key, reserved + amount);
      return true;
    },

    async releaseAutomationSendSlots(automationId, utcDate, amount) {
      validatePositiveInteger(amount, "amount");
      validateUtcDate(utcDate);
      const key = `${automationId}:${utcDate}`;
      const reserved = automationDailySendCounters.get(key) ?? 0;
      automationDailySendCounters.set(key, Math.max(0, reserved - amount));
    },

    async createParticipant(input: CreateParticipantInput) {
      const sourceKey = `${input.workspaceId}:${input.instagramAccountId}:${input.sourceCommentId}`;
      const existingId = participantIdsBySource.get(sourceKey);
      if (existingId) {
        const existing = participants.get(existingId);
        if (existing) return { created: false, record: copy(existing) };
      }
      const holder = input.oncePerPersonKey
        ? [...participants.values()].find((participant) => participant.oncePerPersonKey === input.oncePerPersonKey)
        : undefined;
      if (holder) return { created: false, record: copy(holder) };
      const timestamp = now();
      const record: AutomationParticipantRecord = {
        ...input,
        id: createId("participant"),
        sourceMediaSnapshot: copy(input.sourceMediaSnapshot),
        state: input.state ?? "COMMENT_MATCHED",
        publicReplyStatus: input.publicReplyStatus ?? "PENDING",
        openingStatus: input.openingStatus ?? "PENDING",
        finalDeliveryStatus: input.finalDeliveryStatus ?? "PENDING",
        recheckCount: input.recheckCount ?? 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      participants.set(record.id, record);
      participantIdsBySource.set(sourceKey, record.id);
      return { created: true, record: copy(record) };
    },

    async getParticipant(workspaceId, instagramAccountId, id) {
      const record = participants.get(id);
      return record?.workspaceId === workspaceId && record.instagramAccountId === instagramAccountId
        ? copy(record)
        : null;
    },

    async findParticipantBySource(workspaceId, instagramAccountId, sourceCommentId) {
      const id = participantIdsBySource.get(`${workspaceId}:${instagramAccountId}:${sourceCommentId}`);
      const record = id ? participants.get(id) : undefined;
      return record ? copy(record) : null;
    },

    async findPendingParticipant(instagramAccountId, igScopedUserId) {
      const record = [...participants.values()]
        .filter((participant) =>
          participant.instagramAccountId === instagramAccountId
          && participant.igScopedUserId === igScopedUserId
          && !["LINK_SENT", "EXPIRED", "FAILED"].includes(participant.state),
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      return record ? copy(record) : null;
    },

    async findTurnHolder(turn) {
      const record = [...participants.values()].find((participant) => participant.oncePerPersonKey === turn);
      return record ? copy(record) : null;
    },

    async listCommenterParticipants(workspaceId, instagramAccountId, sourceCommentId, igScopedUserId) {
      return copy([...participants.values()]
        .filter((participant) =>
          participant.workspaceId === workspaceId
          && participant.instagramAccountId === instagramAccountId
          && (participant.sourceCommentId === sourceCommentId
            || (igScopedUserId !== undefined && participant.igScopedUserId === igScopedUserId && participant.openingStatus === "SENT")))
        .sort((a, b) => (b.openingSentAt ?? "9").localeCompare(a.openingSentAt ?? "9"))
        .slice(0, 100));
    },

    async transitionParticipant(id, expectedStates: ParticipantState[], patch: ParticipantPatch) {
      // Compare-and-set: re-read after the local copy is taken so a
      // concurrent writer that ran during an await boundary cannot sneak
      // past the expectedStates check. JS is single-threaded, but two
      // await-separated pieces of code can interleave; without the re-read
      // a second writer could see a stale state and overwrite the first.
      const current = participants.get(id);
      if (!current || !expectedStates.includes(current.state)) return null;
      const turn = patch.oncePerPersonKey;
      if (turn && [...participants.values()].some((other) => other.id !== id && other.oncePerPersonKey === turn)) return null;
      const updated: AutomationParticipantRecord = {
        ...current,
        ...patch,
        oncePerPersonKey: turn === null ? undefined : turn ?? current.oncePerPersonKey,
        updatedAt: now(),
      };
      // Re-check immediately before the write: a concurrent transition
      // (and subsequent set) would have already left the map holding a
      // record whose state no longer matches expectedStates. Drop the
      // update in that case so the caller's intended CAS-style transition
      // fails closed.
      const refetched = participants.get(id);
      if (!refetched || refetched !== current || !expectedStates.includes(refetched.state)) {
        return null;
      }
      participants.set(id, updated);
      return copy(updated);
    },

    async bindNextMedia(workspaceId, automationId, mediaId, publishedAt) {
      const current = automations.get(automationId);
      if (
        !current
        || current.workspaceId !== workspaceId
        || current.status !== "ACTIVE"
        || current.boundMediaId
        || !current.activatedAt
        || publishedAt <= current.activatedAt
      ) return false;
      automations.set(automationId, { ...current, boundMediaId: mediaId, updatedAt: now() });
      return true;
    },

    async listParticipants(workspaceId, automationId, limit) {
      return copy(
        [...participants.values()]
          .filter((participant) => participant.workspaceId === workspaceId && participant.automationId === automationId)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, limit),
      );
    },

    async listRecentParticipants(workspaceId, limit, automationId) {
      return copy(
        [...participants.values()]
          .filter((participant) => participant.workspaceId === workspaceId && (!automationId || participant.automationId === automationId))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
          .slice(0, limit),
      );
    },

    async expireParticipantsByInstagramAccount(instagramAccountId, reason) {
      let count = 0;
      for (const [id, participant] of participants.entries()) {
        if (participant.instagramAccountId !== instagramAccountId || ["LINK_SENT", "EXPIRED", "FAILED"].includes(participant.state)) continue;
        participants.set(id, { ...participant, state: "EXPIRED", finalDeliveryError: reason, updatedAt: now() });
        count += 1;
      }
      return count;
    },

    async deleteParticipantsByWorkspaceIds(workspaceIds) {
      const workspaceIdSet = new Set(workspaceIds);
      let count = 0;
      for (const [id, participant] of participants.entries()) {
        if (!workspaceIdSet.has(participant.workspaceId)) continue;
        participants.delete(id);
        participantIdsBySource.delete(`${participant.workspaceId}:${participant.instagramAccountId}:${participant.sourceCommentId}`);
        count += 1;
      }
      return count;
    },

    async expireStaleParticipants(nowIso, reason) {
      const nowMs = Date.parse(nowIso);
      let count = 0;
      for (const [id, participant] of participants.entries()) {
        if (["LINK_SENT", "EXPIRED", "FAILED"].includes(participant.state)) continue;
        // Rows without an explicit window age out 24h after their last step.
        const expiresAt = participant.messagingWindowExpiresAt
          ? Date.parse(participant.messagingWindowExpiresAt)
          : Date.parse(participant.updatedAt) + MESSAGING_WINDOW_MS;
        if (!Number.isFinite(expiresAt) || expiresAt > nowMs) continue;
        participants.set(id, { ...participant, state: "EXPIRED", finalDeliveryError: reason, updatedAt: now() });
        count += 1;
      }
      return count;
    },

    async deleteStaleTerminalParticipants(beforeIso) {
      const beforeMs = Date.parse(beforeIso);
      let count = 0;
      for (const [id, participant] of participants.entries()) {
        if (!["LINK_SENT", "EXPIRED", "FAILED"].includes(participant.state)) continue;
        if (Date.parse(participant.updatedAt) >= beforeMs) continue;
        participants.delete(id);
        participantIdsBySource.delete(`${participant.workspaceId}:${participant.instagramAccountId}:${participant.sourceCommentId}`);
        count += 1;
      }
      return count;
    },

    async touchContact(workspaceId, instagramAccountId, igScopedUserId, seenAt): Promise<TouchContactResult> {
      const senderKey = `${workspaceId}:${instagramAccountId}:${igScopedUserId}`;
      const existingId = contactIdsBySender.get(senderKey);
      if (existingId) {
        const existing = contacts.get(existingId);
        if (existing) {
          const updated: AutomationContactRecord = {
            ...existing,
            createdAt: seenAt < existing.createdAt ? seenAt : existing.createdAt,
            lastSeenAt: seenAt > existing.lastSeenAt ? seenAt : existing.lastSeenAt,
            inboxStatus: "OPEN",
            updatedAt: now(),
          };
          contacts.set(existingId, updated);
          return { created: false, record: copy(updated) };
        }
      }
      const timestamp = now();
      const record: AutomationContactRecord = {
        id: createId("contact"),
        workspaceId,
        instagramAccountId,
        igScopedUserId,
        // Mirrors the AutomationContact_username_on_create trigger.
        ...latestSenderUsername(workspaceId, instagramAccountId, igScopedUserId),
        state: "NONE",
        attempts: 0,
        tags: [],
        ...rememberedOptOut(workspaceId, instagramAccountId, igScopedUserId),
        score: 0,
        leadStatus: "NEW",
        inboxStatus: "OPEN",
        inboxFavorite: false,
        // Honour the caller's timestamp verbatim, exactly as the Prisma
        // repository does. This used to floor a new contact's lastSeenAt at
        // now(), which the update path above never did - so a contact created
        // from a backdated webhook read as "just seen", and any 24-hour
        // messaging-window check against it silently passed.
        lastSeenAt: seenAt,
        createdAt: seenAt,
        updatedAt: timestamp,
      };
      contacts.set(record.id, record);
      contactIdsBySender.set(senderKey, record.id);
      return { created: true, record: copy(record) };
    },

    async getContact(workspaceId, instagramAccountId, igScopedUserId) {
      const id = contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      const record = id ? contacts.get(id) : undefined;
      return record ? copy(record) : null;
    },

    async reconcileContacts(workspaceId, candidates: ContactReconcileCandidate[]) {
      let created = 0;
      for (const candidate of candidates) {
        const senderKey = `${workspaceId}:${candidate.instagramAccountId}:${candidate.igScopedUserId}`;
        const existingId = contactIdsBySender.get(senderKey);
        const existing = existingId ? contacts.get(existingId) : undefined;
        if (existing) {
          // Mirrors the ON CONFLICT branch: only the two dates widen. The
          // conversation stays CLOSED if it was closed, and updatedAt stays.
          contacts.set(existing.id, {
            ...existing,
            createdAt: candidate.firstSeenAt < existing.createdAt ? candidate.firstSeenAt : existing.createdAt,
            lastSeenAt: candidate.lastSeenAt > existing.lastSeenAt ? candidate.lastSeenAt : existing.lastSeenAt,
          });
          continue;
        }
        const record: AutomationContactRecord = {
          id: createId("contact"),
          workspaceId,
          instagramAccountId: candidate.instagramAccountId,
          igScopedUserId: candidate.igScopedUserId,
          // Mirrors the AutomationContact_username_on_create trigger.
          ...latestSenderUsername(workspaceId, candidate.instagramAccountId, candidate.igScopedUserId),
          state: "NONE",
          attempts: 0,
          tags: [],
          ...rememberedOptOut(workspaceId, candidate.instagramAccountId, candidate.igScopedUserId),
          score: 0,
          leadStatus: "NEW",
          inboxStatus: "OPEN",
          inboxFavorite: false,
          lastSeenAt: candidate.lastSeenAt,
          createdAt: candidate.firstSeenAt,
          updatedAt: now(),
        };
        contacts.set(record.id, record);
        contactIdsBySender.set(senderKey, record.id);
        created += 1;
      }
      return created;
    },

    async rememberContactUsernames(workspaceId, entries) {
      rememberContactUsernames(workspaceId, entries);
    },

    async getContactsByInstagramIdentities(workspaceId, identities) {
      const result: AutomationContactRecord[] = [];
      const seen = new Set<string>();
      for (const identity of identities) {
        const senderKey = `${workspaceId}:${identity.instagramAccountId}:${identity.igScopedUserId}`;
        if (seen.has(senderKey)) continue;
        seen.add(senderKey);
        const id = contactIdsBySender.get(senderKey);
        const record = id ? contacts.get(id) : undefined;
        if (record) result.push(record);
      }
      return copy(result);
    },

    async setContactAwaitingEmail(workspaceId, instagramAccountId, igScopedUserId, automationId, atIso) {
      const id = contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      if (!id) throw new Error("Contact not found");
      const current = contacts.get(id)!;
      const updated: AutomationContactRecord = {
        ...current,
        state: "AWAITING_EMAIL",
        awaitingAutomationId: automationId,
        awaitingSince: atIso,
        attempts: 0,
        emailRequestedBy: automationId,
        emailRequestedAt: atIso,
        updatedAt: now(),
      };
      contacts.set(id, updated);
      return copy(updated);
    },

    async captureContactEmail(workspaceId, instagramAccountId, igScopedUserId, email, atIso, automationId) {
      const id = contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      if (!id) throw new Error("Contact not found");
      const current = contacts.get(id)!;
      const updated: AutomationContactRecord = {
        ...current,
        email: email.trim().toLowerCase(),
        state: current.state === "AWAITING_EMAIL" ? "AWAITING_EMAIL" : "CAPTURED",
        ...(current.state === "AWAITING_EMAIL" ? {} : {
          awaitingAutomationId: undefined,
          awaitingSince: undefined,
        }),
        attempts: 0,
        tags: current.tags.includes("email_captured") ? current.tags : [...current.tags, "email_captured"],
        score: Math.min(current.score + 10, 9999),
        lastSeenAt: atIso > current.lastSeenAt ? atIso : current.lastSeenAt,
        ...(automationId ? {
          emailCapturedBy: automationId,
          emailCapturedAt: atIso,
          ...(current.emailRequestedBy === automationId ? {} : { emailRequestedBy: automationId, emailRequestedAt: atIso }),
        } : {}),
        updatedAt: now(),
      };
      contacts.set(id, updated);
      return copy(updated);
    },

    async bumpContactEmailAttempt(workspaceId, instagramAccountId, igScopedUserId, atIso) {
      const id = contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      if (!id) throw new Error("Contact not found");
      const current = contacts.get(id)!;
      const updated: AutomationContactRecord = {
        ...current,
        attempts: current.attempts + 1,
        ...(atIso ? { awaitingSince: atIso } : {}),
        updatedAt: now(),
      };
      contacts.set(id, updated);
      return updated.attempts;
    },

    async clearContactAwaitingEmail(workspaceId, instagramAccountId, igScopedUserId) {
      const id = contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      if (!id) return;
      const current = contacts.get(id)!;
      contacts.set(id, {
        ...current,
        state: current.email ? "CAPTURED" : "NONE",
        awaitingAutomationId: undefined,
        awaitingSince: undefined,
        awaitingFields: undefined,
        updatedAt: now(),
      });
    },

    async beginContactFieldCollection(workspaceId, instagramAccountId, igScopedUserId, remainingFields, automationId, atIso) {
      const id = contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      if (!id) throw new Error("Contact not found");
      const current = contacts.get(id)!;
      const updated: AutomationContactRecord = {
        ...current,
        state: "AWAITING_FIELD",
        awaitingAutomationId: automationId,
        awaitingSince: atIso,
        awaitingFields: copy(remainingFields),
        updatedAt: now(),
      };
      contacts.set(id, updated);
      return copy(updated);
    },

    async recordContactFieldAnswer(workspaceId, instagramAccountId, igScopedUserId, fieldId, answer, remainingAfter, atIso) {
      const id = contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      if (!id) throw new Error("Contact not found");
      const current = contacts.get(id)!;
      // Mirrors Prisma's compare-and-set: only the outstanding question can be answered.
      if (current.state !== "AWAITING_FIELD" || current.awaitingFields?.[0]?.id !== fieldId) return null;
      const updated: AutomationContactRecord = {
        ...current,
        fields: { ...(current.fields ?? {}), [fieldId]: cutText(answer.trim(), 200) },
        fieldAnswers: rememberAnswer(current.fieldAnswers, answeredQuestion(current, fieldId, answer, atIso)),
        awaitingFields: copy(remainingAfter),
        state: remainingAfter.length > 0 ? "AWAITING_FIELD" : "CAPTURED",
        ...(remainingAfter.length === 0 ? { awaitingAutomationId: undefined, awaitingSince: undefined } : { awaitingSince: atIso }),
        lastSeenAt: atIso > current.lastSeenAt ? atIso : current.lastSeenAt,
        updatedAt: now(),
      };
      contacts.set(id, updated);
      return copy(updated);
    },

    async recordMessagingOptOut(record) {
      const key = `${record.workspaceId}:${record.instagramAccountId}:${record.igScopedUserId}`;
      if (!messagingOptOuts.has(key)) messagingOptOuts.set(key, copy(record));
    },

    async clearMessagingOptOut(workspaceId, instagramAccountId, igScopedUserId) {
      return messagingOptOuts.delete(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
    },

    async findMessagingOptOut(workspaceId, instagramAccountId, igScopedUserId) {
      const record = messagingOptOuts.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      return record ? copy(record) : null;
    },

    async suppressContact(workspaceId, instagramAccountId, igScopedUserId, atIso) {
      await this.recordMessagingOptOut({ workspaceId, instagramAccountId, igScopedUserId, source: "stop", optedOutAt: atIso });
      const person = `${workspaceId}:${instagramAccountId}:${igScopedUserId}`;
      const remembered = messagingOptOuts.get(person)!;
      if (remembered.optedOutAt < atIso) messagingOptOuts.set(person, { ...remembered, optedOutAt: atIso });
      const id = contactIdsBySender.get(person);
      if (!id) return null;
      const current = contacts.get(id)!;
      const updated: AutomationContactRecord = {
        ...current,
        suppressedAt: current.suppressedAt && current.suppressedAt > atIso ? current.suppressedAt : atIso,
        state: current.email ? "CAPTURED" : "NONE",
        awaitingAutomationId: undefined,
        awaitingSince: undefined,
        awaitingFields: undefined,
        tags: current.tags.includes("opted_out") ? current.tags : [...current.tags, "opted_out"],
        lastSeenAt: atIso > current.lastSeenAt ? atIso : current.lastSeenAt,
        updatedAt: now(),
      };
      contacts.set(id, updated);
      await this.cancelEnrollmentsForContact(id);
      return copy(updated);
    },

    async hasFinishedLeadForm({ workspaceId, automationId, instagramAccountId, igScopedUserId, leadKeys, beforeIso }) {
      return [...outboundDeliveries.values()].some((delivery) => delivery.workspaceId === workspaceId
        && delivery.createdAt < beforeIso
        && (leadKeys.includes(delivery.deliveryKey)
          || (delivery.instagramAccountId === instagramAccountId
            && delivery.recipientId === igScopedUserId
            && delivery.automationId === automationId
            && delivery.kind === "EMAIL_CAPTURE"
            && ["SENT", "CLAIMED", "UNKNOWN"].includes(delivery.state)
            && LEAD_FORM_CLOSINGS.some((closing) => delivery.deliveryKey.endsWith(closing)))));
    },

    async liftOptOut(workspaceId, instagramAccountId, igScopedUserId, atIso) {
      const person = `${workspaceId}:${instagramAccountId}:${igScopedUserId}`;
      const remembered = messagingOptOuts.get(person);
      const forgotten = remembered !== undefined && remembered.optedOutAt < atIso && messagingOptOuts.delete(person);
      const current = contacts.get(contactIdsBySender.get(person) ?? "");
      if (!current?.suppressedAt || current.suppressedAt >= atIso) return forgotten;
      contacts.set(current.id, {
        ...current, suppressedAt: undefined, tags: current.tags.filter((tag) => tag !== "opted_out"), updatedAt: now(),
      });
      return true;
    },

    async listCaptureQuestions(workspaceId, automationIds) {
      const mine = [...automations.values()].filter((automation) => automation.workspaceId === workspaceId);
      const older = [...automationVersions.values()].flat()
        .filter((version) => version.workspaceId === workspaceId
          && (automationIds.includes(version.automationId) || mine.some((automation) => automation.id === version.automationId)))
        .sort((a, b) => b.snapshotAt.localeCompare(a.snapshotAt));
      return [
        ...mine.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((automation) => ({ automationId: automation.id, definition: automation.definition })),
        ...older,
      ].flatMap(({ automationId, definition }) => (definition.version === 1 ? definition.emailCapture?.fields ?? [] : [])
        .map((field) => ({ automationId, fieldId: field.id, question: field.question })));
    },

    async listAnswerShapes(workspaceId) {
      return answerShapes([...contacts.values()].filter((contact) => contact.workspaceId === workspaceId));
    },

    async countCapturedContacts(workspaceId) {
      return [...contacts.values()].filter(
        (contact) => contact.workspaceId === workspaceId && CAPTURED_STATES.includes(contact.state) && Boolean(contact.email),
      ).length;
    },

    async countEmailCaptureFunnel(workspaceId, automationId, sinceIso) {
      const own = [...contacts.values()].filter((contact) => contact.workspaceId === workspaceId);
      return {
        asked: own.filter((contact) => contact.emailRequestedBy === automationId && (contact.emailRequestedAt ?? "") >= sinceIso).length,
        captured: own.filter((contact) => contact.emailCapturedBy === automationId && (contact.emailCapturedAt ?? "") >= sinceIso).length,
      };
    },

    async listCapturedContacts(workspaceId, limit): Promise<CapturedContactSummary[]> {
      return [...contacts.values()]
        .filter((contact) => contact.workspaceId === workspaceId && CAPTURED_STATES.includes(contact.state) && Boolean(contact.email))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((contact) => ({
          id: contact.id,
          email: contact.email!,
          instagramAccountId: contact.instagramAccountId,
          // updatedAt moves on every later edit; it is only the fallback for
          // addresses captured before emailCapturedAt existed.
          capturedAt: contact.emailCapturedAt ?? contact.updatedAt,
        }));
    },

    async countSuppressedContacts(workspaceId) {
      return [...contacts.values()].filter((c) => c.workspaceId === workspaceId && Boolean(c.suppressedAt)).length;
    },

    async getContactById(workspaceId, contactId) {
      const record = contacts.get(contactId);
      return record && record.workspaceId === workspaceId ? copy(record) : null;
    },

    async setContactTags(workspaceId, instagramAccountId, igScopedUserId, tags) {
      const id = contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      if (!id) return null;
      const current = contacts.get(id);
      if (!current) return null;
      // Manual tags replace previous manual tags; automatic labels always survive.
      const updated: AutomationContactRecord = { ...applyContactPatch(current, { tags: { replace: tags } }), updatedAt: now() };
      contacts.set(id, updated);
      return copy(updated);
    },

    async addContactTags(workspaceId, instagramAccountId, igScopedUserId, tags) {
      const id = contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      if (!id) return null;
      const current = contacts.get(id);
      if (!current) return null;
      const merged = [...new Set([...current.tags, ...tags.map((t) => t.trim().toLowerCase()).filter(Boolean)])];
      if (merged.length === current.tags.length) return copy(current);
      const updated: AutomationContactRecord = { ...current, tags: merged.slice(0, 30), updatedAt: now() };
      contacts.set(id, updated);
      return copy(updated);
    },

    async bumpContactScore(workspaceId, instagramAccountId, igScopedUserId, delta) {
      const id = contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${igScopedUserId}`);
      if (!id) return -1;
      const current = contacts.get(id);
      if (!current) return -1;
      const score = Math.min(Math.max(current.score + delta, 0), 9999);
      const updated: AutomationContactRecord = { ...current, score, updatedAt: now() };
      contacts.set(id, updated);
      return score;
    },

    async getContactTimeline(workspaceId, contactId, limit): Promise<ContactTimelineEntry[]> {
      const contact = contacts.get(contactId);
      if (!contact || contact.workspaceId !== workspaceId) return [];
      const entries: ContactTimelineEntry[] = [];
      for (const participant of participants.values()) {
        if (
          participant.workspaceId !== workspaceId
          || participant.instagramAccountId !== contact.instagramAccountId
          || participant.igScopedUserId !== contact.igScopedUserId
        ) continue;
        entries.push({
          id: `participant:${participant.id}`,
          kind: "interaction",
          at: participant.createdAt,
          label: participant.state === "LINK_SENT" ? "Campaign delivery sent" : "Campaign interaction",
          detail: participant.matchedKeyword ? `keyword "${participant.matchedKeyword}"` : participant.state,
        });
      }
      for (const enrollment of enrollments.values()) {
        if (enrollment.workspaceId !== workspaceId || enrollment.contactId !== contact.id) continue;
        entries.push({
          id: `enrollment:${enrollment.id}`,
          kind: "sequence",
          at: enrollment.enrolledAt,
          label: "Sequence enrollment",
          detail: sequences.get(enrollment.sequenceId)?.name ?? enrollment.sequenceId,
        });
      }
      if (contact.email) {
        entries.push({ id: "milestone:email", kind: "email_captured", at: contact.emailCapturedAt ?? contact.updatedAt, label: "Email captured", detail: contact.email });
      }
      if (contact.suppressedAt) {
        entries.push({ id: "milestone:optout", kind: "opted_out", at: contact.suppressedAt, label: "Opted out" });
      }
      return entries.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
    },

    async updateContactProfile(workspaceId, contactId, patch, base) {
      const current = contacts.get(contactId);
      if (!current || current.workspaceId !== workspaceId || !baseStillHolds(current, patch, base)) return null;
      const updated: AutomationContactRecord = { ...applyContactPatch(current, patch), updatedAt: now() };
      contacts.set(contactId, updated);
      return copy(updated);
    },

    async countContactsByLeadStatus(workspaceId, search, filter) {
      const counts: Record<LeadStatus, number> = { NEW: 0, ENGAGED: 0, QUALIFIED: 0, CUSTOMER: 0 };
      for (const contact of contacts.values()) {
        if (contact.workspaceId !== workspaceId) continue;
        if (search && !contactMatchesSearch(contact, search)) continue;
        if (filter && !contactMatchesFilter(contact, filter)) continue;
        counts[contact.leadStatus] += 1;
      }
      return counts;
    },

    async listContactsByLeadStatus(workspaceId, options) {
      const after = options.after;
      const filtered = [...contacts.values()].filter((contact) => {
        if (contact.workspaceId !== workspaceId) return false;
        if (options.leadStatus && contact.leadStatus !== options.leadStatus) return false;
        if (options.search && !contactMatchesSearch(contact, options.search)) return false;
        if (options.filter && !contactMatchesFilter(contact, options.filter)) return false;
        if (after && !(contact.lastSeenAt < after.lastSeenAt
          || (contact.lastSeenAt === after.lastSeenAt && contact.id.localeCompare(after.id) > 0))) return false;
        return true;
      });
      const start = after ? 0 : options.offset ?? 0;
      return copy(
        filtered
          .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || a.id.localeCompare(b.id))
          .slice(start, start + options.limit),
      );
    },

    async listInboxContacts(workspaceId, query: InboxContactQuery) {
      const messageTypes = new Set(["message.received", "quick_reply.received", "postback.received", "story_mention.received"]);
      const rows: InboxContactRow[] = [...contacts.values()]
        .filter((contact) => contact.workspaceId === workspaceId)
        .map((record) => {
          const latest = [...webhookEvents.values()]
            .filter((event) => event.workspaceId === workspaceId
              && messageTypes.has(event.eventType)
              && event.payload.accountId === record.instagramAccountId
              && event.payload.recipientId === record.igScopedUserId)
            .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.id.localeCompare(a.id))[0];
          const latestInboundAt = latest?.receivedAt;
          const unread = Boolean(latestInboundAt && (!record.inboxLastReadAt || latestInboundAt > record.inboxLastReadAt));
          const text = typeof latest?.payload.text === "string" && latest.payload.text.trim()
            ? latest.payload.text.trim()
            : latest ? describeInboundWithoutText(latest.eventType, latest.payload.attachmentType) : "No messages yet";
          // Mirrors AutomationContact.lastOutboundAt / lastMessageDirection,
          // which Postgres keeps with triggers on WebhookEvent and on
          // OutboundDelivery reaching SENT (lead emails/webhooks excluded).
          const sentSince = [...outboundDeliveries.values()]
            .filter((delivery) => delivery.workspaceId === workspaceId
              && delivery.state === "SENT"
              && delivery.kind !== "LEAD_EMAIL"
              && delivery.kind !== "LEAD_WEBHOOK"
              && delivery.instagramAccountId === record.instagramAccountId
              && delivery.recipientId === record.igScopedUserId
              && (!latestInboundAt || (delivery.sentAt ?? delivery.updatedAt) >= latestInboundAt));
          const answered = latestInboundAt
            ? sentSince.some((delivery) => answersTheChat(delivery, automations.get(delivery.automationId ?? "")))
            : sentSince.length > 0;
          const lastMessageDirection = answered ? "OUTBOUND" as const : latestInboundAt ? "INBOUND" as const : undefined;
          return {
            record: copy(record),
            preview: text,
            ...(latestInboundAt ? { latestInboundAt } : {}),
            unread,
            ...(lastMessageDirection ? { lastMessageDirection } : {}),
          };
        });
      const search = inboxSearchTerms(query.query);
      const contains = (value: string, needle: string) => value.toLowerCase().includes(needle.toLowerCase());
      const filtered = rows.filter((row) => {
        const contact = row.record;
        if (query.contactId ? contact.id !== query.contactId : !row.latestInboundAt) return false;
        if (query.accountId && contact.instagramAccountId !== query.accountId) return false;
        if (query.status && contact.inboxStatus !== query.status) return false;
        if (query.unread !== undefined && row.unread !== query.unread) return false;
        if (query.assignment === "mine" && contact.assigneeUserId !== query.currentUserId) return false;
        if (query.assignment === "unassigned" && contact.assigneeUserId) return false;
        if (query.favorite !== undefined && contact.inboxFavorite !== query.favorite) return false;
        if (query.label && !contact.tags.includes(query.label.toLowerCase())) return false;
        if (query.reminder === "due" && (!contact.inboxReminderAt || contact.inboxReminderAt > query.now)) return false;
        if (query.reminder === "scheduled" && (!contact.inboxReminderAt || contact.inboxReminderAt <= query.now)) return false;
        return !search
          || contains(row.preview, search.text)
          || contains(contact.igScopedUserId, search.name)
          || contactMatchesSearch(contact, { text: search.name });
      });
      filtered.sort((left, right) => {
        if (query.sort === "unread" && left.unread !== right.unread) return left.unread ? -1 : 1;
        const leftAt = left.latestInboundAt ?? left.record.lastSeenAt;
        const rightAt = right.latestInboundAt ?? right.record.lastSeenAt;
        const timeOrder = leftAt.localeCompare(rightAt);
        if (timeOrder !== 0) return query.sort === "oldest" ? timeOrder : -timeOrder;
        return query.sort === "oldest"
          ? left.record.id.localeCompare(right.record.id)
          : right.record.id.localeCompare(left.record.id);
      });
      const cursor = query.cursor ? decodeInboxCursor(query.cursor, "contacts") : undefined;
      // Keyset on the cursor's own values, as prisma.ts does: the boundary row
      // may have been read (or may have left the filter) since the last page.
      const cursorUnread = cursor
        ? cursor.unread ?? rows.find((row) => row.record.id === cursor.id)?.unread ?? false
        : false;
      const after = cursor
        ? filtered.filter((row) => {
          const at = row.latestInboundAt ?? row.record.lastSeenAt;
          const idOrder = row.record.id.localeCompare(cursor.id);
          const chronological = query.sort === "oldest"
            ? at > cursor.at || (at === cursor.at && idOrder > 0)
            : at < cursor.at || (at === cursor.at && idOrder < 0);
          if (query.sort !== "unread") return chronological;
          return (!row.unread && cursorUnread) || (row.unread === cursorUnread && chronological);
        })
        : filtered;
      const page = after.slice(0, query.limit + 1);
      const hasMore = page.length > query.limit;
      const visible = page.slice(0, query.limit);
      const last = visible.at(-1);
      return {
        rows: copy(visible),
        ...(hasMore && last ? { nextCursor: encodeInboxCursor({
          kind: "contacts",
          at: last.latestInboundAt ?? last.record.lastSeenAt,
          id: last.record.id,
          ...(query.sort === "unread" ? { unread: last.unread } : {}),
        }) } : {}),
      };
    },

    async updateInboxState(workspaceId, contactId, patch) {
      const current = contacts.get(contactId);
      if (!current || current.workspaceId !== workspaceId) return null;
      const updated: AutomationContactRecord = { ...current, updatedAt: now() };
      if (patch.action === "mark_read") updated.inboxLastReadAt = patch.readAt;
      if (patch.action === "set_status") updated.inboxStatus = patch.status;
      if (patch.action === "set_favorite") updated.inboxFavorite = patch.favorite;
      if (patch.action === "set_reminder") updated.inboxReminderAt = patch.reminderAt ?? undefined;
      if (patch.action === "set_assignment") updated.assigneeUserId = patch.assigneeUserId ?? undefined;
      contacts.set(contactId, updated);
      return copy(updated);
    },

    async recordAssignmentNotice({ workspaceId, contactId, userId, byUserId, reason, atIso }) {
      assignmentNotices.set(`${contactId}:${userId}`, { workspaceId, contactId, userId, byUserId, reason, createdAt: atIso, seen: false });
    },

    async listAssignmentNotices(workspaceId, userId, limit) {
      return [...assignmentNotices.values()]
        .filter((notice) => notice.workspaceId === workspaceId && notice.userId === userId && !notice.seen
          && contacts.get(notice.contactId)?.assigneeUserId === userId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.contactId.localeCompare(b.contactId))
        .slice(0, limit)
        .map(({ contactId, byUserId, reason, createdAt }) => ({
          contactId, username: contacts.get(contactId)?.instagramUsername, byUserId, reason, createdAt,
        }));
    },

    async markAssignmentNoticeSeen(workspaceId, contactId, userId) {
      const notice = assignmentNotices.get(`${contactId}:${userId}`);
      if (notice?.workspaceId === workspaceId) notice.seen = true;
    },

    async countParticipantsByVariant(workspaceId, automationId, message) {
      // Shares the Prisma path's tally so the two implementations cannot drift:
      // this one already normalized before bucketing, which is why the suite
      // never caught the duplicate-"Variant A" bug in the SQL path.
      const mine = [...participants.values()].filter(
        (participant) => participant.workspaceId === workspaceId && participant.automationId === automationId
          && (message === "opening"
            ? participant.openingStatus === "SENT"
            : participant.finalDeliveryStatus === "SENT" && participant.deliveryVariantLabel !== undefined),
      );
      const counts = (matches: typeof mine) => matches.map((participant) => ({
        variantLabel: (message === "opening" ? participant.variantLabel : participant.deliveryVariantLabel) ?? null,
        count: 1,
      }));
      return tallyVariantPerformance({
        participants: counts(mine),
        delivered: counts(mine.filter((participant) => participant.finalDeliveryStatus === "SENT")),
        clicked: counts(mine.filter((participant) => participant.deliveryClickedAt)),
      });
    },

    async recordWebhookEvent(workspaceId, input) {
      const dedupeKey = `${workspaceId}:${input.providerEventId}`;
      if (webhookEvents.has(dedupeKey)) return;
      webhookEvents.set(dedupeKey, {
        id: createId("wevent"),
        workspaceId,
        providerEventId: input.providerEventId,
        eventType: input.eventType,
        receivedAt: input.receivedAt,
        payload: copy(input.payload),
      });
      // Mirrors the WebhookEvent_contact_username trigger.
      const { accountId, recipientId, senderUsername } = input.payload;
      if (typeof accountId === "string" && typeof recipientId === "string" && typeof senderUsername === "string" && senderUsername.trim()) {
        rememberContactUsernames(workspaceId, [{ instagramAccountId: accountId, igScopedUserId: recipientId, username: senderUsername.trim().replace(/^@+/, "") }]);
      }
    },

    async recordInboundEvent({ instagramAccountId, contact, ...event }) {
      const workspaceId = await this.findConversationWorkspace(instagramAccountId);
      if (!workspaceId) return null;
      await this.recordWebhookEvent(workspaceId, event);
      const touched = contact && await this.touchContact(workspaceId, instagramAccountId, contact.igScopedUserId, contact.seenAt);
      return {
        workspaceId,
        unsent: webhookEvents.get(`${workspaceId}:${event.providerEventId}`)?.payload.unsent === true,
        ...(touched ? { contact: touched } : {}),
      };
    },

    async findConversationWorkspace(instagramAccountId, evenSwitchedOff) {
      const account = [...connections.values()].find((candidate) => candidate.igUserId === instagramAccountId && candidate.status !== "DISCONNECTED");
      return account && (evenSwitchedOff || (workspaceLifecycle.get(account.workspaceId)?.status ?? "ACTIVE") === "ACTIVE") ? account.workspaceId : null;
    },

    async recordSentMessage({ providerMessageId, sentAt, ...delivery }) {
      const isNew = !outboundDeliveries.has(delivery.deliveryKey);
      const record = ensureDeliveryRecord(delivery);
      if (!isNew && record.state !== "UNKNOWN") return false;
      outboundDeliveries.set(record.deliveryKey, {
        ...record, state: "SENT", resultCode: "DELIVERED", lastError: undefined, providerMessageId, sentAt, updatedAt: now(),
        ...(isNew ? { createdAt: sentAt } : {}),
      });
      const contact = contacts.get(contactIdsBySender.get(`${delivery.workspaceId}:${delivery.instagramAccountId}:${delivery.recipientId}`) ?? "");
      if (delivery.kind === "MANUAL_INBOX" && contact && (!contact.inboxLastReadAt || contact.inboxLastReadAt < sentAt)) {
        contacts.set(contact.id, { ...contact, inboxLastReadAt: sentAt, updatedAt: now() });
      }
      return true;
    },

    async forgetMessage(message) {
      const payload = unsentPayload(message);
      if (message.byAccount) {
        for (const [key, delivery] of outboundDeliveries) {
          if (delivery.providerMessageId === message.messageId && delivery.instagramAccountId === message.accountId) {
            outboundDeliveries.set(key, { ...delivery, payload });
          }
        }
        return;
      }
      const workspaceId = [...connections.values()].find((candidate) => candidate.igUserId === message.accountId)?.workspaceId;
      if (!workspaceId) return;
      const stored = webhookEvents.get(`${workspaceId}:${message.messageId}`);
      if (stored) stored.payload = payload;
      else {
        // Taking back a message Linkar does not have is not writing: it stays before their last one.
        const { records: [last] } = await this.listInboundEventsForRecipient(workspaceId, message.accountId, message.personId, { limit: 1 });
        await this.recordWebhookEvent(workspaceId, {
          providerEventId: message.messageId, eventType: "message.received", payload,
          receivedAt: new Date(Math.min(message.timestamp, last ? Date.parse(last.receivedAt) - 1 : Infinity)).toISOString(),
        });
      }
    },

    async markWebhookEventProcessed(workspaceId, providerEventId, atIso) {
      const event = webhookEvents.get(`${workspaceId}:${providerEventId}`);
      if (event) event.processedAt = atIso;
    },

    async findWebhookEvent(workspaceId, providerEventId) {
      const event = webhookEvents.get(`${workspaceId}:${providerEventId}`);
      return event ? copy(event) : null;
    },

    async listRecentWebhookEvents(workspaceId, limit, eventType) {
      return [...webhookEvents.values()]
        .filter((event) => event.workspaceId === workspaceId && (!eventType || event.eventType === eventType))
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
        .slice(0, limit)
        .map(copy);
    },

    async listInboundEventsForRecipient(workspaceId, instagramAccountId, recipientId, options) {
      const messageTypes = new Set(["message.received", "quick_reply.received", "postback.received", "story_mention.received"]);
      const sorted = [...webhookEvents.values()]
        .filter((event) => event.workspaceId === workspaceId
          && messageTypes.has(event.eventType)
          && event.payload.accountId === instagramAccountId
          && event.payload.recipientId === recipientId)
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.id.localeCompare(a.id));
      const cursor = options.cursor ? decodeInboxCursor(options.cursor, "messages") : undefined;
      // Keyset, matching prisma.ts: the id tie-break applies only to a
      // `wevent_` cursor id (including the bare-prefix sentinel, which drops
      // every row at the boundary timestamp); `~` keeps them all.
      const after = cursor
        ? sorted.filter((event) => event.receivedAt < cursor.at || (event.receivedAt === cursor.at
          && (!cursor.id.startsWith("wevent_") || event.id.localeCompare(cursor.id) < 0)))
        : sorted;
      const page = after.slice(0, options.limit + 1);
      const hasMore = page.length > options.limit;
      const records = page.slice(0, options.limit);
      const last = records.at(-1);
      return { records: records.map(copy), ...(hasMore && last ? { nextCursor: encodeInboxCursor({ kind: "messages", at: last.receivedAt, id: last.id }) } : {}) };
    },

    async listWebhookEventsPage(workspaceId, options) {
      const sorted = [...webhookEvents.values()]
        .filter((event) => event.workspaceId === workspaceId && (!options.eventType || event.eventType === options.eventType))
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.id.localeCompare(a.id));
      const cursor = options.cursor ? decodeInboxCursor(options.cursor, "activity") : undefined;
      const start = cursor ? sorted.findIndex((event) => event.id === cursor.id) + 1 : 0;
      const page = sorted.slice(Math.max(0, start), Math.max(0, start) + options.limit + 1);
      const hasMore = page.length > options.limit;
      const records = page.slice(0, options.limit);
      const last = records.at(-1);
      return { records: records.map(copy), ...(hasMore && last ? { nextCursor: encodeInboxCursor({ kind: "activity", at: last.receivedAt, id: last.id }) } : {}) };
    },

    async reconcileContactLastInbound() {
      // The memory inbox derives each contact's latest message on read.
      return 0;
    },

    async deleteOldWebhookEvents(before) {
      const beforeMs = Date.parse(before);
      let count = 0;
      for (const [key, event] of webhookEvents.entries()) {
        if (Date.parse(event.receivedAt) >= beforeMs) continue;
        webhookEvents.delete(key);
        count += 1;
      }
      return count;
    },

    async recordHelpSearch(workspaceId, input) {
      const id = createId("help_search");
      const record: HelpSearchRecord = {
        id,
        workspaceId,
        query: normalizeHelpQuery(input.query),
        resultCount: Math.max(0, Math.trunc(input.resultCount)),
        createdAt: input.createdAt,
      };
      helpSearches.set(id, record);
      return copy(record);
    },

    async listHelpSearches(workspaceId, limit) {
      return [...helpSearches.values()]
        .filter((record) => record.workspaceId === workspaceId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(copy);
    },

    async recordHelpFeedback(workspaceId, input) {
      const id = createId("help_feedback");
      const record: HelpFeedbackRecord = {
        id,
        workspaceId,
        articleKey: input.articleKey.trim().slice(0, 160),
        helpful: input.helpful,
        createdAt: input.createdAt,
      };
      helpFeedback.set(id, record);
      return copy(record);
    },

    async listHelpFeedback(workspaceId, limit) {
      return [...helpFeedback.values()]
        .filter((record) => record.workspaceId === workspaceId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(copy);
    },

    async deleteContactsByWorkspaceIds(workspaceIds) {
      const workspaceIdSet = new Set(workspaceIds);
      let count = 0;
      for (const [id, contact] of contacts.entries()) {
        if (!workspaceIdSet.has(contact.workspaceId)) continue;
        contacts.delete(id);
        contactIdsBySender.delete(`${contact.workspaceId}:${contact.instagramAccountId}:${contact.igScopedUserId}`);
        count += 1;
      }
      return count;
    },

    async deleteAutomation(workspaceId, id) {
      const current = automations.get(id);
      if (!current || current.workspaceId !== workspaceId) return false;
      await this.snapshotAutomation(workspaceId, id, "deleted");
      automations.delete(id);
      // Mirror the Prisma cascade so both repositories expose identical semantics.
      for (const [participantId, participant] of [...participants.entries()]) {
        if (participant.automationId !== id) continue;
        participants.delete(participantId);
        participantIdsBySource.delete(`${participant.workspaceId}:${participant.instagramAccountId}:${participant.sourceCommentId}`);
      }
      for (const [executionId, execution] of [...executions.entries()]) {
        if (execution.automationId === id) executions.delete(executionId);
      }
      // As in Postgres (no foreign key to the automation): saved versions stay.
      // Contacts' older answers and the links in delivered messages need them.
      return true;
    },

    async snapshotAutomation(workspaceId, id, snapshotBy) {
      const current = automations.get(id);
      if (!current || current.workspaceId !== workspaceId) return null;
      const existing = automationVersions.get(id) ?? [];
      const nextNumber = existing.length === 0 ? 1 : Math.max(...existing.map((snapshot) => snapshot.version)) + 1;
      const record: AutomationVersionRecord = {
        id: createId("autover"),
        automationId: id,
        workspaceId,
        version: nextNumber,
        name: current.name,
        definition: copy(current.definition),
        // Capture activation-time state so a restore is exact.
        status: current.status,
        priority: current.priority,
        provider: current.provider,
        ...(current.activatedAt ? { activatedAt: current.activatedAt } : {}),
        ...(current.boundMediaId ? { boundMediaId: current.boundMediaId } : {}),
        ...(current.instagramAccountId ? { instagramAccountId: current.instagramAccountId } : {}),
        ...(current.facebookPageId ? { facebookPageId: current.facebookPageId } : {}),
        ...(snapshotBy ? { snapshotBy } : {}),
        snapshotAt: now(),
      };
      automationVersions.set(id, [...existing, record]);
      return copy(record);
    },

    async listAutomationVersions(workspaceId, automationId, limit, beforeVersion = Infinity) {
      const records = automationVersions.get(automationId) ?? [];
      return copy(
        records
          .filter((record) => record.workspaceId === workspaceId && record.version < beforeVersion)
          .sort((a, b) => b.version - a.version)
          .slice(0, limit),
      );
    },

    async getAutomationVersion(workspaceId, automationId, versionId) {
      const records = automationVersions.get(automationId) ?? [];
      const record = records.find((candidate) => candidate.id === versionId && candidate.workspaceId === workspaceId);
      return record ? copy(record) : null;
    },

    async restoreAutomationVersion(workspaceId, automationId, versionId, restoredBy, options) {
      const current = automations.get(automationId);
      if (!current || current.workspaceId !== workspaceId) return null;
      const records = automationVersions.get(automationId) ?? [];
      const target = records.find((record) => record.id === versionId && record.workspaceId === workspaceId);
      if (!target) return null;
      if (options?.activeLimit !== undefined) assertMayRun(workspaceId, current, target, options.activeLimit);
      // Capture the pre-restore state so it stays in the history forever.
      await this.snapshotAutomation(workspaceId, automationId, restoredBy ?? "restore");
      // Restore the full state, not just name + definition. Without
      // status/activatedAt/boundMediaId the restored automation would
      // behave like a freshly-edited DRAFT and silently miss its
      // next-media binding (the publishedAt > activatedAt resolver would
      // pass against an old activatedAt or a missing boundMediaId).
      const restored: AutomationRecord = {
        ...current,
        name: target.name,
        definition: copy(target.definition),
        status: target.status,
        // Why it is paused belongs to now, not to the version that comes back.
        ...(target.status === "PAUSED"
          ? { pausedAt: current.status === "PAUSED" ? current.pausedAt : now(), pausedReason: current.status === "PAUSED" ? current.pausedReason : "customer" as const }
          : { pausedAt: undefined, pausedReason: undefined }),
        priority: target.priority,
        activatedAt: target.activatedAt,
        boundMediaId: target.boundMediaId,
        instagramAccountId: target.instagramAccountId,
        facebookPageId: target.facebookPageId,
        provider: resolveSnapshotProvider(target, current.provider),
        version: current.version + 1,
        updatedAt: now(),
      };
      automations.set(automationId, restored);
      return copy(restored);
    },

    async createSequence(workspaceId, input, options) {
      if (typeof options?.limit === "number") assertRoom("sequences", countIn(sequences, workspaceId), options.limit);
      const timestamp = now();
      const record: AutomationSequenceRecord = {
        id: createId("sequence"),
        workspaceId,
        name: input.name.trim(),
        status: input.status,
        steps: copy(input.steps),
        ...(input.sourceAutomationId ? { sourceAutomationId: input.sourceAutomationId } : {}),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      sequences.set(record.id, record);
      return copy(record);
    },

    async getSequence(workspaceId, id) {
      const record = sequences.get(id);
      return record?.workspaceId === workspaceId ? copy(record) : null;
    },

    async updateSequence(workspaceId, id, patch, options) {
      const current = sequences.get(id);
      if (!current || current.workspaceId !== workspaceId) return null;
      if (typeof options?.activeLimit === "number" && patch.status === "ACTIVE" && current.status !== "ACTIVE") {
        assertRoom("sequences", [...sequences.values()].filter((row) => row.workspaceId === workspaceId && row.status === "ACTIVE").length, options.activeLimit);
      }
      // Saving a paused one again says nothing new about why it is paused.
      const pause = patch.status === current.status ? {} : pauseColumnsFor(patch.status, undefined, new Date());
      const updated: AutomationSequenceRecord = {
        ...current,
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(patch.status !== undefined ? { status: patch.status satisfies SequenceStatus } : {}),
        ...("pausedAt" in pause ? { pausedAt: pause.pausedAt?.toISOString(), pausedReason: pause.pausedReason ?? undefined } : {}),
        ...(patch.steps !== undefined ? { steps: copy(patch.steps) } : {}),
        updatedAt: now(),
      };
      if (patch.sourceAutomationId === null) delete updated.sourceAutomationId;
      else if (patch.sourceAutomationId !== undefined) updated.sourceAutomationId = patch.sourceAutomationId;
      sequences.set(id, updated);
      return copy(updated);
    },

    async deleteSequence(workspaceId, id) {
      const record = sequences.get(id);
      if (!record || record.workspaceId !== workspaceId) return false;
      sequences.delete(id);
      for (const [enrollmentId, enrollment] of [...enrollments.entries()]) {
        if (enrollment.sequenceId === id) {
          enrollments.delete(enrollmentId);
          enrollmentIdsByPair.delete(`${enrollment.sequenceId}:${enrollment.contactId}`);
        }
      }
      return true;
    },

    async listSequences(workspaceId) {
      return copy(
        [...sequences.values()]
          .filter((sequence) => sequence.workspaceId === workspaceId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)),
      );
    },

    async listActiveSequencesForSource(workspaceId, sourceAutomationId) {
      return [...sequences.values()].filter(
        (sequence) =>
          sequence.workspaceId === workspaceId
          && sequence.status === "ACTIVE"
          && sequence.sourceAutomationId === sourceAutomationId
          && sequence.steps.length > 0,
      );
    },

    async countEnrollmentsBySequence(workspaceId): Promise<SequenceEnrollmentCount[]> {
      const counts = new Map<string, SequenceEnrollmentCount>();
      for (const { workspaceId: owner, sequenceId, state } of enrollments.values()) {
        if (owner !== workspaceId) continue;
        const entry = counts.get(sequenceId) ?? { sequenceId, count: 0, finished: 0, stopped: 0 };
        if (state === "CANCELLED") entry.stopped += 1;
        else entry.count += 1;
        if (state === "COMPLETED") entry.finished += 1;
        counts.set(sequenceId, entry);
      }
      return [...counts.values()];
    },

    async enrollContactInSequence(workspaceId, sequenceId, contactId, firstDelayHours, nowIso, options) {
      const sequence = sequences.get(sequenceId);
      const contact = contacts.get(contactId);
      if (sequence?.workspaceId !== workspaceId || contact?.workspaceId !== workspaceId) return { created: false };
      const pairKey = `${sequenceId}:${contactId}`;
      const existingId = enrollmentIdsByPair.get(pairKey);
      if (existingId ? enrollments.get(existingId)?.state !== "CANCELLED" : options?.onlyAgain) return { created: false };
      if (existingId) enrollments.delete(existingId);
      const nextSendAtMs = Date.parse(nowIso) + firstDelayHours * 3_600_000;
      const record: SequenceEnrollmentRecord = {
        id: createId("enrollment"),
        workspaceId,
        sequenceId,
        contactId,
        currentStepIndex: 0,
        nextSendAt: new Date(nextSendAtMs).toISOString(),
        state: "ACTIVE",
        enrolledAt: nowIso,
        updatedAt: nowIso,
      };
      enrollments.set(record.id, record);
      enrollmentIdsByPair.set(pairKey, record.id);
      return { created: true };
    },

    async listDueSequenceSends(nowIso, limit): Promise<DueSequenceSend[]> {
      // Mirrors Prisma: filter (including the workspace lifecycle), order by
      // nextSendAt, and only then take the batch.
      const nowMs = Date.parse(nowIso);
      const due: DueSequenceSend[] = [];
      for (const enrollment of enrollments.values()) {
        if (enrollment.state !== "ACTIVE") continue;
        if ((workspaceLifecycle.get(enrollment.workspaceId)?.status ?? "ACTIVE") !== "ACTIVE") continue;
        const nextMs = enrollment.nextSendAt ? Date.parse(enrollment.nextSendAt) : Number.NaN;
        if (!Number.isFinite(nextMs) || nextMs > nowMs) continue;
        const sequence = sequences.get(enrollment.sequenceId);
        if (!sequence || sequence.status !== "ACTIVE") continue;
        const contact = contacts.get(enrollment.contactId);
        if (!contact || contact.suppressedAt) continue;
        due.push({ enrollment: copy(enrollment), sequence: copy(sequence), contact: copy(contact) });
      }
      return due
        .sort((a, b) => (a.enrollment.nextSendAt ?? "").localeCompare(b.enrollment.nextSendAt ?? ""))
        .slice(0, limit);
    },

    async advanceSequenceEnrollment(id, nextIndex, nextSendAtIso, expectedStepIndex) {
      const enrollment = enrollments.get(id);
      if (!enrollment || enrollment.state !== "ACTIVE") return false;
      if (expectedStepIndex !== undefined && enrollment.currentStepIndex !== expectedStepIndex) return false;
      const completed = nextSendAtIso === null;
      enrollments.set(id, {
        ...enrollment,
        currentStepIndex: nextIndex,
        nextSendAt: nextSendAtIso ?? undefined,
        state: (completed ? "COMPLETED" : "ACTIVE") satisfies EnrollmentState,
        updatedAt: now(),
      });
      return true;
    },

    async cancelSequenceEnrollment(id) {
      const enrollment = enrollments.get(id);
      if (!enrollment || enrollment.state !== "ACTIVE") return false;
      enrollments.set(id, { ...enrollment, state: "CANCELLED", updatedAt: now() });
      return true;
    },

    async cancelEnrollmentsForContact(contactId) {
      let count = 0;
      for (const [id, enrollment] of enrollments.entries()) {
        if (enrollment.contactId !== contactId || enrollment.state !== "ACTIVE") continue;
        enrollments.set(id, { ...enrollment, state: "CANCELLED", updatedAt: now() });
        count += 1;
      }
      return count;
    },

    async createBroadcast(workspaceId, input) {
      if (input.id && broadcasts.has(input.id)) throw uniqueViolation("Broadcast", "id");
      const timestamp = now();
      const record: BroadcastRecord = {
        id: input.id ?? createId("broadcast"),
        workspaceId,
        name: input.name.trim(),
        text: input.text,
        segment: input.segment satisfies BroadcastSegment,
        status: input.status ?? (input.total > 0 ? "RUNNING" : "COMPLETED"),
        total: input.total,
        sent: 0,
        failed: 0,
        skipped: 0,
        createdAt: timestamp,
        ...(input.total > 0 || input.status === "PENDING" ? {} : { completedAt: timestamp }),
        ...(input.startsAt ? { startsAt: input.startsAt } : {}),
        ...(input.countsTowardMonth === false ? { usageReleasedAt: timestamp } : {}),
      };
      broadcasts.set(record.id, record);
      return copy(record);
    },

    ...createMemoryBroadcastStartStore({
      broadcasts,
      outboundDeliveries,
      monthlyUsage: broadcastMonthlyUsage,
      isActive: (workspaceId) => (workspaceLifecycle.get(workspaceId)?.status ?? "ACTIVE") === "ACTIVE",
      ensureDelivery: ensureDeliveryRecord,
    }),
    ...createMemoryReplyExportStore({
      comments: campaignParticipants,
      replies: sentReplies,
      participants,
      usernameOf: (workspaceId, instagramAccountId, personId) =>
        contacts.get(contactIdsBySender.get(`${workspaceId}:${instagramAccountId}:${personId}`) ?? "")?.instagramUsername,
    }),

    async getBroadcast(workspaceId, id) {
      const record = broadcasts.get(id);
      return record?.workspaceId === workspaceId ? copy(record) : null;
    },

    async listBroadcasts(workspaceId, limit) {
      return copy(
        [...broadcasts.values()]
          .filter((broadcast) => broadcast.workspaceId === workspaceId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
          .slice(0, limit),
      );
    },

    async incrementBroadcastCounters(id, delta) {
      const broadcast = broadcasts.get(id);
      if (!broadcast) return;
      broadcasts.set(id, {
        ...broadcast,
        sent: broadcast.sent + (delta.sent ?? 0),
        failed: broadcast.failed + (delta.failed ?? 0),
        skipped: broadcast.skipped + (delta.skipped ?? 0),
      });
    },

    async finalizeBroadcastIfDone(workspaceId, id) {
      const broadcast = broadcasts.get(id);
      if (!broadcast || broadcast.workspaceId !== workspaceId) return;
      if (broadcast.status !== "RUNNING") return;
      if (broadcast.sent + broadcast.failed + broadcast.skipped < broadcast.total) return;
      broadcasts.set(id, { ...broadcast, status: "COMPLETED", completedAt: now() });
    },

    async reconcileBroadcastCounters(workspaceId, broadcastId) {
      const rows = [...outboundDeliveries.values()].filter((delivery) =>
        delivery.workspaceId === workspaceId && delivery.broadcastId === broadcastId);
      const counters = { total: rows.length, sent: 0, failed: 0, skipped: 0, pending: 0 };
      for (const delivery of rows) {
        if (delivery.state === "SENT" || delivery.resultCode === "DELIVERED") {
          counters.sent += 1;
        } else if (delivery.state === "CANCELLED" || delivery.resultCode === "SUPPRESSED" || delivery.resultCode === "WINDOW_CLOSED") {
          counters.skipped += 1;
        } else if (delivery.state === "FAILED" || delivery.state === "UNKNOWN") {
          counters.failed += 1;
        } else {
          counters.pending += 1;
        }
      }
      const broadcast = broadcasts.get(broadcastId);
      // A broadcast that has not started has no deliveries yet; counting
      // them would mark it finished.
      if (broadcast?.workspaceId === workspaceId && !(broadcast.status === "PENDING" && broadcast.startsAt)) {
        const completed = counters.pending === 0;
        broadcasts.set(broadcastId, {
          ...broadcast,
          total: counters.total,
          sent: counters.sent,
          failed: counters.failed,
          skipped: counters.skipped,
          status: broadcast.status === "CANCELLED" ? "CANCELLED" : completed ? "COMPLETED" : "RUNNING",
          completedAt: broadcast.status === "CANCELLED" ? broadcast.completedAt : completed ? (broadcast.completedAt ?? now()) : undefined,
        });
      }
      return counters;
    },

    async getMessagingWindow(workspaceId) {
      return copy(messagingWindows.get(workspaceId) ?? null);
    },

    async setMessagingWindow(workspaceId, window, timezone) {
      if (window) messagingWindows.set(workspaceId, copy(window));
      else messagingWindows.delete(workspaceId);
      const zone = window?.timezone ?? timezone;
      if (zone) timeZones.set(workspaceId, zone);
    },

    async getSavedTimeZone(workspaceId) {
      return timeZones.get(workspaceId) ?? null;
    },

    async getWorkspaceOnboarding(workspaceId) {
      return copy(workspaceOnboarding.get(workspaceId) ?? null);
    },

    async saveWorkspaceOnboarding(workspaceId, patch: WorkspaceOnboardingPatch) {
      return applyWorkspaceOnboarding(workspaceId, patch);
    },

    async updateWorkspaceOnboarding(workspaceId, change) {
      // Nothing is awaited between the read and the write, so two calls can
      // never interleave here (the Prisma version holds a row lock instead).
      const current = workspaceOnboarding.get(workspaceId);
      return applyWorkspaceOnboarding(workspaceId, change(current ? copy(current) : null));
    },

    async getMemberOnboarding(workspaceId, email) {
      return copy(memberOnboarding.get(`${workspaceId}:${email.toLowerCase()}`) ?? null);
    },

    async saveMemberOnboarding(workspaceId, email, patch: MemberOnboardingPatch) {
      const normalizedEmail = email.toLowerCase();
      const key = `${workspaceId}:${normalizedEmail}`;
      const stamp = new Date().toISOString();
      const current: MemberOnboardingRecord = memberOnboarding.get(key) ?? {
        workspaceId,
        email: normalizedEmail,
        step: 1,
        existingMember: false,
        createdAt: stamp,
        updatedAt: stamp,
      };
      const next: MemberOnboardingRecord = {
        ...current,
        ...(patch.step !== undefined ? { step: patch.step } : {}),
        updatedAt: stamp,
      };
      for (const field of ["displayName", "focus", "completedAt", "skippedAt"] as const) {
        const value = patch[field];
        if (value === null) delete next[field];
        else if (value !== undefined) next[field] = value;
      }
      memberOnboarding.set(key, next);
      return copy(next);
    },

    async listBroadcastRecipients(workspaceId, segment, limit) {
      const now = new Date();
      const cutoff = broadcastSegmentCutoff(segment, now);
      const windowStart = new Date(now.getTime() - MESSAGING_WINDOW_MS).toISOString();
      // Mirrors AutomationContact.lastInboundAt, which Postgres maintains
      // from inbound message webhook events.
      const messageTypes = new Set(["message.received", "quick_reply.received", "postback.received", "story_mention.received"]);
      const lastInboundAt = (contact: AutomationContactRecord) => [...webhookEvents.values()]
        .filter((event) => event.workspaceId === workspaceId
          && messageTypes.has(event.eventType)
          && event.payload.accountId === contact.instagramAccountId
          && event.payload.recipientId === contact.igScopedUserId)
        .reduce<string | undefined>((latest, event) => (!latest || event.receivedAt > latest ? event.receivedAt : latest), undefined);
      const eligible = [...contacts.values()]
        .filter((contact) => {
          if (contact.workspaceId !== workspaceId || contact.suppressedAt) return false;
          if (contact.automationsPausedUntil && contact.automationsPausedUntil > now.toISOString()) return false;
          if ([...participants.values()].some((participant) => participant.pausedAt
            && participant.workspaceId === workspaceId
            && participant.instagramAccountId === contact.instagramAccountId
            && participant.igScopedUserId === contact.igScopedUserId)) return false;
          if (![...connections.values()].some((account) => account.status === "CONNECTED" && !account.planLimitedAt
            && account.workspaceId === workspaceId
            && account.igUserId === contact.instagramAccountId)) return false;
          if (cutoff && contact.lastSeenAt >= cutoff.toISOString()) return false;
          if (segment === "captured_email" && !(CAPTURED_STATES.includes(contact.state) && contact.email)) return false;
          return true;
        })
        .map((contact) => ({ contact, lastInboundAt: lastInboundAt(contact) }))
        .filter((row): row is { contact: AutomationContactRecord; lastInboundAt: string } =>
          Boolean(row.lastInboundAt && row.lastInboundAt >= windowStart))
        .sort((a, b) => b.lastInboundAt.localeCompare(a.lastInboundAt) || a.contact.id.localeCompare(b.contact.id));
      return {
        recipients: eligible.slice(0, limit).reverse().map(({ contact, lastInboundAt: at }) => ({
          igScopedUserId: contact.igScopedUserId,
          instagramAccountId: contact.instagramAccountId,
          lastInboundAt: at,
        })),
        totalEligible: eligible.length,
      };
    },

    async cancelBroadcast(workspaceId, id, closedReason) {
      const broadcast = broadcasts.get(id);
      if (!broadcast || broadcast.workspaceId !== workspaceId) return { status: "not_found" as const };
      if (broadcast.status !== "PENDING" && broadcast.status !== "RUNNING") {
        return { status: "not_cancellable" as const, broadcast: copy(broadcast) };
      }
      const timestamp = now();
      const cancelled: BroadcastRecord = { ...broadcast, status: "CANCELLED", cancelledAt: timestamp, completedAt: timestamp, ...(closedReason ? { closedReason } : {}) };
      broadcasts.set(id, cancelled);
      for (const [key, delivery] of outboundDeliveries) {
        if (delivery.workspaceId !== workspaceId || delivery.broadcastId !== id) continue;
        if (delivery.state === "PENDING" || (delivery.state === "FAILED" && delivery.retryable)) {
          outboundDeliveries.set(key, { ...delivery, state: "CANCELLED", retryable: false, updatedAt: timestamp });
        }
      }
      return { status: "cancelled" as const, broadcast: copy(cancelled) };
    },

    async reserveMonthlyBroadcast(workspaceId, periodStart, limit) {
      const key = `${workspaceId}:${periodStart}`;
      const used = broadcastMonthlyUsage.get(key) ?? 0;
      if (limit !== null && used >= limit) return { reserved: false, used };
      broadcastMonthlyUsage.set(key, used + 1);
      return { reserved: true, used: used + 1 };
    },

    async releaseMonthlyBroadcast(workspaceId, periodStart) {
      const key = `${workspaceId}:${periodStart}`;
      const used = broadcastMonthlyUsage.get(key) ?? 0;
      if (used > 0) broadcastMonthlyUsage.set(key, used - 1);
    },

    async getWorkspaceUsage(workspaceId, periodStart) {
      const key = `${workspaceId}:${periodStart}`;
      return {
        deliveriesReserved: outboundMonthlyUsage.get(key) ?? 0,
        broadcastsCreated: broadcastMonthlyUsage.get(key) ?? 0,
      };
    },

    async createTrackedLink(workspaceId, input) {
      // Slugs are globally unique, mirroring the TrackedLink_slug_key index.
      const slugKey = input.slug;
      const taken = trackedLinks.get(trackedLinkSlugs.get(slugKey) ?? "");
      // As in Postgres: a name this workspace deleted earlier is taken up again.
      const reused = taken?.workspaceId === workspaceId && taken.deletedAt && taken.deletedAt === taken.disabledAt ? taken : undefined;
      if (taken && !reused) {
        throw new Error(`Slug "${input.slug}" is already used`);
      }
      const timestamp = now();
      const record: TrackedLinkRecord = {
        id: reused?.id ?? input.id ?? createId("tlink"),
        workspaceId,
        slug: input.slug,
        destination: input.destination,
        createdAt: timestamp,
        updatedAt: timestamp,
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        ...(input.utmSource ? { utmSource: input.utmSource } : {}),
        ...(input.utmMedium ? { utmMedium: input.utmMedium } : {}),
        ...(input.utmCampaign ? { utmCampaign: input.utmCampaign } : {}),
        ...(input.utmTerm ? { utmTerm: input.utmTerm } : {}),
        ...(input.utmContent ? { utmContent: input.utmContent } : {}),
        ...(input.conversionUrl ? { conversionUrl: input.conversionUrl } : {}),
        ...(input.notes ? { notes: input.notes } : {}),
        ...(input.createdByUserId ? { createdByUserId: input.createdByUserId } : {}),
        ...(input.disabledAt ? { disabledAt: input.disabledAt } : {}),
      };
      trackedLinks.set(record.id, record);
      trackedLinkSlugs.set(slugKey, record.id);
      return copy(record);
    },

    async getTrackedLinkBySlug(workspaceId, slug) {
      const id = trackedLinkSlugs.get(slug);
      if (!id) return null;
      const record = trackedLinks.get(id);
      return record && record.workspaceId === workspaceId ? copy(record) : null;
    },

    async getTrackedLinkBySlugPublic(slug) {
      const id = trackedLinkSlugs.get(slug);
      const record = id ? trackedLinks.get(id) : undefined;
      if (!record || record.disabledAt) return null;
      if ((workspaceLifecycle.get(record.workspaceId)?.status ?? "ACTIVE") !== "ACTIVE") return null;
      return copy(record);
    },

    async listTrackedLinks(workspaceId, limit, options = {}) {
      const offset = options.offset ?? 0;
      return copy(
        [...trackedLinks.values()]
          .filter((record) => record.workspaceId === workspaceId && Boolean(record.deletedAt) === Boolean(options.deleted))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
          .slice(offset, offset + limit),
      );
    },

    async countTrackedLinks(workspaceId) {
      const own = [...trackedLinks.values()].filter((record) => record.workspaceId === workspaceId);
      const deleted = own.filter((record) => record.deletedAt).length;
      return { inUse: own.length - deleted, deleted };
    },

    async countTrackedLinkClicks(workspaceId, linkIds) {
      return Object.fromEntries(linkIds.map((id) => [id, (trackedLinkClicks.get(id) ?? []).filter((click) => click.workspaceId === workspaceId).length]));
    },

    async deleteTrackedLink(workspaceId, id) {
      const record = trackedLinks.get(id);
      if (!record || record.workspaceId !== workspaceId || record.deletedAt) return false;
      const timestamp = now();
      trackedLinks.set(id, { ...record, deletedAt: timestamp, disabledAt: record.disabledAt ?? timestamp, updatedAt: timestamp });
      return true;
    },

    async recordTrackedLinkClick(linkId, input) {
      const timestamp = now();
      const click: TrackedLinkClickRecord = {
        id: createId("tlink_click"),
        linkId,
        workspaceId: input.workspaceId,
        ipHash: input.ipHash,
        ...(input.userAgent ? { userAgent: input.userAgent } : {}),
        ...(input.country ? { country: input.country } : {}),
        clickedAt: timestamp,
      };
      const list = trackedLinkClicks.get(linkId) ?? [];
      list.push(click);
      trackedLinkClicks.set(linkId, list);
      return copy(click);
    },

    async getTrackedLinkStats(workspaceId, id) {
      const record = trackedLinks.get(id);
      if (!record || record.workspaceId !== workspaceId) return null;
      const clicks = trackedLinkClicks.get(id) ?? [];
      const totalClicks = clicks.length;
      const uniqueIps = new Set(clicks.map((click) => click.ipHash));
      const uniqueClicks = uniqueIps.size;
      const lastClickedAt = clicks.length === 0 ? undefined : clicks.map((click) => click.clickedAt).sort().reverse()[0];
      const countryCounts = new Map<string, number>();
      for (const click of clicks) {
        if (!click.country) continue;
        countryCounts.set(click.country, (countryCounts.get(click.country) ?? 0) + 1);
      }
      const topCountries = [...countryCounts.entries()]
        .map(([country, count]) => ({ country, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 5);
      const stats: TrackedLinkStats = {
        link: copy(record),
        totalClicks,
        uniqueClicks,
        ...(lastClickedAt ? { lastClickedAt } : {}),
        topCountries,
      };
      return stats;
    },
  };
}
