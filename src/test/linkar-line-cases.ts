import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { MetaApiError } from "@/src/lib/meta/client";
import type { AutomationRepository, OutboundDeliveryKind } from "@/src/lib/repository";
import { sealSecret } from "@/src/lib/security/secrets";
import { withLine } from "./linkar-line";

const KEY = "a".repeat(64);
const STOP_LINE = "\n\nReply STOP to stop these messages.";
const refused = () => new MetaApiError("Try again", 500, true);

/** Switches the line on or off for the workspace's plan. */
type SwitchLine = (workspaceId: string, on: boolean) => Promise<void>;
type PlanLookup = { getMonthlyDeliveryLimit(workspaceId: string): Promise<number | null>; getLinkarLineEnabled(workspaceId: string): Promise<boolean> };

/**
 * What the send ledger keeps of a message is what goes out, also when it is
 * sent again, with the line Linkar ends it with. For both stores:
 * src/lib/automation/linkar-line.test.ts and linkar-line.postgres.test.ts.
 */
export function describeLinkarLine(name: string, store: () => AutomationRepository, switchLine: SwitchLine) {
  describe(name, () => {
    async function shop() {
      // Imported here, because the shared database client reads its address when it is imported.
      const { executeOutboundDelivery } = await import("@/src/lib/automation/outbound-delivery");
      const [workspaceId, account] = [`workspace_${randomUUID()}`, `ig_${randomUUID()}`];
      await store().ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
      await store().upsertConnection({ workspaceId, igUserId: account, username: "shop", accessTokenEncrypted: sealSecret("token", KEY), status: "CONNECTED" });
      await store().touchContact(workspaceId, account, "asha", new Date().toISOString());
      await store().recordWebhookEvent(workspaceId, {
        providerEventId: `dm_${randomUUID()}`, eventType: "message.received", receivedAt: new Date().toISOString(), payload: { accountId: account, recipientId: "asha", text: "hi" },
      });
      /** One automatic message, or what a teammate typed; answers with what Meta was asked to send. */
      const sends = async (kind: OutboundDeliveryKind, payload: Record<string, unknown>, deliveryKey = `test:${randomUUID()}`, fails = false, entitlementService?: PlanLookup) => {
        const sent: unknown[] = [];
        const result = await executeOutboundDelivery({
          deliveryKey, workspaceId, instagramAccountId: account, recipientId: "asha", kind, payload, claimLeaseMs: 30_000, repository: store(), entitlementService,
        }, async (outgoing) => {
          sent.push(outgoing);
          if (fails) throw refused();
          return { message_id: `mid_${randomUUID()}` };
        });
        return { deliveryKey, sent, status: result.status, stored: (await store().getOutboundDelivery(deliveryKey))?.payload };
      };
      return { workspaceId, account, sends };
    }

    async function broadcast(text: string) {
      const { deliveryKeys } = await import("@/src/lib/automation/outbound-delivery");
      const { processBroadcastSend } = await import("@/src/lib/automation/broadcast-runner");
      const { workspaceId, account } = await shop();
      const { id } = await store().createBroadcast(workspaceId, { name: "News", text, segment: "all_contacts", total: 1 });
      const deliveryKey = deliveryKeys.broadcastRecipient(id, account, "asha");
      await store().ensureOutboundDelivery({
        deliveryKey, workspaceId, broadcastId: id, instagramAccountId: account, recipientId: "asha", kind: "BROADCAST_RECIPIENT", payload: { type: "text", text },
      });
      const sendDirectMessage = vi.fn(async (...sent: [unknown, string, { type: "text"; text: string }]) => ({ message_id: `mid_${sent.length}_${randomUUID()}` }));
      return {
        workspaceId, account, deliveryKey, sendDirectMessage,
        texts: () => sendDirectMessage.mock.calls.map(([, , message]) => message.text),
        stored: async () => (await store().getOutboundDelivery(deliveryKey))?.payload.text,
        run: () => processBroadcastSend(
          { deliveryKey, broadcastId: id, workspaceId, igAccountId: account, igScopedUserId: "asha" }, store(), { client: { sendDirectMessage }, tokenEncryptionKey: KEY },
        ),
      };
    }

    it("stores an automatic message with the line, and sends it like that", async () => {
      const { sends } = await shop();
      const whole = { type: "send_text", text: withLine("Rs 499") };
      expect(await sends("CLASSIC_ACTION", { type: "send_text", text: "Rs 499" })).toMatchObject({ status: "SENT", sent: [whole], stored: whole });
    });

    it("leaves a public reply and what a teammate typed as they were written", async () => {
      const { sends } = await shop();
      const typed = { type: "text", text: "Hi, this is Kavya" };
      const publicReply = { commentId: "c1", text: "Check your messages" };
      expect(await sends("MANUAL_INBOX", typed)).toMatchObject({ sent: [typed], stored: typed });
      expect(await sends("CAMPAIGN_ACTION", publicReply)).toMatchObject({ sent: [publicReply], stored: publicReply });
    });

    it("sends a message again as it went out the first time", async () => {
      const { sends } = await shop();
      const first = await sends("CLASSIC_ACTION", { type: "send_text", text: "Rs 499" }, undefined, true);
      expect(first).toMatchObject({ status: "FAILED", sent: [{ text: withLine("Rs 499") }] });
      // The owner changed the text in the meantime.
      expect(await sends("CLASSIC_ACTION", { type: "send_text", text: "Rs 599" }, first.deliveryKey)).toMatchObject({ status: "SENT", sent: first.sent });
    });

    it("sends one that an earlier version stored as it is, without the line", async () => {
      const { workspaceId, account, sends } = await shop();
      const deliveryKey = `test:${randomUUID()}`;
      const old = { type: "send_text", text: "Rs 499" };
      await store().ensureOutboundDelivery({ deliveryKey, workspaceId, kind: "CLASSIC_ACTION", instagramAccountId: account, recipientId: "asha", payload: old });
      await store().claimOutboundDelivery(deliveryKey, "earlier", new Date(Date.now() + 60_000).toISOString());
      await store().failOutboundDelivery(deliveryKey, "earlier", "Try again", true, "RETRYABLE_REJECTION");
      expect(await sends("CLASSIC_ACTION", old, deliveryKey)).toMatchObject({ status: "SENT", sent: [old], stored: old });
    });

    it("stores a broadcast message as the person gets it, and sends the same one again", async () => {
      const { run, texts, stored, sendDirectMessage } = await broadcast("Hi {username}, big news!");
      sendDirectMessage.mockRejectedValueOnce(refused());
      await expect(run()).rejects.toThrow();
      const whole = withLine(`Hi there, big news!${STOP_LINE}`);
      expect(await stored()).toBe(whole);
      await run();
      expect(texts()).toEqual([whole, whole]);
    });

    it("sends a broadcast message that an earlier version tried as that version did", async () => {
      const { run, texts, stored, deliveryKey } = await broadcast("Big news!");
      await store().claimOutboundDelivery(deliveryKey, "earlier", new Date(Date.now() + 60_000).toISOString());
      await store().failOutboundDelivery(deliveryKey, "earlier", "Try again", true, "RETRYABLE_REJECTION");
      await run();
      expect(texts()).toEqual([`Big news!${STOP_LINE}`]);
      expect(await stored()).toBe("Big news!");
    });

    it("gives up the line, never the way out, when a broadcast has no room for both", async () => {
      const { run, texts } = await broadcast("a".repeat(950));
      await run();
      expect(texts()).toEqual([`${"a".repeat(950)}${STOP_LINE}`]);
    });

    it("knows its own messages when Instagram sends them back under another id, with the line and without", async () => {
      const { processManualReplyEcho } = await import("@/src/lib/automation/manual-reply");
      const { workspaceId, account, sends } = await shop();
      const comesBack = (text: string) => processManualReplyEcho({ messageId: `echo_${randomUUID()}`, accountId: account, recipientId: "asha", timestamp: Date.now(), text }, store());
      await sends("CLASSIC_ACTION", { type: "send_text", text: "Rs 499" });
      expect(await comesBack(withLine("Rs 499"))).toBe("automated");
      expect(await comesBack("Rs 499")).toBe("automated");
      // Stored by an earlier version, which added the way out of a broadcast only when it sent it.
      const deliveryKey = `test:${randomUUID()}`;
      await store().ensureOutboundDelivery({ deliveryKey, workspaceId, kind: "BROADCAST_RECIPIENT", instagramAccountId: account, recipientId: "asha", payload: { type: "text", text: "Big news!" } });
      await store().claimOutboundDelivery(deliveryKey, "earlier", new Date(Date.now() + 60_000).toISOString());
      await store().completeOutboundDelivery(deliveryKey, "earlier", "mid_earlier", new Date().toISOString());
      expect(await comesBack(`Big news!${STOP_LINE}`)).toBe("automated");
      expect(await comesBack(withLine(`Big news!${STOP_LINE}`))).toBe("automated");
      expect(await comesBack(`Big news!${STOP_LINE}\n\nPowered by Linkar · linkar.in`)).toBe("automated");
      expect(await comesBack("Rs 499 is the old price, sorry")).toBe("paused");
    });

    describe("on a plan that has it switched off", () => {
      it("is under no message, and the ledger keeps each one as it was written", async () => {
        const { workspaceId, sends } = await shop();
        await switchLine(workspaceId, false);
        for (const [kind, payload] of [
          ["CLASSIC_ACTION", { type: "send_text", text: "Rs 499" }],
          ["CAMPAIGN_ACTION", { recipientId: "asha", message: { type: "link", text: "The list", url: "https://example.com" } }],
          ["SEQUENCE_STEP", { type: "text", text: "A tip" }],
          ["FLOW_FOLLOWUP", { type: "text", text: "Still there?" }],
        ] as [OutboundDeliveryKind, Record<string, unknown>][]) {
          expect(await sends(kind, payload)).toMatchObject({ status: "SENT", sent: [payload], stored: payload });
        }
        const { run, texts, stored, ...news } = await broadcast("Hi {username}, big news!");
        await switchLine(news.workspaceId, false);
        await run();
        expect(texts()).toEqual([`Hi there, big news!${STOP_LINE}`]);
        expect(await stored()).toBe(texts()[0]);
      });

      it("knows its own messages when Instagram sends them back under another id", async () => {
        const { processManualReplyEcho } = await import("@/src/lib/automation/manual-reply");
        const { workspaceId, account, sends } = await shop();
        const comesBack = (text: string) => processManualReplyEcho({ messageId: `echo_${randomUUID()}`, accountId: account, recipientId: "asha", timestamp: Date.now(), text }, store());
        await switchLine(workspaceId, false);
        await sends("CLASSIC_ACTION", { type: "send_text", text: "Rs 499" });
        expect(await comesBack("Rs 499")).toBe("automated");
      });
    });

    describe.each([["off", true], ["on", false]])("switched %s between two tries", (_to, before) => {
      const as = (text: string, on: boolean) => (on ? withLine(text) : text);

      it("changes nothing about a message that goes out again, and applies to the next one", async () => {
        const { workspaceId, sends } = await shop();
        const price = { type: "send_text", text: "Rs 499" };
        await switchLine(workspaceId, before);
        const first = await sends("CLASSIC_ACTION", price, undefined, true);
        expect(first).toMatchObject({ status: "FAILED", sent: [{ text: as("Rs 499", before) }], stored: { text: as("Rs 499", before) } });

        await switchLine(workspaceId, !before);
        expect(await sends("CLASSIC_ACTION", price, first.deliveryKey)).toMatchObject({ status: "SENT", sent: first.sent, stored: first.stored });
        // Nobody gets it a second time.
        expect(await sends("CLASSIC_ACTION", price, first.deliveryKey)).toMatchObject({ status: "SENT", sent: [], stored: first.stored });
        expect(await sends("CLASSIC_ACTION", price)).toMatchObject({ status: "SENT", sent: [{ text: as("Rs 499", !before) }] });
      });

      it("changes nothing about a broadcast message that goes out again", async () => {
        const { workspaceId, run, texts, stored, sendDirectMessage } = await broadcast("Hi {username}, big news!");
        await switchLine(workspaceId, before);
        sendDirectMessage.mockRejectedValueOnce(refused());
        await expect(run()).rejects.toThrow();
        const whole = as(`Hi there, big news!${STOP_LINE}`, before);
        expect(await stored()).toBe(whole);

        await switchLine(workspaceId, !before);
        await run();
        expect(texts()).toEqual([whole, whole]);
        expect(await stored()).toBe(whole);
        await run();
        expect(texts()).toHaveLength(2);
      });
    });

    it("goes out once, as the ledger has it, when two workers read the switch differently in the same moment", async () => {
      const { sends } = await shop();
      for (const order of [[true, false], [false, true]]) {
        const deliveryKey = `test:${randomUUID()}`;
        const tries = await Promise.all(order.map((on) => sends("CLASSIC_ACTION", { type: "send_text", text: "Rs 499" }, deliveryKey, false, {
          getMonthlyDeliveryLimit: async () => null, getLinkarLineEnabled: async () => on,
        })));
        const sent = tries.flatMap((attempt) => attempt.sent);
        expect(sent).toHaveLength(1);
        expect(sent).toEqual([(await store().getOutboundDelivery(deliveryKey))?.payload]);
      }
    });
  });
}
