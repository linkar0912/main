import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import type { FlowDefinitionV2 } from "@/src/lib/automation/types";

const mocks = vi.hoisted(() => ({
  getRepository: vi.fn(),
}));

let repository = createMemoryRepository();
mocks.getRepository.mockImplementation(() => repository);

vi.mock("@/src/lib/repository-provider", () => ({
  getRepository: mocks.getRepository,
}));

const { GET } = await import("./route");

const baseDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "specific_media", mediaIds: ["media_1"], mediaSnapshots: [], match: "any", keywords: [] },
  publicReplies: [],
  openingMessage: { text: "Hi", optInButtonLabel: "Go" },
  followGate: { required: false, notFollowingMessage: "Follow", recheckButtonLabel: "Recheck" },
  delivery: { text: "Here", url: "https://example.com/guide" },
} satisfies FlowDefinitionV2;

async function seedLinkSentParticipant(workspaceId: string, igUserId: string) {
  const connection = await repository.upsertConnection({
    workspaceId,
    igUserId,
    username: "creator",
    accessTokenEncrypted: "sealed-token",
    status: "CONNECTED",
  });
  const automation = await repository.createAutomation(workspaceId, {
    name: "Campaign",
    definition: baseDefinitionV2,
    instagramAccountId: connection.igUserId,
  });
  const { record: participant } = await repository.createParticipant({
    workspaceId,
    automationId: automation.id,
    instagramAccountId: connection.igUserId,
    sourceCommentId: "comment_1",
    sourceMediaId: "media_1",
    sourceMediaSnapshot: { id: "media_1", mediaType: "VIDEO", mediaProductType: "REELS", permalink: "https://example.com/reel", timestamp: "2026-08-21T09:00:00.000Z" },
    state: "LINK_SENT",
  });
  return { connection, automation, participant };
}

/** Taps the link in the DM the participant got. */
function tap(participantId: string, init: RequestInit = {}) {
  return GET(new Request(`http://localhost/api/t/${participantId}`, init), { params: Promise.resolve({ id: participantId }) });
}

/** Counting runs after the answer has gone out. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The send ledger's row for the DM with the link, as the campaign runner writes it. */
async function recordSend(participant: { id: string; workspaceId: string; automationId: string }, outcome: "SENT" | "UNKNOWN" | "CLAIMED" | "REFUSED") {
  const deliveryKey = `campaign:${participant.id}:action:final_delivery`;
  await repository.ensureOutboundDelivery({
    deliveryKey, workspaceId: participant.workspaceId, automationId: participant.automationId, participantId: participant.id, kind: "CAMPAIGN_ACTION", payload: {},
  });
  await repository.claimOutboundDelivery(deliveryKey, "worker", new Date(Date.now() + 60_000).toISOString());
  if (outcome === "SENT") await repository.completeOutboundDelivery(deliveryKey, "worker", "mid_1", new Date().toISOString());
  if (outcome === "UNKNOWN") await repository.markOutboundDeliveryUnknown(deliveryKey, "worker", "timed out");
  if (outcome === "REFUSED") await repository.failOutboundDelivery(deliveryKey, "worker", "refused", false, "PROVIDER_REJECTED");
}

