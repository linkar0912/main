import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";
import { sweepStaleParticipants } from "@/src/lib/automation/participant-retention";
import type { FlowDefinitionV2 } from "@/src/lib/automation/types";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();

// The database removes a person's record together with the automation, and the
// clean-up removes it after 90 days; only Postgres shows what is left to go by.
describe.skipIf(!url)("links in delivered campaign DMs on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("@/src/lib/prisma");
  const { findDeliveredLink } = await import("./delivered-link");
  const repository = createPrismaRepository(prisma);
  const definition: FlowDefinitionV2 = {
    version: 2,
    trigger: { type: "comment", source: "specific_media", mediaIds: ["media_1"], mediaSnapshots: [], match: "any", keywords: [] },
    publicReplies: [],
    openingMessage: { text: "Hi", optInButtonLabel: "Go" },
    followGate: { required: false, notFollowingMessage: "Follow", recheckButtonLabel: "Recheck" },
    delivery: { text: "Here", url: "https://example.com/guide" },
  };
  let workspaceId = "";

  beforeEach(async () => {
    workspaceId = `workspace_${randomUUID()}`;
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
  });
  afterAll(async () => { await prisma.$disconnect(); });

  async function deliver() {
    const igUserId = `ig_${randomUUID()}`;
    await repository.upsertConnection({ workspaceId, igUserId, username: "shop", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    const automation = await repository.createAutomation(workspaceId, { name: "Guide", definition, instagramAccountId: igUserId });
    const { record: participant } = await repository.createParticipant({
      workspaceId, automationId: automation.id, instagramAccountId: igUserId, sourceCommentId: "comment_1", sourceMediaId: "media_1",
      sourceMediaSnapshot: { id: "media_1", mediaType: "VIDEO", mediaProductType: "REELS", permalink: "https://example.com/reel", timestamp: "2026-08-21T09:00:00.000Z" },
      state: "LINK_SENT",
    });
    const deliveryKey = `campaign:${participant.id}:action:final_delivery`;
    await repository.ensureOutboundDelivery({ deliveryKey, workspaceId, automationId: automation.id, participantId: participant.id, instagramAccountId: igUserId, kind: "CAMPAIGN_ACTION", payload: {} });
    await repository.claimOutboundDelivery(deliveryKey, "worker", new Date(Date.now() + 60_000).toISOString());
    await repository.completeOutboundDelivery(deliveryKey, "worker", `mid_${randomUUID()}`, new Date().toISOString());
    return { automation, participant, igUserId };
  }

  it("still knows the target after the automation, and the person's record with it, is deleted", async () => {
    const { automation, participant } = await deliver();
    expect(await repository.deleteAutomation(workspaceId, automation.id)).toBe(true);
    expect(await repository.getParticipantById(participant.id)).toBeNull();

    expect(await findDeliveredLink(repository, participant.id)).toEqual({ workspaceId, automationId: automation.id, automationStatus: undefined, targetUrl: "https://example.com/guide" });
  });

  it("still knows the target after the 90-day clean-up", async () => {
    const { automation, participant } = await deliver();
    await sweepStaleParticipants(repository, new Date(Date.now() + 91 * 24 * 60 * 60_000));
    expect(await repository.getParticipantById(participant.id)).toBeNull();

    expect(await findDeliveredLink(repository, participant.id)).toMatchObject({ automationId: automation.id, targetUrl: "https://example.com/guide" });
  });

  it("forgets the target when the account's data is deleted at the owner's request", async () => {
    const { participant, igUserId } = await deliver();
    await repository.beginInstagramDataDeletion(igUserId, randomUUID(), randomUUID());
    expect(await findDeliveredLink(repository, participant.id)).toBeNull();
  });
});
