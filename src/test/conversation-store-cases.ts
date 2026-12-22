import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { AutomationRepository, RecordInboundEventInput } from "@/src/lib/repository";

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
  });
}
