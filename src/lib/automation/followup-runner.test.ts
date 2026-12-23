import { describe, expect, it, vi } from "vitest";
import { processFlowFollowUp } from "./followup-runner";
import { createMemoryRepository } from "../memory-repository";
import { sealSecret } from "../security/secrets";
import type { FlowFollowUpJob } from "../queue";
import { SendDeferredError } from "./send-deferral";
import type { FlowDefinitionV1, FlowFollowUp } from "./types";
import { withLine } from "@/src/test/linkar-line";

const TOKEN_KEY = "a".repeat(64);

const followUpFlow = {
  version: 1,
  trigger: { type: "message", match: "keyword", keywords: ["offer"] },
  conditions: [],
  actions: [{ type: "send_text", text: "Offer inside" }],
  followUps: [{ delayMinutes: 1440, text: "Still interested?" }],
} as const;

function job(overrides: Partial<FlowFollowUpJob> = {}): FlowFollowUpJob {
  return {
    deliveryKey: "automation:automation_1:event:event_1:followup:0",
    workspaceId: "workspace_a",
    automationId: "automation_1",
    instagramAccountId: "ig_1",
    recipientId: "lead_1",
    delayMinutes: 1440,
    message: { type: "text", text: "Still interested?" },
    ...overrides,
  };
}

async function seed(automationStatus: "ACTIVE" | "PAUSED" = "ACTIVE") {
  const repository = createMemoryRepository([
    {
      id: "automation_1",
      workspaceId: "workspace_a",
      name: "Offer",
      status: automationStatus,
      version: 1, priority: 0,
      definition: followUpFlow as unknown as Parameters<never>[0],
      createdAt: new Date(1).toISOString(),
      updatedAt: new Date(1).toISOString(),
    },
  ]);
  await repository.upsertConnection({
    workspaceId: "workspace_a",
    igUserId: "ig_1",
    username: "creator",
    accessTokenEncrypted: sealSecret("access-token", TOKEN_KEY),
    status: "CONNECTED",
  });
  return repository;
}

let inboundEvents = 0;
/** Records an inbound DM from lead_1, the event that opens Meta's 24-hour window. */
async function recordInboundDm(repository: Awaited<ReturnType<typeof seed>>, receivedAt: string) {
  inboundEvents += 1;
  await repository.recordWebhookEvent("workspace_a", {
    providerEventId: `inbound_${inboundEvents}`,
    eventType: "message.received",
    receivedAt,
    payload: { accountId: "ig_1", recipientId: "lead_1", text: "offer" },
  });
}

function client() {
  return {
    sendDirectMessage: vi.fn().mockResolvedValue({ message_id: "nudge_1" }),
  };
}

const options = (clientInstance: ReturnType<typeof client>) => ({
  client: clientInstance,
  tokenEncryptionKey: TOKEN_KEY,
});

/** The automation's reminders after the owner edited them. */
async function editReminders(repository: Awaited<ReturnType<typeof seed>>, followUps: FlowFollowUp[]) {
  const automation = await repository.getAutomation("workspace_a", "automation_1");
  await repository.updateAutomation("workspace_a", "automation_1", {
    definition: { ...(automation!.definition as FlowDefinitionV1), followUps },
  });
}

/** Someone in the middle of a chat, with a reminder waiting for them. */
async function seedWaiting() {
  const repository = await seed();
  await repository.touchContact("workspace_a", "ig_1", "lead_1", new Date().toISOString());
  await recordInboundDm(repository, new Date(Date.now() - 60 * 60_000).toISOString());
  return repository;
}

