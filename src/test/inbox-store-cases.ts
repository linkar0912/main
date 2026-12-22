import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AutomationRunnerClient } from "@/src/lib/automation/runner";
import type { AutomationRepository, InboxContactQuery } from "@/src/lib/repository";
import { sealSecret } from "@/src/lib/security/secrets";

/**
 * What both stores must do for the inbox. Run by inbox-store.test.ts on the
 * memory store and by inbox-store.postgres.test.ts on a real database.
 */
export function describeInboxStore(name: string, open: () => AutomationRepository) {
  describe(name, () => {
    let repository: AutomationRepository;
    let workspaceId = "";

    beforeEach(async () => {
      repository = open();
      workspaceId = `workspace_${randomUUID()}`;
      await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    });

    /** Someone who wrote `text` to `account`; answers their contact id. */
    async function writes(person: string, text: string, { username, account = "ig_1", at = "2026-12-22T10:00:00.000Z" }: { username?: string; account?: string; at?: string } = {}) {
      const { record } = await repository.touchContact(workspaceId, account, person, at);
      await repository.recordWebhookEvent(workspaceId, {
        providerEventId: randomUUID(), eventType: "message.received", receivedAt: at,
        payload: { accountId: account, recipientId: person, text, ...(username ? { senderUsername: username } : {}) },
      });
      return record.id;
    }
    async function find(query: Partial<InboxContactQuery>): Promise<string[]> {
      const page = await repository.listInboxContacts(workspaceId, { limit: 20, sort: "newest", now: "2026-12-22T12:00:00.000Z", ...query });
      return page.rows.map((row) => row.record.igScopedUserId);
    }

    it("finds a chat by the name on screen, the email, a label or the latest message", async () => {
      const asha = await writes("1789001", "Is the blue kurta back?", { username: "asha.verma", at: "2026-12-22T10:00:00.000Z" });
      await writes("1789002", "Thanks", { username: "ravi_k", at: "2026-12-22T09:00:00.000Z" });
      await repository.captureContactEmail(workspaceId, "ig_1", "1789001", "asha@shop.example", "2026-12-22T10:01:00.000Z");
      await repository.updateContactProfile(workspaceId, asha, { tags: { add: ["wholesale"], remove: [] } });

      for (const query of ["asha.verma", "@asha.verma", " @ASHA ", "shop.example", "wholesale", "blue kurta", "1789001"]) {
        expect([query, await find({ query })]).toEqual([query, ["1789001"]]);
      }
      expect(await find({ query: "nobody" })).toEqual([]);
      // Only an "@" is not a search yet.
      expect(await find({ query: "@" })).toEqual(["1789001", "1789002"]);
    });

    it("treats % and _ in a search as the characters they are", async () => {
      await writes("p1", "20% off?", { username: "a_b" });
      await writes("p2", "Hello", { username: "axb" });
      expect(await find({ query: "%" })).toEqual(["p1"]);
      expect(await find({ query: "a_b" })).toEqual(["p1"]);
      expect(await find({ query: "\\" })).toEqual([]);
    });

    it("keeps the accounts apart, also with paging and another filter", async () => {
      for (let index = 0; index < 5; index += 1) {
        await writes(`p${index}`, `hello ${index}`, { account: index % 2 ? "ig_shop" : "ig_cafe", at: `2026-12-22T10:0${index}:00.000Z` });
      }
      expect(await find({ accountId: "ig_cafe" })).toEqual(["p4", "p2", "p0"]);
      expect(await find({ accountId: "ig_shop", query: "hello" })).toEqual(["p3", "p1"]);
      expect(await find({ accountId: "ig_other" })).toEqual([]);
      const first = await repository.listInboxContacts(workspaceId, { limit: 2, sort: "newest", now: "2026-12-22T12:00:00.000Z", accountId: "ig_cafe" });
      expect(first.nextCursor).toBeDefined();
      expect(await find({ accountId: "ig_cafe", cursor: first.nextCursor })).toEqual(["p0"]);
    });

    it("reads one person's row, also before they have written", async () => {
      const wrote = await writes("p1", "Hello", { username: "asha" });
      const silent = (await repository.touchContact(workspaceId, "ig_1", "p2", "2026-12-22T10:00:00.000Z")).record.id;
      const row = async (contactId: string, workspace = workspaceId) =>
        (await repository.listInboxContacts(workspace, { limit: 1, sort: "newest", now: "2026-12-22T12:00:00.000Z", contactId })).rows[0];

      expect(await row(wrote)).toMatchObject({ record: { id: wrote, instagramUsername: "asha" }, preview: "Hello", unread: true, lastMessageDirection: "INBOUND" });
      expect(await row(silent)).toMatchObject({ record: { id: silent }, preview: "No messages yet", unread: false });
      expect(await row(wrote, "workspace_other")).toBeUndefined();
      expect(await find({})).toEqual(["p1"]);
    });

    it("opens only a refused reply for another try", async () => {
      const key = (name: string) => `manual-inbox:${workspaceId}:contact:${name}`;
      const start = async (deliveryKey: string, kind: "MANUAL_INBOX" | "CLASSIC_ACTION" = "MANUAL_INBOX") => {
        await repository.ensureOutboundDelivery({ deliveryKey, workspaceId, kind, recipientId: "p1", instagramAccountId: "ig_1", payload: { type: "text", text: "Hi" } });
        await repository.claimOutboundDelivery(deliveryKey, "owner", "2026-12-22T10:00:30.000Z");
      };
      for (const name of ["refused", "sent", "unknown", "sending"]) await start(key(name));
      await start(key("automatic"), "CLASSIC_ACTION");
      await repository.failOutboundDelivery(key("refused"), "owner", "The Instagram connection expired.", false, "PROVIDER_REJECTED");
      await repository.failOutboundDelivery(key("automatic"), "owner", "No", false, "PROVIDER_REJECTED");
      await repository.completeOutboundDelivery(key("sent"), "owner", "mid_1", "2026-12-22T10:00:01.000Z");
      await repository.markOutboundDeliveryUnknown(key("unknown"), "owner", "no answer");

      expect((await repository.claimOutboundDelivery(key("refused"), "owner", "2026-12-22T10:10:00.000Z")).claimed).toBe(false);
      for (const name of ["sent", "unknown", "sending", "automatic", "missing"]) {
        expect([name, await repository.reopenRefusedReply(key(name), "2026-12-22T10:05:00.000Z")]).toEqual([name, false]);
      }
      expect(await repository.reopenRefusedReply(key("refused"), "2026-12-22T10:05:00.000Z")).toBe(true);
      const again = await repository.claimOutboundDelivery(key("refused"), "owner", "2026-12-22T10:10:00.000Z");
      // Written now, so it stands below what was said in between.
      expect(again).toMatchObject({ claimed: true, record: { createdAt: "2026-12-22T10:05:00.000Z", attemptCount: 2 } });
      expect(await repository.reopenRefusedReply(key("refused"), "2026-12-22T10:06:00.000Z")).toBe(false);
    });

    it("lets back in only the person whose START is newer than their STOP", async () => {
      const contactId = await writes("p1", "Hello");
      const other = await writes("p2", "Hello");
      const stopped = "2026-12-22T10:00:00.000Z";
      for (const person of ["p1", "p2"]) {
        await repository.suppressContact(workspaceId, "ig_1", person, stopped);
        await repository.recordMessagingOptOut({ workspaceId, instagramAccountId: "ig_1", igScopedUserId: person, source: "stop", optedOutAt: stopped });
      }
      await repository.updateContactProfile(workspaceId, contactId, { tags: { add: ["vip"], remove: [] } });

      expect(await repository.liftOptOut(workspaceId, "ig_1", "p1", stopped)).toBe(false);
      expect((await repository.getContactById(workspaceId, contactId))!.suppressedAt).toBe(stopped);
      // Their latest STOP is the one that counts, whichever arrives first.
      const again = "2026-12-22T10:00:05.000Z";
      await repository.suppressContact(workspaceId, "ig_1", "p1", again);
      await repository.suppressContact(workspaceId, "ig_1", "p1", stopped);
      expect((await repository.getContactById(workspaceId, contactId))!).toMatchObject({ suppressedAt: again, tags: ["opted_out", "vip"] });
      expect(await repository.liftOptOut(workspaceId, "ig_1", "p1", "2026-12-22T10:00:01.000Z")).toBe(false);
      expect(await repository.findMessagingOptOut(workspaceId, "ig_1", "p1")).toMatchObject({ optedOutAt: again });
      expect(await repository.liftOptOut(workspaceId, "ig_1", "p1", "2026-12-22T10:00:06.000Z")).toBe(true);

      const back = (await repository.getContactById(workspaceId, contactId))!;
      expect([back.suppressedAt, back.tags]).toEqual([undefined, ["vip"]]);
      expect(await repository.findMessagingOptOut(workspaceId, "ig_1", "p1")).toBeNull();
      expect(await repository.liftOptOut(workspaceId, "ig_1", "p1", "2026-12-22T10:00:07.000Z")).toBe(false);
      // Nobody else is touched.
      expect((await repository.getContactById(workspaceId, other))!.suppressedAt).toBe(stopped);
      expect(await repository.findMessagingOptOut(workspaceId, "ig_1", "p2")).not.toBeNull();

      // The lasting list alone, for someone whose contact was deleted.
      await repository.recordMessagingOptOut({ workspaceId, instagramAccountId: "ig_1", igScopedUserId: "gone", source: "contact_deleted", optedOutAt: stopped });
      expect(await repository.liftOptOut(workspaceId, "ig_1", "gone", "2026-12-22T10:00:01.000Z")).toBe(true);
      expect(await repository.findMessagingOptOut(workspaceId, "ig_1", "gone")).toBeNull();
    });

    it("answers a START, which lets the person back in and leaves nothing waiting for the team", async () => {
      // Not at the top: it opens the database, whose address must be known first.
      const { processNormalizedEvent } = await import("@/src/lib/automation/runner");
      const account = `ig_${randomUUID()}`;
      const tokenEncryptionKey = "a".repeat(64);
      await repository.upsertConnection({ workspaceId, igUserId: account, username: "shop", accessTokenEncrypted: sealSecret("token", tokenEncryptionKey), status: "CONNECTED" });
      const sendDirectMessage = vi.fn(async () => ({ recipient_id: "p1", message_id: randomUUID() }));
      const says = (text: string, timestamp: number) => processNormalizedEvent(
        { id: randomUUID(), accountId: account, type: "message.received", text, recipientId: "p1", timestamp },
        repository,
        { client: { sendDirectMessage } as unknown as AutomationRunnerClient, tokenEncryptionKey, receivedAt: timestamp },
      );
      const row = async () => (await repository.listInboxContacts(workspaceId, { limit: 1, sort: "newest", now: new Date().toISOString() })).rows[0];

      await says("STOP", Date.now() - 5_000);
      await vi.waitFor(async () => expect(await row()).toMatchObject({ preview: "STOP", record: { suppressedAt: expect.any(String) } }));
      await says("START", Date.now() - 1_000);
      await vi.waitFor(async () => expect((await row()).preview).toBe("START"));
      expect(await row()).toMatchObject({ lastMessageDirection: "OUTBOUND" });
      expect((await row()).record.suppressedAt).toBeUndefined();
      expect(sendDirectMessage).toHaveBeenCalledTimes(2);
    });
  });
}
