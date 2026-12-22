import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "./memory-repository";

const definition = {
  version: 1 as const,
  trigger: { type: "comment" as const, match: "keyword" as const, keywords: ["guide"], mediaIds: [] },
  conditions: [],
  actions: [{ type: "private_reply" as const, text: "Here you go" }],
};

const campaignDefinition = {
  version: 2 as const,
  trigger: {
    type: "comment" as const,
    source: "next_media" as const,
    mediaIds: [],
    mediaSnapshots: [],
    match: "keyword" as const,
    keywords: ["guide"],
  },
  publicReplies: [],
  openingMessage: { text: "Thanks for your comment", optInButtonLabel: "Get the guide" },
  followGate: { required: true as const, notFollowingMessage: "Follow us first", recheckButtonLabel: "I've followed" },
  delivery: { text: "Here is your guide", url: "https://example.com/guide" },
};

const participantInput = {
  workspaceId: "workspace_a",
  automationId: "automation_1",
  instagramAccountId: "ig_123",
  sourceCommentId: "comment_1",
  sourceMediaId: "media_1",
  sourceMediaSnapshot: {
    id: "media_1",
    mediaType: "VIDEO" as const,
    mediaProductType: "REELS" as const,
    permalink: "https://instagram.com/reel/media_1",
    timestamp: "2026-08-21T09:00:00.000Z",
  },
  matchedKeyword: "guide",
};

const outboundDeliveryInput = {
  deliveryKey: "automation:automation_1:event:comment_1:action:0",
  workspaceId: "workspace_a",
  kind: "CLASSIC_ACTION" as const,
  recipientId: "scoped_user_1",
  instagramAccountId: "ig_123",
  automationId: "automation_1",
  payload: { text: "Original message" },
};