describe("flow follow-up runner", () => {
  it("drops the reminder when the person wrote back after it was scheduled", async () => {
    const repository = await seedWaiting();
    const queuedAt = Date.now() - 50 * 60_000;
    await recordInboundDm(repository, new Date(Date.now() - 10 * 60_000).toISOString());
    const dmClient = client();

    await processFlowFollowUp(job(), repository, { ...options(dmClient), queuedAt });

    expect(dmClient.sendDirectMessage).not.toHaveBeenCalled();
    expect(await repository.getOutboundDelivery(job().deliveryKey)).toMatchObject({
      state: "FAILED",
      retryable: false,
      resultCode: "SUPPRESSED",
      lastError: "They replied, so the reminder was not needed",
    });
  });

  it("counts a reply that came while the answer was still going out, before the reminder was scheduled", async () => {
    const repository = await seedWaiting();
    const answeredAt = Date.now() - 59 * 60_000;
    await recordInboundDm(repository, new Date(answeredAt + 1_000).toISOString());
    const dmClient = client();

    await processFlowFollowUp(job({ answeredAt }), repository, { ...options(dmClient), queuedAt: answeredAt + 3_000 });

    expect(dmClient.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("still sends when the only message is the one the automation answered", async () => {
    const repository = await seedWaiting();
    const dmClient = client();
    await processFlowFollowUp(job(), repository, { ...options(dmClient), queuedAt: Date.now() - 59 * 60_000 });
    expect(dmClient.sendDirectMessage).toHaveBeenCalledTimes(1);
  });

  describe("after the owner edits the reminders", () => {
    const offer: FlowFollowUp = { delayMinutes: 60, text: "{username}, 20% off with {keyword} ends tonight!" };
    const second: FlowFollowUp = { delayMinutes: 60, text: "Shop here", buttonLabel: "Open", url: "https://shop.example.com" };
    const waiting = (index: number, reminders: FlowFollowUp[]) => job({
      deliveryKey: `automation:automation_1:event:event_1:followup:${index}`,
      delayMinutes: reminders[index].delayMinutes,
      message: { type: "text", text: "asha, 20% off with SALE ends tonight!" },
      reminders,
      variables: { username: "asha", keyword: "SALE" },
    });
    const sentAfter = async (current: FlowFollowUp[], waitingJob: FlowFollowUpJob) => {
      const repository = await seedWaiting();
      await editReminders(repository, current);
      const dmClient = client();
      await processFlowFollowUp(waitingJob, repository, options(dmClient));
      const ledger = await repository.getOutboundDelivery(waitingJob.deliveryKey);
      return { sent: dmClient.sendDirectMessage.mock.calls.map((call) => call[2]), ledger };
    };

    it("sends an unchanged reminder as it was written", async () => {
      const { sent } = await sentAfter([offer], waiting(0, [offer]));
      expect(sent).toEqual([{ type: "text", text: withLine("asha, 20% off with SALE ends tonight!") }]);
    });

    it("sends the corrected words, with the person's name still filled in", async () => {
      const corrected = { ...offer, text: "{username}, 10% off with {keyword} ends tonight!", buttonLabel: "Shop", url: "https://shop.example.com" };
      const { sent } = await sentAfter([corrected], waiting(0, [offer]));
      expect(sent).toEqual([{ type: "button", text: withLine("asha, 10% off with SALE ends tonight!"), buttonLabel: "Shop", url: "https://shop.example.com" }]);
    });

    it("drops a removed reminder and says why", async () => {
      const { sent, ledger } = await sentAfter([], waiting(0, [offer]));
      expect(sent).toEqual([]);
      expect(ledger).toMatchObject({ state: "FAILED", resultCode: "SUPPRESSED", lastError: "The reminder was changed or removed" });
    });

    it("does not send the second reminder twice when the first was removed", async () => {
      expect((await sentAfter([second], waiting(0, [offer, second]))).sent).toEqual([]);
      const own = { ...waiting(1, [offer, second]), message: { type: "button" as const, text: "Shop here", buttonLabel: "Open", url: "https://shop.example.com" } };
      expect((await sentAfter([second], own)).sent).toEqual([{ ...own.message, text: withLine("Shop here") }]);
    });

    it("drops one whose wait and words both changed", async () => {
      expect((await sentAfter([{ delayMinutes: 120, text: "New plan" }], waiting(0, [offer]))).sent).toEqual([]);
    });

    it("sends a job queued by the previous release while its reminder is still there", async () => {
      const old = job({ delayMinutes: 60 });
      expect((await sentAfter([offer], old)).sent).toEqual([{ ...old.message, text: withLine(old.message.text) }]);
      expect((await sentAfter([], old)).sent).toEqual([]);
    });
  });

  it("delivers a due nudge through the delivery ledger", async () => {
    const repository = await seed();
    await repository.touchContact("workspace_a", "ig_1", "lead_1", new Date().toISOString());
    await recordInboundDm(repository, new Date().toISOString());
    const dmClient = client();

    await processFlowFollowUp(job(), repository, options(dmClient));

    expect(dmClient.sendDirectMessage).toHaveBeenCalledTimes(1);
    expect(dmClient.sendDirectMessage.mock.calls[0][1]).toBe("lead_1");
    const ledger = await repository.getOutboundDelivery(job().deliveryKey);
    expect(ledger?.state).toBe("SENT");
  });

  it("skips with WINDOW_CLOSED when the person has not messaged in 24 hours", async () => {
    const repository = await seed();
    const lastMessage = new Date(Date.now() - 25 * 60 * 60 * 1_000).toISOString();
    await repository.touchContact("workspace_a", "ig_1", "lead_1", lastMessage);
    await recordInboundDm(repository, lastMessage);
    const dmClient = client();

    await processFlowFollowUp(job(), repository, options(dmClient));

    expect(dmClient.sendDirectMessage).not.toHaveBeenCalled();
    const ledger = await repository.getOutboundDelivery(job().deliveryKey);
    expect(ledger?.state).toBe("FAILED");
    expect(ledger?.resultCode).toBe("WINDOW_CLOSED");
  });

  it("skips suppressed recipients and paused automations without sending", async () => {
    const repository = await seed();
    await repository.touchContact("workspace_a", "ig_1", "lead_1", new Date().toISOString());
    await repository.suppressContact("workspace_a", "ig_1", "lead_1", new Date().toISOString());
    const dmClient = client();

    await processFlowFollowUp(job(), repository, options(dmClient));
    expect(dmClient.sendDirectMessage).not.toHaveBeenCalled();
    expect((await repository.getOutboundDelivery(job().deliveryKey))?.resultCode).toBe("SUPPRESSED");

    const paused = await seed("PAUSED");
    const pausedClient = client();
    await processFlowFollowUp(job(), paused, options(pausedClient));
    expect(pausedClient.sendDirectMessage).not.toHaveBeenCalled();
    expect((await paused.getOutboundDelivery(job().deliveryKey))?.resultCode).toBe("SUPPRESSED");
  });

  it("does not recreate a ledger row for a contact that no longer exists", async () => {
    const repository = await seed();
    const dmClient = client();

    await processFlowFollowUp(job(), repository, options(dmClient));
    expect(dmClient.sendDirectMessage).not.toHaveBeenCalled();
    expect(await repository.getOutboundDelivery(job().deliveryKey)).toBeNull();
  });

  it("defers through quiet hours instead of spending a retry attempt", async () => {
    const repository = await seed();
    await repository.touchContact("workspace_a", "ig_1", "lead_1", new Date().toISOString());
    await recordInboundDm(repository, new Date().toISOString());
    const hour = new Date().getUTCHours();
    await repository.setMessagingWindow("workspace_a", { startHour: hour, endHour: (hour + 2) % 24, timezone: "UTC" });
    const dmClient = client();

    await expect(processFlowFollowUp(job(), repository, { ...options(dmClient), finalAttempt: true }))
      .rejects.toBeInstanceOf(SendDeferredError);
    expect(dmClient.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("uses the last inbound DM, not a fresher lastSeenAt", async () => {
    const repository = await seed();
    // A comment moved lastSeenAt to now; the last DM was 25 hours ago.
    await repository.touchContact("workspace_a", "ig_1", "lead_1", new Date().toISOString());
    await recordInboundDm(repository, new Date(Date.now() - 25 * 60 * 60 * 1_000).toISOString());
    const dmClient = client();

    await processFlowFollowUp(job(), repository, options(dmClient));

    expect(dmClient.sendDirectMessage).not.toHaveBeenCalled();
    expect((await repository.getOutboundDelivery(job().deliveryKey))?.resultCode).toBe("WINDOW_CLOSED");
  });

  it("treats a contact with no inbound DM on record as outside the window", async () => {
    const repository = await seed();
    await repository.touchContact("workspace_a", "ig_1", "lead_1", new Date().toISOString());
    const dmClient = client();

    await processFlowFollowUp(job(), repository, options(dmClient));

    expect(dmClient.sendDirectMessage).not.toHaveBeenCalled();
    expect((await repository.getOutboundDelivery(job().deliveryKey))?.resultCode).toBe("WINDOW_CLOSED");
  });

  it("settles as WINDOW_CLOSED when quiet hours outlast the last inbound DM's window", async () => {
    const repository = await seed();
    await repository.touchContact("workspace_a", "ig_1", "lead_1", new Date().toISOString());
    await recordInboundDm(repository, new Date(Date.now() - 23 * 60 * 60 * 1_000).toISOString());
    const hour = new Date().getUTCHours();
    await repository.setMessagingWindow("workspace_a", { startHour: hour, endHour: (hour + 3) % 24, timezone: "UTC" });
    const dmClient = client();

    await processFlowFollowUp(job(), repository, options(dmClient));

    expect(dmClient.sendDirectMessage).not.toHaveBeenCalled();
    expect((await repository.getOutboundDelivery(job().deliveryKey))?.resultCode).toBe("WINDOW_CLOSED");
  });
});