describe("GET /api/t/[id]", () => {
  beforeEach(() => {
    repository = createMemoryRepository();
    mocks.getRepository.mockImplementation(() => repository);
  });

  it("302s to the delivery URL when the participant is in LINK_SENT", async () => {
    const { participant, automation } = await seedLinkSentParticipant("ws_1", "ig_123");
    expect(automation.definition.version).toBe(2);
    const response = await GET(new Request("http://localhost/api/t/" + participant.id), {
      params: Promise.resolve({ id: participant.id }),
    });
    expect(response.status).toBe(302);
    // V2 definitions always carry delivery.url; narrow the type to assert it.
    expect(response.headers.get("location")).toBe((automation.definition as FlowDefinitionV2).delivery.url);
  });

  it("404s when the participant state is not LINK_SENT", async () => {
    const { participant } = await seedLinkSentParticipant("ws_1", "ig_123");
    // Move the participant to a non-LINK_SENT state.
    await repository.transitionParticipant(participant.id, ["LINK_SENT"], { state: "FAILED" });
    const response = await GET(new Request("http://localhost/api/t/" + participant.id), {
      params: Promise.resolve({ id: participant.id }),
    });
    expect(response.status).toBe(404);
  });

  it("404s when the participant's workspace is not ACTIVE", async () => {
    await repository.ensureWorkspace("ws_1", "owner@example.com", "user_1");
    const { participant } = await seedLinkSentParticipant("ws_1", "ig_123");
    await repository.setWorkspaceLifecycle("ws_1", {
      status: "SUSPENDED",
      reason: "abuse",
      actorUserId: "admin_1",
      at: new Date().toISOString(),
    });
    const response = await GET(new Request("http://localhost/api/t/" + participant.id), {
      params: Promise.resolve({ id: participant.id }),
    });
    expect(response.status).toBe(404);
  });

  it("404s when the participant id is unknown", async () => {
    const response = await GET(new Request("http://localhost/api/t/missing"), {
      params: Promise.resolve({ id: "missing" }),
    });
    expect(response.status).toBe(404);
  });

  it("404s when the delivery URL is not publicly routable", async () => {
    const { participant, automation: created } = await seedLinkSentParticipant("ws_1", "ig_123");
    // Mutate the definition to use a non-routable URL.
    const automation = await repository.getAutomation("ws_1", created.id);
    expect(automation).not.toBeNull();
    const nextDefinition: FlowDefinitionV2 = {
      ...(automation!.definition as FlowDefinitionV2),
      delivery: { ...(automation!.definition as FlowDefinitionV2).delivery, url: "javascript:alert(1)" },
    };
    await repository.updateAutomation("ws_1", created.id, { definition: nextDefinition });
    const response = await GET(new Request("http://localhost/api/t/" + participant.id), {
      params: Promise.resolve({ id: participant.id }),
    });
    expect(response.status).toBe(404);
  });

  it("keeps forwarding after the automation is deleted, to the link it had then", async () => {
    const { participant, automation } = await seedLinkSentParticipant("ws_1", "ig_123");
    await recordSend(participant, "SENT");
    const definition = automation.definition as FlowDefinitionV2;
    await repository.updateAutomation("ws_1", automation.id, {
      definition: { ...definition, delivery: { ...definition.delivery, url: "https://example.com/corrected" } },
    }, { snapshotBy: "user_1" });
    expect(await repository.deleteAutomation("ws_1", automation.id)).toBe(true);

    const response = await tap(participant.id);

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.com/corrected");
  });

  it("keeps forwarding after the person's record is cleaned up", async () => {
    const { participant } = await seedLinkSentParticipant("ws_1", "ig_123");
    await recordSend(participant, "SENT");
    expect(await repository.deleteStaleTerminalParticipants(new Date(Date.now() + 60_000).toISOString())).toBe(1);

    const response = await tap(participant.id);

    expect(response.headers.get("location")).toBe("https://example.com/guide");
  });

  it.each(["UNKNOWN", "CLAIMED"] as const)("forwards and counts the tap when nobody knows whether the DM arrived (%s)", async (outcome) => {
    const { participant } = await seedLinkSentParticipant("ws_1", "ig_123");
    await repository.transitionParticipant(participant.id, ["LINK_SENT"], { state: "FAILED" });
    await recordSend(participant, outcome);

    const response = await tap(participant.id);
    await settled();

    expect(response.headers.get("location")).toBe("https://example.com/guide");
    expect((await repository.getParticipantById(participant.id))?.deliveryClickedAt).toBeTruthy();
  });

  it("does not forward for a DM Meta refused, or for a workspace that is not active", async () => {
    const { participant, automation } = await seedLinkSentParticipant("ws_1", "ig_123");
    await repository.transitionParticipant(participant.id, ["LINK_SENT"], { state: "FAILED" });
    await recordSend(participant, "REFUSED");
    expect((await tap(participant.id)).status).toBe(404);

    const second = await seedLinkSentParticipant("ws_2", "ig_456");
    await recordSend(second.participant, "SENT");
    await repository.deleteAutomation("ws_2", second.automation.id);
    await repository.ensureWorkspace("ws_2", "owner@example.com", "user_2");
    await repository.setWorkspaceLifecycle("ws_2", { status: "SUSPENDED", reason: "abuse", actorUserId: "admin_1", at: new Date().toISOString() });
    expect((await tap(second.participant.id)).status).toBe(404);
    expect(automation.id).not.toBe(second.automation.id);
  });

  it("forwards a link preview or a bare check without counting it as the person's click", async () => {
    const { participant, connection } = await seedLinkSentParticipant("ws_1", "ig_123");
    await repository.touchContact("ws_1", connection.igUserId, "person_1", new Date().toISOString());

    const preview = await tap(participant.id, { headers: { "user-agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)" } });
    const check = await tap(participant.id, { method: "HEAD" });
    await settled();
    expect([preview.status, check.status]).toEqual([302, 302]);
    expect((await repository.getParticipantById(participant.id))?.deliveryClickedAt).toBeUndefined();

    await tap(participant.id);
    await settled();
    expect((await repository.getParticipantById(participant.id))?.deliveryClickedAt).toBeTruthy();
  });
});
