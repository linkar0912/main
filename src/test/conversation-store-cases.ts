import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { FlowDefinition } from "@/src/lib/automation/types";
import type { AutomationRepository, OutboundDeliveryKind, RecordInboundEventInput, RecordSentMessageInput } from "@/src/lib/repository";

/**
 * What both stores must do with the messages of an account. Run by
 * conversation-store.test.ts on the memory store and by
 * conversation-store.postgres.test.ts on a real database, so the two cannot
 * drift apart.
 */
export function describeConversationStore(name: string, open: () => AutomationRepository) {
  describe(name, () => {
    let repository: AutomationRepository;
    let workspaceId = "";
    let account = "";

    beforeEach(async () => {
      repository = open();
      workspaceId = `workspace_${randomUUID()}`;
      account = `ig_${randomUUID()}`;
      await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
      await connect("CONNECTED");
    });

    const connect = (status: "CONNECTED" | "EXPIRED" | "DISCONNECTED") => repository.upsertConnection({
      workspaceId, igUserId: account, username: "studio", accessTokenEncrypted: "sealed", status,
    });
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 6, minute)).toISOString();
    const message = (id: string, minute: number, text = "Hello"): RecordInboundEventInput => ({
      instagramAccountId: account,
      providerEventId: id,
      eventType: "message.received",
      receivedAt: at(minute),
      payload: { accountId: account, recipientId: "person", text, replayVersion: 1, timestamp: Date.parse(at(minute)) },
      contact: { igScopedUserId: "person", seenAt: at(minute) },
    });
    const inbox = async () => (await repository.listInboxContacts(workspaceId, { limit: 10, sort: "newest", now: at(60) })).rows;
    const events = async () => (await repository.listRecentWebhookEvents(workspaceId, 20)).map((event) => event.providerEventId).sort();
    const received = async () => (await repository.listInboundEventsForRecipient(workspaceId, account, "person", { limit: 10 })).records;
    const outgoing = async () => (await repository.listOutboundDeliveriesForRecipientPage(workspaceId, account, "person", { limit: 10 })).records;
    /** Delivery keys are unique across workspaces. */
    const reply = (id: string, minute: number, extra: Partial<RecordSentMessageInput> = {}): RecordSentMessageInput => ({
      deliveryKey: `${account}:${id}`, workspaceId, instagramAccountId: account, recipientId: "person",
      kind: "MANUAL_INBOX", payload: { type: "text", text: "Yes, in blue" }, providerMessageId: id, sentAt: at(minute), ...extra,
    });

    describe("a message that comes in", () => {
      it("is stored with the person who wrote it, who is in the inbox at once", async () => {
        const stored = await repository.recordInboundEvent(message("mid_1", 0, "Is this in stock?"));

        expect(stored).toMatchObject({ workspaceId, unsent: false, contact: { created: true, record: { igScopedUserId: "person", createdAt: at(0), lastSeenAt: at(0) } } });
        expect(await inbox()).toMatchObject([{ preview: "Is this in stock?", latestInboundAt: at(0), unread: true, lastMessageDirection: "INBOUND" }]);
      });

      it("changes nothing when it comes in twice, and keeps the first and the last time a person wrote", async () => {
        await repository.recordInboundEvent(message("mid_2", 10, "Second"));
        const again = await repository.recordInboundEvent(message("mid_2", 10, "Changed"));
        const older = await repository.recordInboundEvent(message("mid_1", 5, "First"));

        expect(again?.contact?.created).toBe(false);
        expect(older?.contact).toMatchObject({ created: false, record: { createdAt: at(5), lastSeenAt: at(10) } });
        expect(await events()).toEqual(["mid_1", "mid_2"]);
        expect(await inbox()).toMatchObject([{ preview: "Second", latestInboundAt: at(10) }]);
      });

      it("opens a conversation somebody had closed", async () => {
        const { contact } = (await repository.recordInboundEvent(message("mid_1", 0)))!;
        const closed = await repository.updateInboxState(workspaceId, contact!.record.id, { action: "set_status", status: "CLOSED" });
        expect(closed?.inboxStatus).toBe("CLOSED");

        const stored = await repository.recordInboundEvent(message("mid_2", 1));

        expect(stored?.contact?.record.inboxStatus).toBe("OPEN");
      });

      it("is stored while the account waits to be connected again, and not once it is disconnected", async () => {
        await connect("EXPIRED");
        expect(await repository.recordInboundEvent(message("mid_1", 0))).toMatchObject({ workspaceId });
        expect(await inbox()).toHaveLength(1);

        await connect("DISCONNECTED");
        expect(await repository.recordInboundEvent(message("mid_2", 1))).toBeNull();
        expect(await repository.recordInboundEvent({ ...message("mid_3", 2), instagramAccountId: `ig_${randomUUID()}` })).toBeNull();
        expect(await events()).toEqual(["mid_1"]);
      });

      it("is not stored for a workspace that is switched off", async () => {
        await repository.setWorkspaceLifecycle(workspaceId, { status: "SUSPENDED", reason: "test", actorUserId: "user", at: at(0) });

        expect(await repository.recordInboundEvent(message("mid_1", 1))).toBeNull();
        expect(await events()).toEqual([]);
      });

      it("makes nobody a contact for a comment", async () => {
        const { contact: _person, ...comment } = message("comment_1", 0);
        const stored = await repository.recordInboundEvent({ ...comment, eventType: "comment.created", payload: { ...comment.payload, senderUsername: "asha" } });

        expect(stored).toEqual({ workspaceId, unsent: false });
        expect(await events()).toEqual(["comment_1"]);
        expect(await repository.getContact(workspaceId, account, "person")).toBeNull();
        // Their handle is known as soon as they write.
        await repository.recordInboundEvent(message("mid_1", 1));
        expect(await repository.getContact(workspaceId, account, "person")).toMatchObject({ instagramUsername: "asha" });
      });
    });

    describe("a message that went out without the delivery queue", () => {
      it("stands in the conversation at the time it was sent, once, and the person no longer waits", async () => {
        await repository.recordInboundEvent(message("mid_1", 0, "Is this in stock?"));

        expect(await repository.recordSentMessage(reply("mid_2", 5))).toBe(true);
        expect(await repository.recordSentMessage(reply("mid_2", 9))).toBe(false);

        expect(await outgoing()).toMatchObject([{
          kind: "MANUAL_INBOX", state: "SENT", payload: { text: "Yes, in blue" }, providerMessageId: "mid_2", createdAt: at(5), sentAt: at(5),
        }]);
        expect(await inbox()).toMatchObject([{ unread: false, lastMessageDirection: "OUTBOUND", preview: "Is this in stock?" }]);
      });

      it("leaves what the person wrote after it unread", async () => {
        await repository.recordInboundEvent(message("mid_1", 0));
        await repository.recordInboundEvent(message("mid_3", 6, "And in red?"));

        await repository.recordSentMessage(reply("mid_2", 5));

        expect(await inbox()).toMatchObject([{ unread: true, lastMessageDirection: "INBOUND" }]);
      });

      it("marks nothing as read when it was Linkar's own", async () => {
        await repository.recordInboundEvent(message("mid_1", 0));

        await repository.recordSentMessage(reply("mid_2", 5, { kind: "CAMPAIGN_ACTION" }));

        expect(await inbox()).toMatchObject([{ unread: true, lastMessageDirection: "OUTBOUND" }]);
      });

      describe("and who it leaves waiting", () => {
        type Trigger = Extract<FlowDefinition, { version: 1 }>["trigger"];
        const flow = (trigger: Trigger, conditions: Extract<FlowDefinition, { version: 1 }>["conditions"] = []): FlowDefinition =>
          ({ version: 1, trigger, conditions, actions: [{ type: "send_text", text: "Hi" }] });
        const KEYWORD: Trigger = { type: "message", match: "keyword", keywords: ["price"] };
        const EVERY_MESSAGE: Trigger = { type: "message", match: "any", keywords: [] };
        /** Who spoke last after a question at minute 0 and these messages, one a minute. */
        async function afterwards(...sent: { kind: OutboundDeliveryKind; definition?: FlowDefinition; key?: string }[]) {
          await repository.recordInboundEvent(message(randomUUID(), 0, "Do you have this in red? I want to order 3"));
          for (const [index, { kind, definition, key }] of sent.entries()) {
            const automation = definition && await repository.createAutomation(workspaceId, { name: "Reply", definition, instagramAccountId: account });
            const id = randomUUID();
            await repository.recordSentMessage(reply(id, index + 1, { kind, automationId: automation?.id, ...(key ? { deliveryKey: `${account}:${id}${key}` } : {}) }));
          }
          return (await inbox())[0]!.lastMessageDirection;
        }

        it.each([
          ["a default reply that answers every message", { kind: "CLASSIC_ACTION", definition: flow(EVERY_MESSAGE) }],
          ["the form of one", { kind: "EMAIL_CAPTURE", definition: flow(EVERY_MESSAGE) }],
          ["an answer to every story reply", { kind: "CLASSIC_ACTION", definition: flow({ type: "story_reply", match: "any", keywords: [] }) }],
          ["a welcome", { kind: "CLASSIC_ACTION", definition: flow({ type: "first_contact" }) }],
          ["the answer to a comment", { kind: "CLASSIC_ACTION", definition: flow({ type: "comment", match: "any", keywords: [], mediaIds: [] }) }],
          ["a campaign's answer to a comment", { kind: "CAMPAIGN_ACTION", key: ":action:opening_reply" }],
          ["a broadcast", { kind: "BROADCAST_RECIPIENT" }],
          ["a sequence step", { kind: "SEQUENCE_STEP" }],
          ["a reminder", { kind: "FLOW_FOLLOWUP", definition: flow(KEYWORD) }],
        ] as const)("%s is no answer to their question", async (_what, sent) => {
          expect(await afterwards(sent)).toBe("INBOUND");
        });

        it.each([
          ["a teammate's reply", { kind: "MANUAL_INBOX" }],
          ["an automation for their words", { kind: "CLASSIC_ACTION", definition: flow(KEYWORD) }],
          ["one that looks for words another way", { kind: "CLASSIC_ACTION", definition: flow(EVERY_MESSAGE, [{ type: "contains_keyword", keywords: ["red"] }]) }],
          ["the next question of its form", { kind: "EMAIL_CAPTURE", definition: flow(KEYWORD) }],
          ["a campaign's answer to a tap", { kind: "CAMPAIGN_ACTION", key: ":action:final_delivery" }],
          ["Linkar's answer to a STOP", { kind: "CLASSIC_ACTION" }],
        ] as const)("%s is one", async (_what, sent) => {
          expect(await afterwards(sent)).toBe("OUTBOUND");
        });

        it("counts an answer whatever else went out around it", async () => {
          expect(await afterwards({ kind: "CLASSIC_ACTION", definition: flow(EVERY_MESSAGE) }, { kind: "MANUAL_INBOX" }, { kind: "BROADCAST_RECIPIENT" })).toBe("OUTBOUND");
          await repository.recordInboundEvent(message("mid_again", 10, "And in blue?"));
          expect((await inbox())[0]!.lastMessageDirection).toBe("INBOUND");
          await repository.recordSentMessage(reply("mid_broadcast", 11, { kind: "BROADCAST_RECIPIENT" }));
          expect((await inbox())[0]!.lastMessageDirection).toBe("INBOUND");
        });
      });

      it("confirms a reply Instagram had not answered for", async () => {
        await repository.recordInboundEvent(message("mid_1", 0));
        const { providerMessageId: _id, sentAt: _sentAt, ...unanswered } = reply("mid_2", 5);
        const { createdAt } = await repository.ensureOutboundDelivery(unanswered);
        await repository.claimOutboundDelivery(unanswered.deliveryKey, "worker", at(6));
        await repository.markOutboundDeliveryUnknown(unanswered.deliveryKey, "worker", "Request timed out");

        expect(await repository.recordSentMessage(reply("mid_2", 5))).toBe(true);

        const [confirmed] = await outgoing();
        expect(confirmed).toMatchObject({ state: "SENT", providerMessageId: "mid_2", createdAt, sentAt: at(5) });
        expect(confirmed.lastError).toBeUndefined();
        expect(await inbox()).toMatchObject([{ lastMessageDirection: "OUTBOUND" }]);
      });

      it("uses none of the plan's messages", async () => {
        await repository.recordSentMessage(reply("mid_2", 5));

        const { providerMessageId: _id, sentAt: _sentAt, ...next } = reply("mid_3", 6);
        const prepared = await repository.prepareOutboundDelivery({ ...next, owner: "worker", leaseUntil: at(7), periodStart: "2026-12-01", monthlyLimit: 1 });
        expect(prepared.status).toBe("CLAIMED");
      });
    });

    it("puts a message that answered a comment into the conversation once Instagram says whose it is", async () => {
      const { providerMessageId: _id, sentAt: _sentAt, recipientId: _person, ...opening } = reply("opening", 1, { kind: "CAMPAIGN_ACTION" });
      const { providerMessageId: _other, sentAt: _at, ...addressed } = reply("addressed", 2, { recipientId: "somebody" });
      for (const input of [opening, addressed]) {
        await repository.ensureOutboundDelivery(input);
        await repository.claimOutboundDelivery(input.deliveryKey, "worker", at(9));
        await repository.completeOutboundDelivery(input.deliveryKey, "worker", `mid_${input.deliveryKey}`, at(3), "person");
      }

      expect((await outgoing()).map(({ deliveryKey }) => deliveryKey)).toEqual([opening.deliveryKey]);
    });

    describe("a message that is taken back", () => {
      const takeBack = (messageId: string, minute: number, byAccount = false) =>
        repository.forgetMessage({ accountId: account, messageId, personId: "person", byAccount, timestamp: Date.parse(at(minute)) });

      it("loses its text everywhere, and nothing of it can be run again", async () => {
        await repository.recordInboundEvent(message("mid_1", 0, "Hello"));
        const card = message("mid_2", 1, "My card is 4111 1111 1111 1111");
        await repository.recordInboundEvent({ ...card, payload: { ...card.payload, attachmentType: "image", attachmentUrl: "https://cdn.example.test/card.jpg" } });

        await takeBack("mid_2", 3);
        await takeBack("mid_2", 3);

        const stored = await received();
        expect(stored.map(({ payload }) => payload)).toMatchObject([
          { accountId: account, recipientId: "person", text: "Message deleted", unsent: true },
          { text: "Hello" },
        ]);
        expect(stored[0].payload).not.toHaveProperty("replayVersion");
        expect(JSON.stringify(stored)).not.toMatch(/4111|card/);
        expect(await inbox()).toMatchObject([{ preview: "Message deleted", latestInboundAt: at(1) }]);
      });

      it("leaves the list alone when they wrote again since", async () => {
        await repository.recordInboundEvent(message("mid_1", 0, "Wrong chat"));
        await repository.recordInboundEvent(message("mid_2", 1, "Is this in stock?"));

        await takeBack("mid_1", 3);

        expect(await inbox()).toMatchObject([{ preview: "Is this in stock?", latestInboundAt: at(1) }]);
      });

      it("stays away when word of it comes before the message itself", async () => {
        await takeBack("mid_1", 3);
        const late = await repository.recordInboundEvent(message("mid_1", 0, "Wrong chat"));

        expect(late).toMatchObject({ unsent: true, contact: { created: true } });
        expect(await received()).toMatchObject([{ payload: { text: "Message deleted" } }]);
        expect(await inbox()).toMatchObject([{ preview: "Message deleted" }]);
      });

      it("loses its text when the team took it back, and does not look like the person wrote", async () => {
        await repository.recordInboundEvent(message("mid_1", 0));
        await repository.recordSentMessage(reply("mid_2", 5));

        await takeBack("mid_2", 6, true);

        expect(await outgoing()).toMatchObject([{ state: "SENT", payload: { text: "Message deleted" } }]);
        expect(JSON.stringify(await outgoing())).not.toContain("in blue");
        expect(await events()).toEqual(["mid_1"]);
      });

      it("loses its text while the account waits to be connected again, or the workspace is switched off", async () => {
        await repository.recordInboundEvent(message("mid_1", 0, "Wrong chat"));
        await connect("EXPIRED");
        await repository.setWorkspaceLifecycle(workspaceId, { status: "SUSPENDED", reason: "test", actorUserId: "user", at: at(1) });

        await takeBack("mid_1", 3);

        expect(await received()).toMatchObject([{ payload: { text: "Message deleted" } }]);
      });

      it("does not bring an old chat back when Linkar never had the message", async () => {
        await repository.recordInboundEvent(message("mid_1", 5, "Thanks"));

        await takeBack("mid_from_before_linkar", 9);

        expect(await inbox()).toMatchObject([{ preview: "Thanks", latestInboundAt: at(5) }]);
        expect((await received())[0].receivedAt).toBe(at(5));
      });

      it("is no trouble for an account nobody has", async () => {
        await expect(repository.forgetMessage({ accountId: `ig_${randomUUID()}`, messageId: "mid_1", personId: "person", byAccount: false, timestamp: 0 })).resolves.toBeUndefined();
      });
    });

    it("knows whose conversations an account's are, also while it waits to be connected again", async () => {
      expect(await repository.findConversationWorkspace(account)).toBe(workspaceId);
      await connect("EXPIRED");
      expect(await repository.findConversationWorkspace(account)).toBe(workspaceId);
      await repository.setWorkspaceLifecycle(workspaceId, { status: "SUSPENDED", reason: "test", actorUserId: "user", at: at(0) });
      expect(await repository.findConversationWorkspace(account)).toBeNull();
      expect(await repository.findConversationWorkspace(`ig_${randomUUID()}`)).toBeNull();
    });
  });
}