describe("memory repository", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps reconciled contact chronology anchored to the actual interaction times", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-02T14:00:00.000Z"));
    const repository = createMemoryRepository();

    const created = await repository.touchContact(
      "workspace_a",
      "ig_123",
      "person_1",
      "2026-08-29T08:00:00.000Z",
    );
    await repository.touchContact(
      "workspace_a",
      "ig_123",
      "person_1",
      "2026-08-28T08:00:00.000Z",
    );

    const contact = await repository.getContactById("workspace_a", created.record.id);
    expect(contact?.createdAt).toBe("2026-08-28T08:00:00.000Z");
    expect(contact?.lastSeenAt).toBe("2026-08-29T08:00:00.000Z");
  });

  it("orders contacts by their latest interaction rather than reconciliation time", async () => {
    vi.useFakeTimers();
    const repository = createMemoryRepository();
    vi.setSystemTime(new Date("2026-09-01T10:00:00.000Z"));
    const recent = await repository.touchContact("workspace_a", "ig_123", "recent", "2026-09-01T09:00:00.000Z");
    vi.setSystemTime(new Date("2026-09-02T10:00:00.000Z"));
    const older = await repository.touchContact("workspace_a", "ig_123", "older", "2026-08-22T09:00:00.000Z");

    const contacts = await repository.listContactsByLeadStatus("workspace_a", { limit: 10 });
    expect(contacts.map((contact) => contact.id)).toEqual([recent.record.id, older.record.id]);
  });

  it("loads a requested set of inbox contacts in one repository operation", async () => {
    const repository = createMemoryRepository();
    const first = await repository.touchContact("workspace_a", "ig_123", "person_1", "2026-09-01T09:00:00.000Z");
    const second = await repository.touchContact("workspace_a", "ig_456", "person_2", "2026-09-01T10:00:00.000Z");
    await repository.touchContact("workspace_b", "ig_123", "person_1", "2026-09-01T11:00:00.000Z");

    const contacts = await repository.getContactsByInstagramIdentities("workspace_a", [
      { instagramAccountId: "ig_456", igScopedUserId: "person_2" },
      { instagramAccountId: "ig_123", igScopedUserId: "person_1" },
      { instagramAccountId: "ig_123", igScopedUserId: "missing" },
    ]);

    expect(contacts.map((contact) => contact.id).sort()).toEqual([first.record.id, second.record.id].sort());
  });

  it("creates an owner membership when provisioning a workspace", async () => {
    const repository = createMemoryRepository();

    await repository.ensureWorkspace("workspace_a", "owner@example.com");

    expect(await repository.getMemberRole("workspace_a", "owner@example.com")).toBe("OWNER");
    expect(await repository.listMembers("workspace_a")).toMatchObject([
      { workspaceId: "workspace_a", email: "owner@example.com", role: "OWNER" },
    ]);
  });

  it("binds a Supabase user id to a workspace membership", async () => {
    const repository = createMemoryRepository();

    await repository.ensureWorkspace(
      "workspace_identity",
      "Owner@Linkar.in",
      "11111111-1111-4111-8111-111111111111",
    );

    expect(await repository.listWorkspaceMembershipsByUserId("11111111-1111-4111-8111-111111111111"))
      .toContainEqual(expect.objectContaining({
        workspaceId: "workspace_identity",
        email: "owner@linkar.in",
        role: "OWNER",
      }));
  });

  it("suspends and restores a workspace without deleting tenant data", async () => {
    const repository = createMemoryRepository();
    const userId = "22222222-2222-4222-8222-222222222222";
    await repository.ensureWorkspace("workspace_lifecycle", "member@linkar.in", userId);
    const automation = await repository.createAutomation("workspace_lifecycle", {
      name: "Keep me",
      definition,
    });

    await repository.setWorkspaceLifecycle("workspace_lifecycle", {
      status: "SUSPENDED",
      reason: "abuse review",
      actorUserId: "owner-id",
      at: "2026-08-31T10:00:00.000Z",
    });
    expect(await repository.getApplicationAccessState(userId, "workspace_lifecycle"))
      .toMatchObject({ userStatus: "ACTIVE", workspaceStatus: "SUSPENDED" });
    expect(await repository.getAutomation("workspace_lifecycle", automation.id)).not.toBeNull();

    await repository.setWorkspaceLifecycle("workspace_lifecycle", {
      status: "ACTIVE",
      reason: "review complete",
      actorUserId: "owner-id",
      at: "2026-08-31T11:00:00.000Z",
    });
    expect((await repository.getApplicationAccessState(userId, "workspace_lifecycle"))?.workspaceStatus).toBe("ACTIVE");
  });

  it("lists automations newest-updated first with a deterministic ID tie-breaker", async () => {
    const base = {
      workspaceId: "workspace_a",
      name: "Campaign",
      status: "ACTIVE" as const,
      version: 2,
      priority: 0,
      definition,
      createdAt: "2026-08-21T08:00:00.000Z",
    };
    const repository = createMemoryRepository([
      { ...base, id: "campaign_b", updatedAt: "2026-08-21T10:00:00.000Z" },
      { ...base, id: "campaign_old", updatedAt: "2026-08-21T09:00:00.000Z" },
      { ...base, id: "campaign_a", updatedAt: "2026-08-21T10:00:00.000Z" },
    ]);

    expect((await repository.listAutomations("workspace_a")).map((item) => item.id)).toEqual([
      "campaign_a",
      "campaign_b",
      "campaign_old",
    ]);
  });

  it("lists only active Instagram automations applicable to one account", async () => {
    const base = {
      workspaceId: "workspace_a",
      status: "ACTIVE" as const,
      version: 1,
      definition,
      createdAt: "2026-08-21T08:00:00.000Z",
      updatedAt: "2026-08-21T08:00:00.000Z",
    };
    const repository = createMemoryRepository([
      { ...base, id: "unpinned", name: "Unpinned", provider: "INSTAGRAM", priority: 0 },
      { ...base, id: "high_priority", name: "High priority", provider: "INSTAGRAM", instagramAccountId: "ig_1", priority: 10 },
      { ...base, id: "sibling", name: "Sibling", provider: "INSTAGRAM", instagramAccountId: "ig_2", priority: 20 },
      { ...base, id: "draft", name: "Draft", provider: "INSTAGRAM", status: "DRAFT", priority: 30 },
      { ...base, id: "facebook", name: "Facebook", provider: "FACEBOOK", facebookPageId: "page_1", priority: 40 },
    ]);

    expect((await repository.listActiveAutomationsForInstagramAccount("workspace_a", "ig_1")).map((item) => item.id))
      .toEqual(["high_priority", "unpinned"]);
  });

  it("checks handoff pause state for the exact sender", async () => {
    const repository = createMemoryRepository();
    const { record } = await repository.createParticipant({
      ...participantInput,
      igScopedUserId: "person_1",
    });
    await repository.pauseParticipant(
      record.id,
      "manual handoff",
      "member_1",
      "2026-08-21T10:00:00.000Z",
    );

    expect(await repository.hasPausedParticipant("workspace_a", "ig_123", "person_1")).toBe(true);
    expect(await repository.hasPausedParticipant("workspace_a", "ig_123", "person_2")).toBe(false);
    expect(await repository.hasPausedParticipant("workspace_b", "ig_123", "person_1")).toBe(false);
  });

  it("records skipped execution outcomes in one duplicate-safe batch", async () => {
    const repository = createMemoryRepository();
    const first = {
      workspaceId: "workspace_a",
      automationId: "automation_1",
      externalEventId: "event_1",
      dedupeKey: "automation_1:event_1",
      status: "SKIPPED" as const,
      reason: "trigger did not match",
    };
    const second = {
      ...first,
      automationId: "automation_2",
      dedupeKey: "automation_2:event_1",
    };

    expect(await repository.recordExecutions([first, first, second])).toBe(2);
    expect(await repository.recordExecutions([first, second])).toBe(0);
    expect(await repository.hasExecution("workspace_a", first.dedupeKey)).toBe(true);
    expect(await repository.hasExecution("workspace_a", second.dedupeKey)).toBe(true);
  });

  it("creates, lists, and updates automations within a workspace", async () => {
    const repository = createMemoryRepository();
    const created = await repository.createAutomation("workspace_a", {
      name: "Guide delivery",
      definition,
    });

    expect(created.status).toBe("DRAFT");
    expect((await repository.listAutomations("workspace_a"))).toHaveLength(1);
    expect((await repository.listAutomations("workspace_b"))).toHaveLength(0);

    const updated = await repository.updateAutomation("workspace_a", created.id, { status: "ACTIVE" });
    expect(updated?.status).toBe("ACTIVE");
    expect(await repository.updateAutomation("workspace_b", created.id, { status: "PAUSED" })).toBeNull();
  });

  it("counts distinct people a reply was sent to, once per person per day, scoped to the automation", async () => {
    const repository = createMemoryRepository();
    const send = (id: string, recipient: string | undefined, automationId = "automation_1", status: "SENT" | "FAILED" = "SENT") => repository.recordExecution({
      workspaceId: "workspace_a",
      automationId,
      externalEventId: id,
      dedupeKey: `${automationId}:${id}`,
      status,
      reason: "test",
      ...(recipient ? { providerRecipientId: recipient } : {}),
    });
    await send("m1", "person_1");
    await send("m2", "person_1");
    await send("m3", "person_2");
    await send("m4", "person_3", "automation_1", "FAILED");
    await send("m5", "person_4", "automation_2");
    await send("m6", undefined);

    const days = await repository.countRecipientsPerDay("workspace_a", 7, "automation_1");
    expect(days.reduce((total, point) => total + point.count, 0)).toBe(2);
    const everyone = await repository.countRecipientsPerDay("workspace_a", 7);
    expect(everyone.reduce((total, point) => total + point.count, 0)).toBe(3);
    expect((await repository.countRecipientsPerDay("workspace_b", 7)).every((point) => point.count === 0)).toBe(true);
  });

  it("rejects a duplicate execution dedupe key", async () => {
    const repository = createMemoryRepository();
    const first = await repository.recordExecution({
      workspaceId: "workspace_a",
      automationId: "automation_1",
      externalEventId: "comment_1",
      dedupeKey: "automation_1:comment_1",
      status: "SENT",
      reason: "demo",
    });
    const second = await repository.recordExecution({
      workspaceId: "workspace_a",
      automationId: "automation_1",
      externalEventId: "comment_1",
      dedupeKey: "automation_1:comment_1",
      status: "SENT",
      reason: "duplicate",
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
  });

  it("atomically claims a delivery once", async () => {
    const repository = createMemoryRepository();
    const claim = { workspaceId: "workspace_a", automationId: "automation_1", externalEventId: "comment_1", dedupeKey: "automation_1:comment_1" };
    expect(await repository.claimExecution(claim)).toBe(true);
    expect(await repository.claimExecution(claim)).toBe(false);
  });

  it("claims a Facebook reply-once recipient atomically and allows a failed attempt to release it", async () => {
    const repository = createMemoryRepository();
    const claim = {
      automationId: "automation_1",
      pageId: "page_1",
      senderId: "sender_1",
      eventId: "event_1",
      claimedAt: "2026-08-29T10:00:00.000Z",
      claimExpiresAt: "2026-08-29T10:05:00.000Z",
    };

    expect(await repository.claimFacebookReplyRecipient(claim)).toBe(true);
    expect(await repository.claimFacebookReplyRecipient({ ...claim, eventId: "event_2" })).toBe(false);

    await repository.releaseFacebookReplyRecipient(claim.automationId, claim.pageId, claim.senderId, claim.eventId);
    expect(await repository.claimFacebookReplyRecipient({ ...claim, eventId: "event_2" })).toBe(true);

    await repository.completeFacebookReplyRecipient(
      claim.automationId,
      claim.pageId,
      claim.senderId,
      "event_2",
      "2026-08-29T10:01:00.000Z",
    );
    expect(await repository.claimFacebookReplyRecipient({
      ...claim,
      eventId: "event_3",
      claimedAt: "2026-08-29T11:00:00.000Z",
      claimExpiresAt: "2026-08-29T11:05:00.000Z",
    })).toBe(false);
  });

  it("allows only the durable dispatch owner to persist provider success", async () => {
    const repository = createMemoryRepository();
    const claim = {
      workspaceId: "workspace_a",
      automationId: "automation_1",
      externalEventId: "comment_1",
      dedupeKey: "campaign:participant_1:opening_reply",
      dispatchOwner: "attempt_owner_a",
      dispatchStartedAt: "2026-08-21T10:00:00.000Z",
      dispatchLeaseExpiresAt: "2026-08-21T10:00:30.000Z",
    };

    expect(await repository.claimExecutionDispatch(claim)).toBe(true);
    expect(await repository.claimExecutionDispatch({ ...claim, dispatchOwner: "attempt_owner_b" })).toBe(false);
    expect(await repository.getExecution(claim.workspaceId, claim.dedupeKey)).toMatchObject({
      status: "PROCESSING",
      dispatchStatus: "DISPATCHING",
      dispatchOwner: "attempt_owner_a",
      dispatchStartedAt: claim.dispatchStartedAt,
      dispatchLeaseExpiresAt: claim.dispatchLeaseExpiresAt,
    });

    expect(await repository.completeOwnedExecution(
      claim.workspaceId,
      claim.dedupeKey,
      "attempt_owner_b",
      { status: "SENT", providerMessageId: "wrong_owner_message" },
    )).toBe(false);
    expect(await repository.failAbandonedExecution(
      claim.workspaceId,
      claim.dedupeKey,
      "2026-08-21T10:00:29.999Z",
      "must remain live",
    )).toBe(false);
    expect(await repository.completeOwnedExecution(claim.workspaceId, claim.dedupeKey, claim.dispatchOwner, {
      status: "SENT",
      providerMessageId: "opening_message_1",
      providerRecipientId: "scoped_user_1",
    })).toBe(true);

    expect(await repository.getExecution(claim.workspaceId, claim.dedupeKey)).toMatchObject({
      status: "SENT",
      dispatchStatus: "DISPATCHING",
      providerMessageId: "opening_message_1",
      providerRecipientId: "scoped_user_1",
    });
  });

  it("claims only a brand-new action when asked for onlyIfNew", async () => {
    const repository = createMemoryRepository();
    const claim = {
      workspaceId: "workspace_a",
      automationId: "automation_1",
      externalEventId: "comment_1",
      dedupeKey: "campaign:participant_1:final_delivery",
      dispatchOwner: "owner_first",
      dispatchStartedAt: "2026-08-21T10:00:00.000Z",
      dispatchLeaseExpiresAt: "2026-08-21T10:00:30.000Z",
    };
    await repository.recordExecution({ ...claim, status: "PROCESSING" });

    // A row already exists (even a claimable one): leave it for the caller to inspect.
    expect(await repository.claimExecutionDispatch(claim, { onlyIfNew: true })).toBe(false);
    expect(await repository.claimExecutionDispatch({
      ...claim,
      dedupeKey: "campaign:participant_2:final_delivery",
      dispatchOwner: "owner_second",
    }, { onlyIfNew: true })).toBe(true);
    expect(await repository.getExecution("workspace_a", "campaign:participant_2:final_delivery"))
      .toMatchObject({ status: "PROCESSING", dispatchStatus: "DISPATCHING", dispatchOwner: "owner_second" });
  });

  it("rejects reuse of a dispatch owner token across executions", async () => {
    const repository = createMemoryRepository();
    const claim = {
      workspaceId: "workspace_a",
      automationId: "automation_1",
      externalEventId: "comment_1",
      dedupeKey: "campaign:participant_1:opening_reply",
      dispatchOwner: "unique_attempt_owner",
      dispatchStartedAt: "2026-08-21T10:00:00.000Z",
      dispatchLeaseExpiresAt: "2026-08-21T10:00:30.000Z",
    };

    expect(await repository.claimExecutionDispatch(claim)).toBe(true);
    expect(await repository.claimExecutionDispatch({
      ...claim,
      dedupeKey: "campaign:participant_2:opening_reply",
      externalEventId: "comment_2",
    })).toBe(false);
  });

  it("terminally fails an expired dispatch lease and rejects late owner success", async () => {
    const repository = createMemoryRepository();
    const claim = {
      workspaceId: "workspace_a",
      automationId: "automation_1",
      externalEventId: "comment_1",
      dedupeKey: "campaign:participant_1:final_delivery",
      dispatchOwner: "attempt_owner_a",
      dispatchStartedAt: "2026-08-21T10:00:00.000Z",
      dispatchLeaseExpiresAt: "2026-08-21T10:00:30.000Z",
    };
    await repository.claimExecutionDispatch(claim);

    expect(await repository.failAbandonedExecution(
      claim.workspaceId,
      claim.dedupeKey,
      claim.dispatchLeaseExpiresAt,
      "Meta delivery outcome is ambiguous after dispatch lease expiry",
    )).toBe(true);
    expect(await repository.completeOwnedExecution(
      claim.workspaceId,
      claim.dedupeKey,
      claim.dispatchOwner,
      { status: "SENT", providerMessageId: "late_message" },
    )).toBe(false);
    expect(await repository.getExecution(claim.workspaceId, claim.dedupeKey)).toMatchObject({
      status: "FAILED",
      dispatchStatus: "DISPATCHING",
      reason: "Meta delivery outcome is ambiguous after dispatch lease expiry",
    });
  });

  it("terminally fails a historical DISPATCHING execution without durable ownership", async () => {
    const repository = createMemoryRepository();
    const execution = {
      workspaceId: "workspace_a",
      automationId: "automation_1",
      externalEventId: "comment_1",
      dedupeKey: "campaign:participant_1:opening_reply",
    };
    await repository.recordExecution({
      ...execution,
      status: "PROCESSING",
      dispatchStatus: "DISPATCHING",
    });

    expect(await repository.failAbandonedExecution(
      execution.workspaceId,
      execution.dedupeKey,
      "2026-08-21T10:00:00.000Z",
      "Historical dispatch has no valid owner",
    )).toBe(true);
    expect(await repository.getExecution(execution.workspaceId, execution.dedupeKey)).toMatchObject({
      status: "FAILED",
      reason: "Historical dispatch has no valid owner",
    });
  });

  it("allows only the dispatch owner to release a known-not-sent attempt", async () => {
    const repository = createMemoryRepository();
    const claim = {
      workspaceId: "workspace_a",
      automationId: "automation_1",
      externalEventId: "comment_1",
      dedupeKey: "campaign:participant_1:opening_reply",
      dispatchOwner: "attempt_owner_a",
      dispatchStartedAt: "2026-08-21T10:00:00.000Z",
      dispatchLeaseExpiresAt: "2026-08-21T10:00:30.000Z",
    };
    await repository.claimExecutionDispatch(claim);

    expect(await repository.releaseOwnedExecutionClaim(
      claim.workspaceId,
      claim.dedupeKey,
      "attempt_owner_b",
    )).toBe(false);
    expect(await repository.releaseOwnedExecutionClaim(
      claim.workspaceId,
      claim.dedupeKey,
      claim.dispatchOwner,
    )).toBe(true);
    expect(await repository.getExecution(claim.workspaceId, claim.dedupeKey)).toBeNull();
  });

  it("preserves the first outbound payload and permits only one claim owner", async () => {
    const repository = createMemoryRepository();
    const ensured = await repository.ensureOutboundDelivery(outboundDeliveryInput);
    const duplicate = await repository.ensureOutboundDelivery({
      ...outboundDeliveryInput,
      payload: { text: "Edited message" },
    });

    expect(duplicate.id).toBe(ensured.id);
    expect(duplicate.payload).toEqual({ text: "Original message" });

    const lease = "2026-08-23T10:05:00.000Z";
    const [first, second] = await Promise.all([
      repository.claimOutboundDelivery(outboundDeliveryInput.deliveryKey, "worker_a", lease),
      repository.claimOutboundDelivery(outboundDeliveryInput.deliveryKey, "worker_b", lease),
    ]);

    expect([first.claimed, second.claimed].filter(Boolean)).toHaveLength(1);
    expect((first.claimed ? first : second).record).toMatchObject({
      state: "CLAIMED",
      attemptCount: 1,
    });
  });

  it("enforces owner-checked outbound terminal transitions", async () => {
    const repository = createMemoryRepository();
    await repository.ensureOutboundDelivery(outboundDeliveryInput);
    await repository.claimOutboundDelivery(
      outboundDeliveryInput.deliveryKey,
      "worker_a",
      "2026-08-23T10:05:00.000Z",
    );

    expect(await repository.completeOutboundDelivery(
      outboundDeliveryInput.deliveryKey,
      "worker_b",
      "provider_wrong",
      "2026-08-23T10:01:00.000Z",
    )).toBe(false);
    expect(await repository.completeOutboundDelivery(
      outboundDeliveryInput.deliveryKey,
      "worker_a",
      "provider_1",
      "2026-08-23T10:01:00.000Z",
    )).toBe(true);
    await expect(repository.claimOutboundDelivery(
      outboundDeliveryInput.deliveryKey,
      "worker_c",
      "2026-08-23T10:10:00.000Z",
    )).resolves.toMatchObject({ claimed: false, record: { state: "SENT" } });
  });

  it("reclaims only retryable failures and never automatically reclaims UNKNOWN", async () => {
    const repository = createMemoryRepository();
    await repository.ensureOutboundDelivery(outboundDeliveryInput);
    await repository.claimOutboundDelivery(
      outboundDeliveryInput.deliveryKey,
      "worker_a",
      "2026-08-23T10:05:00.000Z",
    );
    expect(await repository.failOutboundDelivery(
      outboundDeliveryInput.deliveryKey,
      "worker_a",
      "Meta throttled the request",
      true,
      "RETRYABLE_REJECTION",
    )).toBe(true);
    await expect(repository.claimOutboundDelivery(
      outboundDeliveryInput.deliveryKey,
      "worker_b",
      "2026-08-23T10:10:00.000Z",
    )).resolves.toMatchObject({ claimed: true, record: { attemptCount: 2 } });

    expect(await repository.markOutboundDeliveryUnknown(
      outboundDeliveryInput.deliveryKey,
      "worker_b",
      "Provider result was ambiguous",
    )).toBe(true);
    await expect(repository.claimOutboundDelivery(
      outboundDeliveryInput.deliveryKey,
      "worker_c",
      "2026-08-23T10:15:00.000Z",
    )).resolves.toMatchObject({ claimed: false, record: { state: "UNKNOWN" } });
  });

  it("lists expired outbound claims without reclaiming them", async () => {
    const repository = createMemoryRepository();
    await repository.ensureOutboundDelivery(outboundDeliveryInput);
    await repository.claimOutboundDelivery(
      outboundDeliveryInput.deliveryKey,
      "worker_a",
      "2026-08-23T10:05:00.000Z",
    );

    expect(await repository.listExpiredDeliveryClaims(
      "2026-08-23T10:05:00.000Z",
      10,
    )).toMatchObject([{ deliveryKey: outboundDeliveryInput.deliveryKey, state: "CLAIMED" }]);
    expect((await repository.getOutboundDelivery(outboundDeliveryInput.deliveryKey))?.state)
      .toBe("CLAIMED");
  });

  it("lists only delivery problems for the requested workspace, newest first", async () => {
    const repository = createMemoryRepository();
    for (const [deliveryKey, workspaceId] of [["failed_a", "workspace_a"], ["failed_b", "workspace_b"]] as const) {
      await repository.ensureOutboundDelivery({ ...outboundDeliveryInput, deliveryKey, workspaceId });
      await repository.claimOutboundDelivery(deliveryKey, "worker", "2026-08-23T10:05:00.000Z");
      await repository.failOutboundDelivery(deliveryKey, "worker", "Meta 429", true, "RETRYABLE_REJECTION");
    }
    await repository.ensureOutboundDelivery({ ...outboundDeliveryInput, deliveryKey: "sent_a" });

    const problems = await repository.listOutboundDeliveryProblems("workspace_a", 100);
    expect(problems.map((problem) => problem.deliveryKey)).toEqual(["failed_a"]);
  });

  it("deduplicates a source comment across matching automations", async () => {
    const repository = createMemoryRepository();
    const first = await repository.createParticipant(participantInput);
    const duplicate = await repository.createParticipant(participantInput);
    const otherAutomation = await repository.createParticipant({ ...participantInput, automationId: "automation_2" });

    expect(first.created).toBe(true);
    expect(duplicate.created).toBe(false);
    expect(otherAutomation.created).toBe(false);
    expect(duplicate.record.id).toBe(first.record.id);
    expect(otherAutomation.record.id).toBe(first.record.id);
  });

  it("looks up the exact participant by scoped identity or source comment", async () => {
    const repository = createMemoryRepository();
    const { record } = await repository.createParticipant({
      ...participantInput,
      igScopedUserId: "scoped_user_1",
    });

    expect(await repository.getParticipant("workspace_a", "ig_123", record.id)).toMatchObject({
      id: record.id,
      sourceCommentId: "comment_1",
    });
    expect(await repository.getParticipant("workspace_b", "ig_123", record.id)).toBeNull();
    expect(await repository.getParticipant("workspace_a", "ig_other", record.id)).toBeNull();
    expect(await repository.findParticipantBySource("workspace_a", "ig_123", "comment_1")).toMatchObject({
      id: record.id,
      automationId: "automation_1",
    });
    expect(await repository.findParticipantBySource("workspace_a", "ig_123", "comment_missing")).toBeNull();
  });

  it("claims participant state transitions once and prevents duplicate final delivery", async () => {
    const repository = createMemoryRepository();
    const { record } = await repository.createParticipant(participantInput);
    const checkedAt = "2026-08-21T10:00:00.000Z";

    expect(await repository.transitionParticipant(record.id, ["OPTED_IN"], {
      state: "FOLLOW_VERIFIED",
      followStatus: true,
      followCheckedAt: checkedAt,
    })).toBeNull();
    expect(await repository.transitionParticipant(record.id, ["COMMENT_MATCHED"], {
      state: "OPTED_IN",
      igScopedUserId: "scoped_user_1",
    })).toMatchObject({ state: "OPTED_IN", igScopedUserId: "scoped_user_1" });
    expect(await repository.transitionParticipant(record.id, ["OPTED_IN"], {
      state: "FOLLOW_VERIFIED",
      followStatus: true,
      followCheckedAt: checkedAt,
    })).toMatchObject({ state: "FOLLOW_VERIFIED", followStatus: true, followCheckedAt: checkedAt });

    const [firstDelivery, duplicateDelivery] = await Promise.all([
      repository.transitionParticipant(record.id, ["FOLLOW_VERIFIED"], {
        state: "LINK_SENT",
        finalDeliveryStatus: "SENT",
        finalProviderId: "final_1",
        finalDeliveredAt: checkedAt,
      }),
      repository.transitionParticipant(record.id, ["FOLLOW_VERIFIED"], {
        state: "LINK_SENT",
        finalDeliveryStatus: "SENT",
        finalProviderId: "final_2",
        finalDeliveredAt: checkedAt,
      }),
    ]);

    expect([firstDelivery, duplicateDelivery].filter(Boolean)).toHaveLength(1);
    expect((firstDelivery ?? duplicateDelivery)?.finalDeliveryStatus).toBe("SENT");
  });

  it("finds pending participants by Instagram-scoped user id", async () => {
    const repository = createMemoryRepository();
    const { record } = await repository.createParticipant(participantInput);
    await repository.transitionParticipant(record.id, ["COMMENT_MATCHED"], {
      state: "OPTED_IN",
      igScopedUserId: "scoped_user_1",
    });

    expect(await repository.findPendingParticipant("ig_123", "scoped_user_1")).toMatchObject({ id: record.id, state: "OPTED_IN" });
    expect(await repository.findPendingParticipant("ig_123", "scoped_user_missing")).toBeNull();

    await repository.transitionParticipant(record.id, ["OPTED_IN"], { state: "EXPIRED" });
    expect(await repository.findPendingParticipant("ig_123", "scoped_user_1")).toBeNull();
  });

  it("lists only the requested workspace automation participants", async () => {
    const repository = createMemoryRepository();
    const first = await repository.createParticipant(participantInput);
    await repository.createParticipant({ ...participantInput, sourceCommentId: "comment_2" });
    await repository.createParticipant({ ...participantInput, workspaceId: "workspace_b", sourceCommentId: "comment_3" });
    await repository.createParticipant({ ...participantInput, automationId: "automation_2", sourceCommentId: "comment_4" });

    const participants = await repository.listParticipants("workspace_a", "automation_1", 10);
    expect(participants).toHaveLength(2);
    expect(participants.map((participant) => participant.id)).toContain(first.record.id);
    expect(participants.every((participant) => participant.workspaceId === "workspace_a" && participant.automationId === "automation_1")).toBe(true);
  });

  it("scopes recent participants, media performance, and funnel aggregation to one automation", async () => {
    const repository = createMemoryRepository();
    await repository.createParticipant({
      ...participantInput,
      state: "LINK_SENT",
      openingStatus: "SENT",
      followStatus: true,
      finalDeliveryStatus: "SENT",
      deliveryClickedAt: "2026-08-23T10:00:00.000Z",
    });
    await repository.createParticipant({
      ...participantInput,
      sourceCommentId: "comment_2",
      sourceMediaId: "media_2",
      state: "FOLLOW_REQUIRED",
      openingStatus: "SENT",
      followStatus: false,
    });
    await repository.createParticipant({
      ...participantInput,
      automationId: "automation_2",
      sourceCommentId: "comment_3",
      sourceMediaId: "media_other",
      state: "LINK_SENT",
      openingStatus: "SENT",
      followStatus: true,
      finalDeliveryStatus: "SENT",
    });

    expect((await repository.listRecentParticipants("workspace_a", 10, "automation_1")).map((row) => row.automationId))
      .toEqual(["automation_1", "automation_1"]);
    expect((await repository.countParticipantsByMedia("workspace_a", "automation_1")).map((row) => row.mediaId).sort())
      .toEqual(["media_1", "media_2"]);
    expect(await repository.countParticipantFunnel("workspace_a", "automation_1")).toEqual({
      commented: 2,
      openingSent: 2,
      optedIn: 2,
      followed: 1,
      linkSent: 1,
    });
  });

  it("narrows the funnel and media performance to people who commented inside a window", async () => {
    vi.useFakeTimers();
    try {
      const repository = createMemoryRepository();
      vi.setSystemTime(new Date("2026-09-01T09:00:00.000Z"));
      await repository.createParticipant({ ...participantInput, sourceCommentId: "old", sourceMediaId: "media_old", state: "LINK_SENT", openingStatus: "SENT", finalDeliveryStatus: "SENT", deliveryClickedAt: "2026-09-01T10:00:00.000Z" });
      vi.setSystemTime(new Date("2026-09-10T09:00:00.000Z"));
      await repository.createParticipant({ ...participantInput, sourceCommentId: "new", sourceMediaId: "media_new", state: "OPENING_SENT", openingStatus: "SENT" });

      const since = "2026-09-05T00:00:00.000Z";
      expect(await repository.countParticipantFunnel("workspace_a", "automation_1", since)).toEqual({
        commented: 1, openingSent: 1, optedIn: 0, followed: 0, linkSent: 0,
      });
      expect(await repository.countParticipantsByMedia("workspace_a", "automation_1", since)).toEqual([
        { mediaId: "media_new", matched: 1, delivered: 0, clicked: 0 },
      ]);
      // No window = all time, as before.
      expect((await repository.countParticipantFunnel("workspace_a", "automation_1")).commented).toBe(2);
      expect(await repository.countParticipantsByMedia("workspace_a", "automation_1")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("binds exactly one post published after next-media activation", async () => {
    const repository = createMemoryRepository();
    const automation = await repository.createAutomation("workspace_a", { name: "Next Reel", definition: campaignDefinition });
    const activatedAt = "2026-08-21T10:00:00.000Z";
    const activated = await repository.updateAutomation("workspace_a", automation.id, { status: "ACTIVE", activatedAt });

    expect(activated).toMatchObject({ version: 2, activatedAt });
    expect(await repository.bindNextMedia("workspace_a", automation.id, "media_old", activatedAt)).toBe(false);
    const winners = await Promise.all([
      repository.bindNextMedia("workspace_a", automation.id, "media_2", "2026-08-21T10:00:00.001Z"),
      repository.bindNextMedia("workspace_a", automation.id, "media_3", "2026-08-21T10:00:00.001Z"),
    ]);

    expect(winners.filter(Boolean)).toHaveLength(1);
    expect((await repository.getAutomation("workspace_a", automation.id))?.boundMediaId).toMatch(/^media_[23]$/);
  });

  it("finds a workspace connection by Instagram account id", async () => {
    const repository = createMemoryRepository();
    await repository.upsertConnection({
      workspaceId: "workspace_a",
      igUserId: "ig_123",
      username: "creator",
      accessTokenEncrypted: "sealed-token",
      status: "CONNECTED",
    });

    expect((await repository.findWorkspaceByInstagramAccount("ig_123"))?.workspaceId).toBe("workspace_a");
    expect(await repository.findWorkspaceByInstagramAccount("ig_missing")).toBeNull();

    await repository.deleteConnectionByInstagramAccount("ig_123");
    expect(await repository.findWorkspaceByInstagramAccount("ig_123")).toBeNull();
  });

  it("refuses to connect an Instagram account that another workspace owns", async () => {
    const repository = createMemoryRepository();
    await repository.upsertConnection({ workspaceId: "workspace_a", igUserId: "ig_123", username: "creator", accessTokenEncrypted: "token-a", status: "CONNECTED" });

    await expect(repository.upsertConnection({
      workspaceId: "workspace_b",
      igUserId: "ig_123",
      username: "creator",
      accessTokenEncrypted: "token-b",
      status: "CONNECTED",
    })).rejects.toMatchObject({ code: "INSTAGRAM_ACCOUNT_ALREADY_CONNECTED" });
    expect(await repository.listConnections("workspace_b")).toEqual([]);
  });

  it("disconnects only the selected connection in the authorized workspace", async () => {
    const repository = createMemoryRepository();
    const first = await repository.upsertConnection({ workspaceId: "workspace_a", igUserId: "ig_1", username: "one", accessTokenEncrypted: "token-one", status: "CONNECTED" });
    await repository.upsertConnection({ workspaceId: "workspace_b", igUserId: "ig_2", username: "two", accessTokenEncrypted: "token-two", status: "CONNECTED" });

    expect(await repository.deleteConnection("workspace_b", first.id)).toBe(false);
    expect(await repository.deleteConnection("workspace_a", first.id)).toBe(true);
    expect(await repository.listConnections("workspace_a")).toEqual([]);
    expect(await repository.listConnections("workspace_b")).toHaveLength(1);
  });

  it("pauses a disconnected Page's automations, keeps their Page, and resumes them when it is back", async () => {
    const repository = createMemoryRepository();
    const page = await repository.upsertFacebookPage({
      workspaceId: "workspace_a",
      pageId: "page_1",
      pageName: "Myhishob",
      accessTokenEncrypted: "sealed-token",
      status: "CONNECTED",
    });
    const automation = await repository.createAutomation("workspace_a", {
      name: "Facebook comment reply",
      definition,
      provider: "FACEBOOK",
      facebookPageId: "page_1",
    });
    await repository.updateAutomation("workspace_a", automation.id, { status: "ACTIVE" });

    expect(await repository.deleteFacebookPage("workspace_a", page.id)).toBe(true);
    expect(await repository.listFacebookPages("workspace_a")).toEqual([]);
    expect(await repository.getAutomation("workspace_a", automation.id)).toMatchObject({
      provider: "FACEBOOK",
      facebookPageId: "page_1",
      status: "PAUSED",
      pausedReason: "channel_disconnected",
    });

    expect(await repository.resumeChannelAutomations("workspace_a", "FACEBOOK", "page_1", null)).toEqual({ resumed: 1, heldByPlan: 0 });
    expect(await repository.getAutomation("workspace_a", automation.id)).toMatchObject({ status: "ACTIVE", pausedReason: undefined });
  });

  it("resumes only what the disconnect paused, oldest first and within the plan", async () => {
    const at = (day: number) => `2026-08-0${day}T09:00:00.000Z`;
    const seed = (id: string, day: number, rest: object = {}) => ({
      id, workspaceId: "workspace_a", name: id, status: "ACTIVE" as const, version: 1, definition, priority: 0,
      provider: "INSTAGRAM" as const, instagramAccountId: "ig_1", createdAt: at(day), updatedAt: at(day), ...rest,
    });
    const repository = createMemoryRepository([
      seed("newest", 5),
      seed("oldest", 1),
      seed("switched_off", 2, { status: "PAUSED", pausedReason: "customer" }),
      seed("draft", 3, { status: "DRAFT" }),
      seed("other_account", 4, { instagramAccountId: "ig_2" }),
    ]);
    const connection = await repository.upsertConnection({ workspaceId: "workspace_a", igUserId: "ig_1", username: "one", accessTokenEncrypted: "sealed", status: "CONNECTED" });

    expect(await repository.deleteConnection("workspace_a", connection.id)).toBe(true);
    const states = async () => Object.fromEntries((await repository.listAutomations("workspace_a"))
      .map((automation) => [automation.id, [automation.status, automation.pausedReason, automation.instagramAccountId]]));
    expect(await states()).toEqual({
      newest: ["PAUSED", "channel_disconnected", "ig_1"],
      oldest: ["PAUSED", "channel_disconnected", "ig_1"],
      switched_off: ["PAUSED", "customer", "ig_1"],
      draft: ["DRAFT", undefined, "ig_1"],
      other_account: ["ACTIVE", undefined, "ig_2"],
    });

    // Room for two running automations, one of which is already running.
    expect(await repository.resumeChannelAutomations("workspace_a", "INSTAGRAM", "ig_1", 2)).toEqual({ resumed: 1, heldByPlan: 1 });
    expect(await states()).toMatchObject({
      newest: ["PAUSED", "plan_limit", "ig_1"],
      oldest: ["ACTIVE", undefined, "ig_1"],
      switched_off: ["PAUSED", "customer", "ig_1"],
    });
  });

  it("lists accounts and Pages in the order they were connected", async () => {
    vi.useFakeTimers();
    try {
      const repository = createMemoryRepository();
      for (const [index, id] of ["b", "a"].entries()) {
        vi.setSystemTime(new Date(Date.UTC(2026, 7, 1 + index)));
        await repository.upsertConnection({ workspaceId: "workspace_a", igUserId: `ig_${id}`, username: id, accessTokenEncrypted: "sealed", status: "CONNECTED" });
        await repository.upsertFacebookPage({ workspaceId: "workspace_a", pageId: `page_${id}`, pageName: id, accessTokenEncrypted: "sealed", status: "CONNECTED" });
      }
      // Renewing the first one must not move it to the end.
      await repository.upsertConnection({ workspaceId: "workspace_a", igUserId: "ig_b", username: "b", accessTokenEncrypted: "renewed", status: "CONNECTED" });
      expect((await repository.listConnections("workspace_a")).map((connection) => connection.igUserId)).toEqual(["ig_b", "ig_a"]);
      expect((await repository.listFacebookPages("workspace_a")).map((page) => page.pageId)).toEqual(["page_b", "page_a"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deletes Instagram-derived workspace data and persists a confirmation status", async () => {
    const repository = createMemoryRepository();
    const automation = await repository.createAutomation("workspace_a", { name: "Guide delivery", definition });
    await repository.upsertConnection({ workspaceId: "workspace_a", igUserId: "ig_123", username: "creator", accessTokenEncrypted: "sealed-token", status: "CONNECTED" });
    await repository.recordExecution({ workspaceId: "workspace_a", automationId: automation.id, externalEventId: "comment_1", dedupeKey: "dedupe_1", status: "SENT" });

    await repository.openDataDeletion({ provider: "INSTAGRAM", metaUserId: "ig_123", confirmationCode: "linkar_delete_123", signedRequestHash: "signed-request-hash" });
    await repository.deleteMetaAccountData("INSTAGRAM", "ig_123");

    expect(await repository.listAutomations("workspace_a")).toEqual([]);
    expect(await repository.listConnections("workspace_a")).toEqual([]);
    expect(await repository.hasExecution("workspace_a", "dedupe_1")).toBe(false);
    expect(await repository.getDataDeletionRequest("linkar_delete_123")).toMatchObject({
      confirmationCode: "linkar_delete_123",
      signedRequestHash: "signed-request-hash",
      status: "PENDING",
    });
    await repository.completeDataDeletion("linkar_delete_123");
    expect(await repository.findDataDeletionByRequestHash("signed-request-hash")).toMatchObject({
      confirmationCode: "linkar_delete_123",
      status: "COMPLETED",
    });
  });

  it("does not delete a workspace's Facebook Page automations when its last Instagram account is deleted", async () => {
    const repository = createMemoryRepository();
    const igAutomation = await repository.createAutomation("workspace_a", { name: "IG guide delivery", definition });
    const fbAutomation = await repository.createAutomation("workspace_a", { name: "FB comment reply", definition, facebookPageId: "page_1" });
    await repository.upsertConnection({ workspaceId: "workspace_a", igUserId: "ig_123", username: "creator", accessTokenEncrypted: "sealed-token", status: "CONNECTED" });
    await repository.recordExecution({ workspaceId: "workspace_a", automationId: igAutomation.id, externalEventId: "comment_1", dedupeKey: "dedupe_ig", status: "SENT" });
    await repository.recordExecution({ workspaceId: "workspace_a", automationId: fbAutomation.id, externalEventId: "comment_2", dedupeKey: "dedupe_fb", status: "SENT" });

    await repository.deleteMetaAccountData("INSTAGRAM", "ig_123");

    const remaining = await repository.listAutomations("workspace_a");
    expect(remaining.map((automation) => automation.id)).toEqual([fbAutomation.id]);
    expect(await repository.hasExecution("workspace_a", "dedupe_ig")).toBe(false);
    expect(await repository.hasExecution("workspace_a", "dedupe_fb")).toBe(true);
  });

  it("purges outbound message deliveries for the deleted Instagram account", async () => {
    const repository = createMemoryRepository();
    await repository.upsertConnection({ workspaceId: "workspace_a", igUserId: "ig_123", username: "creator", accessTokenEncrypted: "sealed-token", status: "CONNECTED" });
    await repository.ensureOutboundDelivery({
      deliveryKey: "delivery_1",
      workspaceId: "workspace_a",
      instagramAccountId: "ig_123",
      recipientId: "recipient_1",
      kind: "CLASSIC_ACTION",
      payload: { text: "Here's the guide" },
    });

    await repository.deleteMetaAccountData("INSTAGRAM", "ig_123");

    expect(await repository.getOutboundDelivery("delivery_1")).toBeNull();
  });

  it("purges the deleted account's webhook events and their executions even when a sibling account keeps the workspace", async () => {
    const repository = createMemoryRepository();
    // An automation with no pinned account fires for every connected account.
    const shared = await repository.createAutomation("workspace_a", { name: "Any account", definition });
    await repository.upsertConnection({ workspaceId: "workspace_a", igUserId: "ig_123", username: "creator", accessTokenEncrypted: "sealed-token", status: "CONNECTED" });
    await repository.upsertConnection({ workspaceId: "workspace_a", igUserId: "ig_456", username: "sibling", accessTokenEncrypted: "sealed-token", status: "CONNECTED" });
    const at = new Date().toISOString();
    await repository.recordWebhookEvent("workspace_a", { providerEventId: "evt_deleted", eventType: "comment.created", receivedAt: at, payload: { accountId: "ig_123", text: "hi" } });
    await repository.recordWebhookEvent("workspace_a", { providerEventId: "evt_kept", eventType: "comment.created", receivedAt: at, payload: { accountId: "ig_456", text: "hi" } });
    await repository.recordExecution({ workspaceId: "workspace_a", automationId: shared.id, externalEventId: "evt_deleted", dedupeKey: "dedupe_deleted", status: "SENT" });
    await repository.recordExecution({ workspaceId: "workspace_a", automationId: shared.id, externalEventId: "evt_kept", dedupeKey: "dedupe_kept", status: "SENT" });

    await repository.deleteMetaAccountData("INSTAGRAM", "ig_123");

    const events = await repository.listRecentWebhookEvents("workspace_a", 10);
    expect(events.map((event) => event.providerEventId)).toEqual(["evt_kept"]);
    expect(await repository.hasExecution("workspace_a", "dedupe_deleted")).toBe(false);
    expect(await repository.hasExecution("workspace_a", "dedupe_kept")).toBe(true);
  });

  it("purges a Facebook user's Page events and automations on a data deletion request", async () => {
    const repository = createMemoryRepository();
    await repository.upsertFacebookPage({
      workspaceId: "workspace_a", pageId: "page_1", pageName: "Acme", facebookUserId: "fb_user_1",
      accessTokenEncrypted: "sealed", status: "CONNECTED",
    });
    await repository.upsertFacebookPage({
      workspaceId: "workspace_a", pageId: "page_2", pageName: "Other", facebookUserId: "fb_user_2",
      accessTokenEncrypted: "sealed", status: "CONNECTED",
    });
    const automation = await repository.createAutomation("workspace_a", { name: "FB reply", definition, provider: "FACEBOOK", facebookPageId: "page_1" });
    await repository.recordExecution({ workspaceId: "workspace_a", automationId: automation.id, externalEventId: "fb_evt_1", dedupeKey: "dedupe_fb_1", status: "SENT" });
    const at = new Date().toISOString();
    await repository.recordWebhookEvent("workspace_a", { providerEventId: "fb_evt_1", eventType: "facebook.comment.created", receivedAt: at, payload: { pageId: "page_1", senderName: "Visitor" } });
    await repository.recordWebhookEvent("workspace_a", { providerEventId: "fb_evt_2", eventType: "facebook.comment.created", receivedAt: at, payload: { pageId: "page_2", senderName: "Visitor" } });

    expect(await repository.findMetaAccounts("FACEBOOK", "fb_user_1")).toEqual([{ accountId: "page_1", connected: true }]);
    await repository.deleteMetaAccountData("FACEBOOK", "page_1");

    expect((await repository.listFacebookPages("workspace_a")).map((page) => page.pageId)).toEqual(["page_2"]);
    expect(await repository.getAutomation("workspace_a", automation.id)).toBeNull();
    expect(await repository.hasExecution("workspace_a", "dedupe_fb_1")).toBe(false);
    const events = await repository.listRecentWebhookEvents("workspace_a", 10);
    expect(events.map((event) => event.providerEventId)).toEqual(["fb_evt_2"]);
  });

  it("expires non-terminal participants whose messaging window has closed, leaving terminal and still-open ones untouched", async () => {
    const repository = createMemoryRepository();
    const { record: closedWindow } = await repository.createParticipant({
      ...participantInput,
      state: "FOLLOW_REQUIRED",
      messagingWindowExpiresAt: "2026-08-20T00:00:00.000Z",
    });
    const { record: openWindow } = await repository.createParticipant({
      ...participantInput,
      sourceCommentId: "comment_2",
      state: "FOLLOW_REQUIRED",
      messagingWindowExpiresAt: "2026-08-22T00:00:00.000Z",
    });
    const { record: alreadyTerminal } = await repository.createParticipant({
      ...participantInput,
      sourceCommentId: "comment_3",
      state: "LINK_SENT",
      messagingWindowExpiresAt: "2026-08-20T00:00:00.000Z",
    });
    const { record: noWindowSet } = await repository.createParticipant({
      ...participantInput,
      sourceCommentId: "comment_4",
      state: "OPENING_SENT",
    });

    const count = await repository.expireStaleParticipants("2026-08-21T00:00:00.000Z", "Messaging window expired");

    expect(count).toBe(1);
    expect((await repository.getParticipant("workspace_a", "ig_123", closedWindow.id))?.state).toBe("EXPIRED");
    expect((await repository.getParticipant("workspace_a", "ig_123", closedWindow.id))?.finalDeliveryError).toBe("Messaging window expired");
    expect((await repository.getParticipant("workspace_a", "ig_123", openWindow.id))?.state).toBe("FOLLOW_REQUIRED");
    expect((await repository.getParticipant("workspace_a", "ig_123", alreadyTerminal.id))?.state).toBe("LINK_SENT");
    expect((await repository.getParticipant("workspace_a", "ig_123", noWindowSet.id))?.state).toBe("OPENING_SENT");
  });

  it("expires non-terminal participants with no explicit window 24h after creation", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-19T00:00:00.000Z"));
      const repository = createMemoryRepository();
      const { record: created } = await repository.createParticipant({
        ...participantInput,
        state: "OPENING_SENT",
      });

      // Still inside the 24h window from createdAt.
      await repository.expireStaleParticipants("2026-08-19T12:00:00.000Z", "Messaging window expired");
      expect((await repository.getParticipant("workspace_a", "ig_123", created.id))?.state).toBe("OPENING_SENT");

      // Past 24h from createdAt with no messagingWindowExpiresAt set.
      await repository.expireStaleParticipants("2026-08-20T00:00:01.000Z", "Messaging window expired");
      expect((await repository.getParticipant("workspace_a", "ig_123", created.id))?.state).toBe("EXPIRED");
    } finally {
      vi.useRealTimers();
    }
  });

  it("deletes only terminal participants updated before the cutoff, freeing the source-comment slot", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-01T00:00:00.000Z"));
      const repository = createMemoryRepository();
      const { record: oldTerminal } = await repository.createParticipant({
        ...participantInput,
        state: "LINK_SENT",
      });
      const { record: stillActive } = await repository.createParticipant({
        ...participantInput,
        sourceCommentId: "comment_3",
        state: "FOLLOW_REQUIRED",
      });

      const cutoff = "2026-08-15T00:00:00.000Z";
      vi.setSystemTime(new Date("2026-08-20T00:00:00.000Z"));
      const { record: recentTerminal } = await repository.createParticipant({
        ...participantInput,
        sourceCommentId: "comment_2",
        state: "EXPIRED",
      });

      const count = await repository.deleteStaleTerminalParticipants(cutoff);

      expect(count).toBe(1);
      expect(await repository.getParticipant("workspace_a", "ig_123", oldTerminal.id)).toBeNull();
      expect(await repository.getParticipant("workspace_a", "ig_123", recentTerminal.id)).toMatchObject({ state: "EXPIRED" });
      expect(await repository.getParticipant("workspace_a", "ig_123", stillActive.id)).toMatchObject({ state: "FOLLOW_REQUIRED" });

      const reCreated = await repository.createParticipant(participantInput);
      expect(reCreated.created).toBe(true);
      expect(reCreated.record.id).not.toBe(oldTerminal.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("derives broadcast counters from recipient delivery states", async () => {
    const repository = createMemoryRepository();
    const broadcast = await repository.createBroadcast("workspace_a", {
      name: "News",
      text: "Hello",
      segment: "all_contacts",
      total: 6,
    });
    const deliveries = ["sent", "failed", "skipped", "pending", "unknown", "retryable"].map((recipient) => ({
      deliveryKey: `broadcast:${broadcast.id}:ig_1:${recipient}`,
      workspaceId: "workspace_a",
      broadcastId: broadcast.id,
      instagramAccountId: "ig_1",
      recipientId: recipient,
      kind: "BROADCAST_RECIPIENT" as const,
      payload: { type: "text", text: "Hello" },
    }));
    for (const delivery of deliveries) await repository.ensureOutboundDelivery(delivery);

    await repository.claimOutboundDelivery(deliveries[0].deliveryKey, "sent_owner", "2026-08-23T10:05:00.000Z");
    await repository.completeOutboundDelivery(deliveries[0].deliveryKey, "sent_owner", "provider_1", "2026-08-23T10:01:00.000Z");
    await repository.claimOutboundDelivery(deliveries[1].deliveryKey, "failed_owner", "2026-08-23T10:05:00.000Z");
    await repository.failOutboundDelivery(deliveries[1].deliveryKey, "failed_owner", "rejected", false, "PROVIDER_REJECTED");
    await repository.claimOutboundDelivery(deliveries[2].deliveryKey, "skipped_owner", "2026-08-23T10:05:00.000Z");
    await repository.failOutboundDelivery(deliveries[2].deliveryKey, "skipped_owner", "suppressed", false, "SUPPRESSED");
    await repository.claimOutboundDelivery(deliveries[4].deliveryKey, "unknown_owner", "2026-08-23T10:05:00.000Z");
    await repository.markOutboundDeliveryUnknown(deliveries[4].deliveryKey, "unknown_owner", "network dropped");
    await repository.claimOutboundDelivery(deliveries[5].deliveryKey, "retryable_owner", "2026-08-23T10:05:00.000Z");
    await repository.failOutboundDelivery(deliveries[5].deliveryKey, "retryable_owner", "rate limited", true, "RETRYABLE_REJECTION");

    await expect(repository.reconcileBroadcastCounters("workspace_a", broadcast.id))
      .resolves.toEqual({ total: 6, sent: 1, failed: 3, skipped: 1, pending: 1 });
    expect(await repository.getBroadcast("workspace_a", broadcast.id)).toMatchObject({
      status: "RUNNING",
      total: 6,
      sent: 1,
      failed: 3,
      skipped: 1,
    });
  });
});

describe("memory repository onboarding", () => {
  it("has no row until the first save, then creates one as a new workspace", async () => {
    const repository = createMemoryRepository();
    expect(await repository.getWorkspaceOnboarding("workspace_a")).toBeNull();
    const saved = await repository.saveWorkspaceOnboarding("workspace_a", { step: 3, answers: { accountType: "brand" } });
    expect(saved).toMatchObject({ workspaceId: "workspace_a", step: 3, answers: { accountType: "brand" }, existingWorkspace: false });
    expect(await repository.getWorkspaceOnboarding("workspace_a")).toEqual(saved);
  });

  it("applies a patch without touching other fields, and null clears a timestamp", async () => {
    const repository = createMemoryRepository();
    await repository.saveWorkspaceOnboarding("workspace_a", { answers: { goals: ["sell"] }, skippedAt: "2026-10-12T00:00:00.000Z" });
    const next = await repository.saveWorkspaceOnboarding("workspace_a", { completedAt: "2026-10-12T01:00:00.000Z", skippedAt: null, step: 9 });
    expect(next.answers).toEqual({ goals: ["sell"] });
    expect(next.completedAt).toBe("2026-10-12T01:00:00.000Z");
    expect(next).not.toHaveProperty("skippedAt");
  });

  it("keeps workspaces apart", async () => {
    const repository = createMemoryRepository();
    await repository.saveWorkspaceOnboarding("workspace_a", { step: 5 });
    expect(await repository.getWorkspaceOnboarding("workspace_b")).toBeNull();
  });

  it("returns copies, so callers cannot mutate stored answers", async () => {
    const repository = createMemoryRepository();
    const saved = await repository.saveWorkspaceOnboarding("workspace_a", { answers: { goals: ["sell"] } });
    (saved.answers.goals as string[]).push("faq");
    expect((await repository.getWorkspaceOnboarding("workspace_a"))?.answers).toEqual({ goals: ["sell"] });
  });

  it("stores each person's name and focus by workspace and case-insensitive email", async () => {
    const repository = createMemoryRepository();
    await repository.saveMemberOnboarding("workspace_a", "Arjun@Team.test", { displayName: "Arjun", focus: "inbox", step: 2 });
    expect(await repository.getMemberOnboarding("workspace_a", "arjun@team.test")).toMatchObject({ email: "arjun@team.test", displayName: "Arjun", focus: "inbox", step: 2, existingMember: false });
    expect(await repository.getMemberOnboarding("workspace_b", "arjun@team.test")).toBeNull();
    const cleared = await repository.saveMemberOnboarding("workspace_a", "ARJUN@team.test", { displayName: null });
    expect(cleared).not.toHaveProperty("displayName");
    expect(cleared.focus).toBe("inbox");
  });
});
