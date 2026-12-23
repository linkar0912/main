import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withLine } from "@/src/test/linkar-line";
import { createMemoryEntitlementRepository } from "../entitlements/memory-repository";
import { createEntitlementService, getEntitlementService } from "../entitlements/service";
import { createMemoryRepository } from "../memory-repository";
import { sealSecret } from "../security/secrets";
import { processBroadcastSend } from "./broadcast-runner";
import { linkarLineOn } from "./linkar-line-switch";
import { executeOutboundDelivery } from "./outbound-delivery";

const KEY = "a".repeat(64);
const noAnswer = () => Promise.reject(new Error("no connection"));

afterEach(() => vi.restoreAllMocks());

/** Sends "Rs 499" and answers with what Meta was asked to send. */
async function send(entitlementService?: Parameters<typeof executeOutboundDelivery>[0]["entitlementService"]) {
  const sent = vi.fn(async (_payload: Record<string, unknown>) => ({ message_id: "mid_1" }));
  const result = await executeOutboundDelivery({
    deliveryKey: `test:${randomUUID()}`, workspaceId: "w1", kind: "CLASSIC_ACTION", payload: { type: "send_text", text: "Rs 499" },
    claimLeaseMs: 30_000, repository: createMemoryRepository(), entitlementService,
  }, sent);
  return { status: result.status, texts: sent.mock.calls.map(([payload]) => payload.text) };
}

describe("whether the plan has the line", () => {
  it("is no only when the plan says so", async () => {
    for (const [answer, on] of [[true, true], [false, false], [undefined, true], [null, true]]) {
      expect(await linkarLineOn("w1", { getLinkarLineEnabled: async () => answer as boolean })).toBe(on);
    }
    expect(await linkarLineOn("w1", {})).toBe(true);
    expect(await linkarLineOn("w1")).toBe(true);
  });

  it("never stops a message when it cannot be read: the line stays on and the message goes out", async () => {
    expect(await linkarLineOn("w1", { getLinkarLineEnabled: noAnswer })).toBe(true);
    expect(await linkarLineOn("w1", { getLinkarLineEnabled: () => { throw new Error("no connection"); } })).toBe(true);
    const whole = { status: "SENT", texts: [withLine("Rs 499")] };
    expect(await send({ getMonthlyDeliveryLimit: async () => 100, getLinkarLineEnabled: noAnswer })).toEqual(whole);
    expect(await send({ getMonthlyDeliveryLimit: async () => 100 })).toEqual(whole);
  });

  it("does not hold up a broadcast either", async () => {
    vi.spyOn(getEntitlementService(), "getLinkarLineEnabled").mockImplementation(noAnswer);
    const store = createMemoryRepository();
    const [workspaceId, account] = ["w1", "ig_1"];
    await store.ensureWorkspace(workspaceId, "owner@example.test", "u1");
    await store.upsertConnection({ workspaceId, igUserId: account, username: "shop", accessTokenEncrypted: sealSecret("token", KEY), status: "CONNECTED" });
    await store.touchContact(workspaceId, account, "asha", new Date().toISOString());
    await store.recordWebhookEvent(workspaceId, { providerEventId: "dm_1", eventType: "message.received", receivedAt: new Date().toISOString(), payload: { accountId: account, recipientId: "asha", text: "hi" } });
    const { id: broadcastId } = await store.createBroadcast(workspaceId, { name: "News", text: "Big news!", segment: "all_contacts", total: 1 });
    await store.ensureOutboundDelivery({ deliveryKey: "b1", workspaceId, broadcastId, instagramAccountId: account, recipientId: "asha", kind: "BROADCAST_RECIPIENT", payload: { type: "text", text: "Big news!" } });
    const sendDirectMessage = vi.fn(async (..._sent: unknown[]) => ({ message_id: "mid_1" }));
    await processBroadcastSend({ deliveryKey: "b1", broadcastId, workspaceId, igAccountId: account, igScopedUserId: "asha" }, store, { client: { sendDirectMessage }, tokenEncryptionKey: KEY });
    expect(sendDirectMessage.mock.calls.map(([, , message]) => message)).toEqual([{ type: "text", text: withLine("Big news!\n\nReply STOP to stop these messages.") }]);
  });

  it("comes with the monthly limit: one look at the plan for both, and none while the answer is kept", async () => {
    const plans = createMemoryEntitlementRepository({ plan: { linkarLineEnabled: false } });
    const read = vi.spyOn(plans, "getWorkspaceEntitlement");
    const service = createEntitlementService(plans);
    expect(await send(service)).toEqual({ status: "SENT", texts: ["Rs 499"] });
    expect(await send(service)).toEqual({ status: "SENT", texts: ["Rs 499"] });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("changes nothing about a message that cannot be counted: it waits, as before", async () => {
    expect(await send({ getMonthlyDeliveryLimit: noAnswer, getLinkarLineEnabled: noAnswer })).toEqual({ status: "FAILED", texts: [] });
  });
});
