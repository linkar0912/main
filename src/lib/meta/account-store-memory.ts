import { randomUUID } from "node:crypto";
import type {
  AutomationContactRecord,
  AutomationParticipantRecord,
  AutomationProvider,
  AutomationRecord,
  AutomationSequenceRecord,
  AutomationVersionRecord,
  BroadcastRecord,
  DataDeletionRequestRecord,
  ExecutionRecord,
  FacebookPageConnectionRecord,
  InstagramConnectionRecord,
  MessagingOptOutRecord,
  OutboundDeliveryRecord,
  SequenceEnrollmentRecord,
  WebhookEventRecord,
} from "../repository";
import type { MetaAccountStore } from "./account-store";
import type { MetaChannel } from "./channel-link";

type Stores = {
  automations: Map<string, AutomationRecord>;
  automationVersions: Map<string, AutomationVersionRecord[]>;
  connections: Map<string, InstagramConnectionRecord>;
  facebookPages: Map<string, FacebookPageConnectionRecord>;
  executions: Map<string, ExecutionRecord>;
  outboundDeliveries: Map<string, OutboundDeliveryRecord>;
  outboundUsageReservations: Map<string, string>;
  participants: Map<string, AutomationParticipantRecord>;
  participantIdsBySource: Map<string, string>;
  contacts: Map<string, AutomationContactRecord>;
  contactIdsBySender: Map<string, string>;
  messagingOptOuts: Map<string, MessagingOptOutRecord>;
  sequences: Map<string, AutomationSequenceRecord>;
  enrollments: Map<string, SequenceEnrollmentRecord>;
  enrollmentIdsByPair: Map<string, string>;
  broadcasts: Map<string, BroadcastRecord>;
  webhookEvents: Map<string, WebhookEventRecord & { workspaceId: string }>;
};

