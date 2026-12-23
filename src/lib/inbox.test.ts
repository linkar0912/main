import { describe, expect, it } from "vitest";
import type { AutomationContactRecord, OutboundDeliveryRecord, WebhookEventRecord } from "./repository";
import { buildConversation, buildInboxContacts, describeInboundWithoutText, presentInboxText } from "./inbox";
import { createInteractionPayload } from "./automation/postback";

const contact: AutomationContactRecord = {
  id: "contact_1",
  workspaceId: "workspace_1",
  instagramAccountId: "ig_1",
  igScopedUserId: "person_1",
  state: "NONE",
  attempts: 0,
  tags: [],
  score: 0,
  leadStatus: "NEW",
  inboxStatus: "OPEN",
  inboxFavorite: false,
  lastSeenAt: "2026-09-03T10:00:00.000Z",
  createdAt: "2026-08-01T10:00:00.000Z",
  updatedAt: "2026-09-03T10:00:00.000Z",
};

const inbound: WebhookEventRecord = {
  id: "event_1",
  providerEventId: "message_1",
  eventType: "message.received",
  receivedAt: "2026-09-03T10:00:00.000Z",
  payload: { accountId: "ig_1", recipientId: "person_1", text: "Can you help?" },
};

describe("inbox projections", () => {
  it("shows readable labels for signed interaction payloads in old conversations", () => {
    const payload = createInteractionPayload({ participantId: "participant_1", action: "recheck" }, "test-secret");
    expect(presentInboxText(payload)).toBe("Checked follow status");
    expect(buildConversation(contact, [], [{ ...inbound, payload: { ...inbound.payload, text: payload } }])[0].text).toBe("Checked follow status");
    expect(presentInboxText("A normal message. With punctuation")).toBe("A normal message. With punctuation");
  });
  it("describes text-less messages by what was sent instead of a generic label", () => {
    const photo = { ...inbound, id: "event_photo", payload: { accountId: "ig_1", recipientId: "person_1", text: "", attachmentType: "image", attachmentUrl: "https://lookaside.fbsbx.com/x" } };
    const legacy = { ...inbound, id: "event_legacy", receivedAt: "2026-09-03T10:01:00.000Z", payload: { accountId: "ig_1", recipientId: "person_1", text: "" } };
    const button = { ...inbound, id: "event_button", eventType: "postback.received", receivedAt: "2026-09-03T10:02:00.000Z", payload: { accountId: "ig_1", recipientId: "person_1", text: "" } };

    const conversation = buildConversation(contact, [], [photo, legacy, button]);

    expect(conversation.map((message) => message.text)).toEqual(["Sent a photo", "Sent an attachment", "Tapped a button"]);
    expect(conversation[0].attachment).toEqual({ type: "image", label: "Sent a photo", url: "https://lookaside.fbsbx.com/x" });
    expect(conversation[1].attachment).toBeUndefined();
    expect(describeInboundWithoutText("message.received", "ig_reel")).toBe("Shared a reel");
    expect(describeInboundWithoutText("message.received", "something_new")).toBe("Sent an attachment");
  });

  it("keeps every contact visible even when only one has a recent message", () => {
    const untouched = { ...contact, id: "contact_2", igScopedUserId: "person_2", lastSeenAt: "2026-08-15T10:00:00.000Z" };

    const result = buildInboxContacts([untouched, contact], [inbound], new Map([["ig_1:person_1", "aanya"]]), Date.parse("2026-09-03T11:00:00.000Z"));

    expect(result.map((item) => item.id)).toEqual(["contact_1", "contact_2"]);
    expect(result[0]).toMatchObject({ username: "aanya", preview: "Can you help?", canMessage: true });
    expect(result[1]).toMatchObject({ preview: "No messages yet", canMessage: false });
  });

  it("builds an ordered chat from inbound webhooks and persisted outbound deliveries", () => {
    const outbound: OutboundDeliveryRecord = {
      id: "delivery_1",
      deliveryKey: "manual:1",
      workspaceId: "workspace_1",
      kind: "MANUAL_INBOX",
      recipientId: "person_1",
      instagramAccountId: "ig_1",
      payload: { type: "text", text: "Absolutely - what do you need?" },
      state: "SENT",
      retryable: false,
      attemptCount: 1,
      createdAt: "2026-09-03T10:01:00.000Z",
      updatedAt: "2026-09-03T10:01:01.000Z",
      sentAt: "2026-09-03T10:01:01.000Z",
    };

    expect(buildConversation(contact, [outbound], [inbound])).toEqual([
      expect.objectContaining({ id: "event_1", direction: "inbound", text: "Can you help?" }),
      expect.objectContaining({ id: "delivery_1", direction: "outbound", text: "Absolutely - what do you need?", status: "sent" }),
    ]);
  });

  it("shows a picture as a picture, whoever sent it", () => {
    const sent = (id: string, minute: number, payload: Record<string, unknown>): OutboundDeliveryRecord => ({
      id, deliveryKey: id, workspaceId: "workspace_1", kind: "CLASSIC_ACTION", recipientId: "person_1", instagramAccountId: "ig_1",
      payload, state: "SENT", retryable: false, attemptCount: 1, createdAt: `2026-09-03T10:0${minute}:00.000Z`, updatedAt: `2026-09-03T10:0${minute}:00.000Z`,
    });

    const conversation = buildConversation(contact, [
      sent("automation", 1, { type: "send_image", recipientId: "person_1", imageUrl: "https://cdn.example.com/menu.jpg" }),
      sent("app", 2, { type: "text", source: "instagram_app", attachmentType: "audio", attachmentUrl: "https://lookaside.fbsbx.com/a" }),
      sent("caption", 3, { type: "text", source: "instagram_app", text: "This one", attachmentType: "image" }),
      sent("not_a_message", 4, { commentId: "comment_1" }),
    ], []);

    expect(conversation.map(({ id, text, attachment }) => [id, text, attachment])).toEqual([
      ["automation", "Sent a photo", { type: "image", label: "Sent a photo" }],
      ["app", "Sent a voice message", { type: "audio", label: "Sent a voice message", url: "https://lookaside.fbsbx.com/a" }],
      ["caption", "This one", { type: "image", label: "Sent a photo" }],
    ]);
  });

  it("leaves out messages that were called off, and tells Linkar's own from a teammate's", () => {
    const row = (id: string, minute: number, fields: Partial<OutboundDeliveryRecord>): OutboundDeliveryRecord => ({
      id, deliveryKey: id, workspaceId: "workspace_1", kind: "BROADCAST_RECIPIENT", recipientId: "person_1", instagramAccountId: "ig_1", payload: { type: "text", text: id },
      state: "SENT", retryable: false, attemptCount: 1, createdAt: `2026-09-03T10:0${minute}:00.000Z`, updatedAt: `2026-09-03T10:0${minute}:00.000Z`, ...fields,
    });

    const conversation = buildConversation(contact, [
      row("cancelled broadcast", 1, { state: "CANCELLED" }),
      row("reminder they no longer needed", 2, { kind: "FLOW_FOLLOWUP", state: "FAILED", resultCode: "SUPPRESSED", lastError: "They replied, so the reminder was not needed" }),
      row("came too late", 3, { state: "FAILED", resultCode: "WINDOW_CLOSED", lastError: "The 24-hour window has closed" }),
      row("refused", 4, { state: "FAILED", resultCode: "PROVIDER_REJECTED", lastError: "Refused" }),
      row("waiting for its turn", 5, { state: "PENDING" }),
      row("by a teammate", 6, { kind: "MANUAL_INBOX" }),
      row("by a teammate, refused", 7, { kind: "MANUAL_INBOX", state: "FAILED", resultCode: "SUPPRESSED", lastError: "They replied" }),
    ], [inbound]);

    expect(conversation.map(({ text, status, automatic }) => [text, status, automatic])).toEqual([
      ["Can you help?", "received", undefined],
      ["came too late", "failed", true],
      ["refused", "failed", true],
      ["waiting for its turn", "sending", true],
      ["by a teammate", "sent", undefined],
      ["by a teammate, refused", "failed", undefined],
    ]);
  });

  it("does not treat comments as opening the Instagram messaging window", () => {
    const comment = { ...inbound, id: "event_2", eventType: "comment.created", receivedAt: "2026-09-03T10:30:00.000Z" };
    const result = buildInboxContacts([contact], [comment], new Map(), Date.parse("2026-09-03T11:00:00.000Z"));

    expect(result[0]).toMatchObject({ canMessage: false, preview: "No messages yet" });
  });
});