/** In-memory mirror of createMetaAccountStore, channel-link.ts and account-data.ts. */
export function createMemoryMetaAccountStore(stores: Stores): MetaAccountStore {
  const {
    automations, automationVersions, connections, facebookPages, executions, outboundDeliveries,
    outboundUsageReservations, participants, participantIdsBySource, contacts, contactIdsBySender,
    messagingOptOuts, sequences, enrollments, enrollmentIdsByPair, broadcasts, webhookEvents,
  } = stores;
  const remembered = new Map<string, MetaChannel>();
  const deletionRequests = new Map<string, DataDeletionRequestRecord>();
  const now = () => new Date().toISOString();

  function removeWhere<T>(map: Map<string, T>, matches: (value: T, key: string) => boolean): T[] {
    const removed: T[] = [];
    for (const [key, value] of [...map.entries()]) {
      if (!matches(value, key)) continue;
      map.delete(key);
      removed.push(value);
    }
    return removed;
  }

  function remember(channel: MetaChannel): void {
    const key = `${channel.workspaceId}:${channel.provider}:${channel.accountId}`;
    remembered.set(key, { ...channel, metaUserId: channel.metaUserId ?? remembered.get(key)?.metaUserId });
  }

  function isPinnedTo(automation: AutomationRecord, channel: Omit<MetaChannel, "metaUserId">): boolean {
    return automation.workspaceId === channel.workspaceId
      && automation.provider === channel.provider
      && (channel.provider === "FACEBOOK" ? automation.facebookPageId : automation.instagramAccountId) === channel.accountId;
  }

  function disconnect(channel: MetaChannel): void {
    remember(channel);
    if (channel.provider === "INSTAGRAM") {
      for (const [id, participant] of participants) {
        if (
          participant.workspaceId !== channel.workspaceId
          || participant.instagramAccountId !== channel.accountId
          || ["LINK_SENT", "EXPIRED", "FAILED"].includes(participant.state)
        ) continue;
        participants.set(id, { ...participant, state: "EXPIRED", finalDeliveryError: "Instagram account disconnected", updatedAt: now() });
      }
    }
    for (const [id, automation] of automations) {
      if (!isPinnedTo(automation, channel) || automation.status !== "ACTIVE") continue;
      automations.set(id, {
        ...automation, status: "PAUSED", pausedAt: now(), pausedReason: "channel_disconnected", version: automation.version + 1, updatedAt: now(),
      });
    }
  }

  function disconnectInstagram(matches: (connection: InstagramConnectionRecord) => boolean): number {
    const removed = removeWhere(connections, matches);
    for (const connection of removed) {
      disconnect({ workspaceId: connection.workspaceId, provider: "INSTAGRAM", accountId: connection.igUserId, metaUserId: connection.appScopedUserId });
    }
    return removed.length;
  }

  function disconnectFacebook(matches: (page: FacebookPageConnectionRecord) => boolean): number {
    const removed = removeWhere(facebookPages, matches);
    for (const page of removed) {
      disconnect({ workspaceId: page.workspaceId, provider: "FACEBOOK", accountId: page.pageId, metaUserId: page.facebookUserId });
    }
    return removed.length;
  }

  function workspacesOfInstagramAccount(igUserId: string): string[] {
    return [...new Set([
      ...[...connections.values()].filter((row) => row.igUserId === igUserId),
      ...[...remembered.values()].filter((row) => row.provider === "INSTAGRAM" && row.accountId === igUserId),
      ...[...automations.values(), ...contacts.values(), ...participants.values(), ...outboundDeliveries.values(), ...messagingOptOuts.values()]
        .filter((row) => row.instagramAccountId === igUserId),
      ...[...webhookEvents.values()].filter((row) => row.payload.accountId === igUserId),
    ].map((row) => row.workspaceId))];
  }

  function deleteDeliveries(matches: (delivery: OutboundDeliveryRecord) => boolean): void {
    for (const { deliveryKey } of removeWhere(outboundDeliveries, matches)) {
      const usage = outboundUsageReservations.get(deliveryKey);
      if (!usage) continue;
      outboundUsageReservations.delete(deliveryKey);
      outboundUsageReservations.set(`deleted:${randomUUID()}`, usage);
    }
  }

  function deleteAutomations(matches: (automation: AutomationRecord) => boolean): void {
    const ids = new Set(removeWhere(automations, matches).map((automation) => automation.id));
    deleteDeliveries((delivery) => delivery.automationId !== undefined && ids.has(delivery.automationId));
    removeWhere(executions, (execution) => ids.has(execution.automationId));
    removeParticipants((participant) => ids.has(participant.automationId));
    for (const id of ids) automationVersions.delete(id);
  }

  function deleteVersions(matches: (version: AutomationVersionRecord) => boolean): void {
    for (const [id, versions] of automationVersions) automationVersions.set(id, versions.filter((version) => !matches(version)));
  }

  function removeParticipants(matches: (participant: AutomationParticipantRecord) => boolean): void {
    for (const participant of removeWhere(participants, matches)) {
      participantIdsBySource.delete(`${participant.workspaceId}:${participant.instagramAccountId}:${participant.sourceCommentId}`);
    }
  }

  function deleteInstagramAccountData(igUserId: string): void {
    const workspaceIds = workspacesOfInstagramAccount(igUserId);
    for (const workspaceId of workspaceIds) remember({ workspaceId, provider: "INSTAGRAM", accountId: igUserId });
    removeWhere(connections, (connection) => connection.igUserId === igUserId);

    const events = removeWhere(webhookEvents, (event) => event.payload.accountId === igUserId);
    const eventKeys = new Set(events.map((event) => `${event.workspaceId}:${event.providerEventId}`));
    const people = [...contacts.values()].filter((contact) => contact.instagramAccountId === igUserId);
    const peopleKeys = new Set(people.map((contact) => `${contact.workspaceId}:${contact.igScopedUserId}`));
    const messageKeys = new Set([...outboundDeliveries.values()]
      .filter((delivery) => delivery.instagramAccountId === igUserId && delivery.providerMessageId)
      .map((delivery) => `${delivery.workspaceId}:${delivery.providerMessageId}`));
    removeWhere(executions, (execution) => eventKeys.has(`${execution.workspaceId}:${execution.externalEventId}`)
      || messageKeys.has(`${execution.workspaceId}:${execution.providerMessageId}`)
      || peopleKeys.has(`${execution.workspaceId}:${execution.providerRecipientId}`));

    deleteDeliveries((delivery) => {
      if (delivery.instagramAccountId === igUserId) return true;
      if (delivery.kind !== "LEAD_EMAIL" && delivery.kind !== "LEAD_WEBHOOK") return false;
      const [, first, second] = delivery.deliveryKey.split(":");
      return people.some((contact) => contact.workspaceId === delivery.workspaceId && (contact.id === first || contact.igScopedUserId === second));
    });
    removeParticipants((participant) => participant.instagramAccountId === igUserId);
    const contactIds = new Set(people.map((contact) => contact.id));
    for (const contact of removeWhere(contacts, (row) => row.instagramAccountId === igUserId)) {
      contactIdsBySender.delete(`${contact.workspaceId}:${contact.instagramAccountId}:${contact.igScopedUserId}`);
    }
    for (const enrollment of removeWhere(enrollments, (row) => contactIds.has(row.contactId))) {
      enrollmentIdsByPair.delete(`${enrollment.sequenceId}:${enrollment.contactId}`);
    }
    removeWhere(messagingOptOuts, (optOut) => optOut.instagramAccountId === igUserId);
    deleteAutomations((automation) => automation.instagramAccountId === igUserId);
    deleteVersions((version) => version.instagramAccountId === igUserId);

    for (const workspaceId of workspaceIds) {
      const othersRemain = [...connections.values(), ...contacts.values(), ...participants.values()].some((row) => row.workspaceId === workspaceId)
        || [...remembered.values()].some((row) => row.workspaceId === workspaceId && row.provider === "INSTAGRAM" && row.accountId !== igUserId)
        || [...automations.values()].some((row) => row.workspaceId === workspaceId && row.provider === "INSTAGRAM" && row.instagramAccountId);
      if (othersRemain) continue;
      deleteAutomations((automation) => automation.workspaceId === workspaceId && automation.provider === "INSTAGRAM");
      removeWhere(webhookEvents, (event) => event.workspaceId === workspaceId && !event.eventType.startsWith("facebook."));
      removeWhere(sequences, (sequence) => sequence.workspaceId === workspaceId);
      removeWhere(broadcasts, (broadcast) => broadcast.workspaceId === workspaceId);
    }
    removeWhere(remembered, (row) => row.provider === "INSTAGRAM" && row.accountId === igUserId);
  }

  function deleteFacebookPageData(pageId: string): void {
    const workspaceIds = new Set([
      ...[...facebookPages.values()].filter((page) => page.pageId === pageId),
      ...[...remembered.values()].filter((row) => row.provider === "FACEBOOK" && row.accountId === pageId),
      ...[...automations.values()].filter((automation) => automation.facebookPageId === pageId),
    ].map((row) => row.workspaceId));
    removeWhere(facebookPages, (page) => page.pageId === pageId);
    const events = removeWhere(webhookEvents, (event) => event.eventType.startsWith("facebook.") && event.payload.pageId === pageId);
    const eventKeys = new Set(events.map((event) => `${event.workspaceId}:${event.providerEventId}`));
    deleteDeliveries((delivery) => delivery.deliveryKey.startsWith("facebook:")
      && eventKeys.has(`${delivery.workspaceId}:${delivery.deliveryKey.split(":")[3]}`));
    deleteAutomations((automation) => automation.facebookPageId === pageId);
    deleteVersions((version) => version.facebookPageId === pageId);
    for (const workspaceId of workspaceIds) {
      const othersRemain = [...facebookPages.values()].some((row) => row.workspaceId === workspaceId)
        || [...remembered.values()].some((row) => row.workspaceId === workspaceId && row.provider === "FACEBOOK" && row.accountId !== pageId)
        || [...automations.values()].some((row) => row.workspaceId === workspaceId && row.facebookPageId);
      if (!othersRemain) deleteDeliveries((delivery) => delivery.workspaceId === workspaceId && delivery.deliveryKey.startsWith("facebook:"));
    }
    removeWhere(remembered, (row) => row.provider === "FACEBOOK" && row.accountId === pageId);
  }

  function patchRequest(confirmationCode: string, patch: Partial<DataDeletionRequestRecord>): DataDeletionRequestRecord {
    const current = deletionRequests.get(confirmationCode);
    if (!current) throw new Error("Deletion request not found");
    const next = { ...current, ...patch };
    deletionRequests.set(confirmationCode, next);
    return structuredClone(next);
  }

  return {
    async deleteConnection(workspaceId, id) {
      return disconnectInstagram((connection) => connection.id === id && connection.workspaceId === workspaceId) > 0;
    },
    async deleteConnectionByInstagramAccount(igUserId) {
      disconnectInstagram((connection) => connection.igUserId === igUserId);
    },
    async deleteFacebookPage(workspaceId, id) {
      return disconnectFacebook((page) => page.id === id && page.workspaceId === workspaceId) > 0;
    },
    async deleteFacebookPageByPageId(pageId) {
      disconnectFacebook((page) => page.pageId === pageId);
    },
    async deleteFacebookPagesByUserId(facebookUserId) {
      disconnectFacebook((page) => page.facebookUserId === facebookUserId);
    },

    async resumeChannelAutomations(workspaceId, provider, accountId, automationLimit) {
      remembered.delete(`${workspaceId}:${provider}:${accountId}`);
      const waiting = [...automations.values()]
        .filter((automation) => isPinnedTo(automation, { workspaceId, provider, accountId })
          && automation.status === "PAUSED" && automation.pausedReason === "channel_disconnected")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      const running = [...automations.values()].filter((row) => row.workspaceId === workspaceId && row.status === "ACTIVE").length;
      const room = automationLimit === null ? waiting.length : Math.max(0, automationLimit - running);
      waiting.forEach((automation, index) => {
        automations.set(automation.id, {
          ...automation,
          ...(index < room
            ? { status: "ACTIVE" as const, pausedAt: undefined, pausedReason: undefined }
            : { pausedReason: "plan_limit" as const }),
          version: automation.version + 1,
          updatedAt: now(),
        });
      });
      return { resumed: Math.min(room, waiting.length), heldByPlan: Math.max(0, waiting.length - room) };
    },

    async findMetaAccounts(provider: AutomationProvider, metaId: string) {
      const matches = new Map<string, boolean>();
      for (const row of remembered.values()) {
        if (row.provider !== provider) continue;
        if (row.metaUserId === metaId || (provider === "INSTAGRAM" && row.accountId === metaId)) matches.set(row.accountId, false);
      }
      if (provider === "FACEBOOK") {
        for (const page of facebookPages.values()) if (page.facebookUserId === metaId) matches.set(page.pageId, true);
      } else {
        for (const connection of connections.values()) {
          if (connection.igUserId === metaId || connection.appScopedUserId === metaId) matches.set(connection.igUserId, true);
        }
        if (matches.size === 0 && workspacesOfInstagramAccount(metaId).length > 0) matches.set(metaId, false);
      }
      return [...matches].map(([accountId, connected]) => ({ accountId, connected }));
    },

    async deleteMetaAccountData(provider, accountId) {
      if (provider === "FACEBOOK") deleteFacebookPageData(accountId);
      else deleteInstagramAccountData(accountId);
    },

    async openDataDeletion({ provider, metaUserId, confirmationCode, signedRequestHash }) {
      const existing = [...deletionRequests.values()].find((request) => request.signedRequestHash === signedRequestHash);
      if (existing) return structuredClone(existing);
      const record: DataDeletionRequestRecord = {
        confirmationCode, signedRequestHash, status: "PENDING", requestedAt: now(), provider, metaUserId, accountIds: [], attempts: 0,
      };
      deletionRequests.set(confirmationCode, record);
      return structuredClone(record);
    },

    async claimDataDeletion(confirmationCode, at, staleBefore) {
      const current = deletionRequests.get(confirmationCode);
      if (current?.status !== "PENDING" || !current.provider) return null;
      if (current.lastAttemptAt && !current.lastErrorCode && current.lastAttemptAt >= staleBefore) return null;
      return patchRequest(confirmationCode, { attempts: current.attempts + 1, lastAttemptAt: at, lastErrorCode: undefined });
    },

    async updateDataDeletion(confirmationCode, { accountIds, lastErrorCode }) {
      if (deletionRequests.get(confirmationCode)?.status !== "PENDING") return;
      patchRequest(confirmationCode, {
        ...(accountIds ? { accountIds, matchedAccounts: accountIds.length } : {}),
        ...(lastErrorCode ? { lastErrorCode } : {}),
      });
    },

    async completeDataDeletion(confirmationCode) {
      return patchRequest(confirmationCode, {
        status: "COMPLETED", completedAt: now(), metaUserId: undefined, accountIds: [], lastErrorCode: undefined,
      });
    },

    async listOpenDataDeletions(limit) {
      return structuredClone([...deletionRequests.values()]
        .filter((request) => request.status === "PENDING")
        .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
        .slice(0, limit));
    },

    async findDataDeletionByRequestHash(signedRequestHash) {
      const record = [...deletionRequests.values()].find((candidate) => candidate.signedRequestHash === signedRequestHash);
      return record ? structuredClone(record) : null;
    },

    async getDataDeletionRequest(confirmationCode) {
      const record = deletionRequests.get(confirmationCode);
      return record ? structuredClone(record) : null;
    },
  };
}
