import { describe, expect, it, vi } from "vitest";
import { ACCOUNT_OVER_LIMIT } from "../entitlements/error";
import { processNormalizedFacebookEvent } from "../facebook/runner";
import { createMemoryRepository } from "../memory-repository";
import { sealSecret } from "../security/secrets";
import { processBroadcastSend } from "./broadcast-runner";
import { processFlowFollowUp } from "./followup-runner";
import { deliveryKeys } from "./outbound-delivery";
import { processNormalizedEvent, type AutomationRunnerClient } from "./runner";
import { processDueSequences } from "./sequence-runner";
import type { FlowDefinitionV1 } from "./types";

vi.mock("../mailer", () => ({ sendEmail: vi.fn().mockResolvedValue({ delivered: true }) }));

const TOKEN_KEY = "a".repeat(64);
const WORKSPACE = "workspace_a";

/** Two accounts; after a downgrade the plan only has room for ig_1. */
async function seed() {
  const reply = (type: "message" | "comment", action: FlowDefinitionV1["actions"][number]) => ({
    version: 1, trigger: { type, match: "any", keywords: [], ...(type === "comment" ? { mediaIds: [] } : {}) }, conditions: [], actions: [action],
  }) as FlowDefinitionV1;
  const row = (id: string, definition: FlowDefinitionV1, rest = {}) => ({
    id, workspaceId: WORKSPACE, name: id, status: "ACTIVE" as const, version: 1, priority: 0, definition,
    createdAt: new Date(1).toISOString(), updatedAt: new Date(1).toISOString(), ...rest,
  });
  const repository = createMemoryRepository([
    // Without an account of its own it answers on all of them, so a downgrade leaves it on.
    row("everywhere", { ...reply("message", { type: "send_text", text: "Automated reply" }), followUps: [{ delayMinutes: 60, text: "Still there?" }] }),
    ...["page_1", "page_2"].map((facebookPageId) =>
      row(facebookPageId, reply("comment", { type: "private_reply", text: "Thanks!" }), { provider: "FACEBOOK", facebookPageId })),
  ]);
  const sealed = { accessTokenEncrypted: sealSecret("access-token", TOKEN_KEY), status: "CONNECTED" as const };
  await repository.upsertConnection({ workspaceId: WORKSPACE, igUserId: "ig_1", username: "first", ...sealed });
  await repository.upsertConnection({ workspaceId: WORKSPACE, igUserId: "ig_2", username: "second", ...sealed, planLimitedAt: new Date().toISOString() } as never);
  await repository.upsertFacebookPage({ workspaceId: WORKSPACE, pageId: "page_1", pageName: "Shop", ...sealed });
  await repository.upsertFacebookPage({ workspaceId: WORKSPACE, pageId: "page_2", pageName: "Second", ...sealed, planLimitedAt: new Date().toISOString() } as never);
  const client = {
    sendPrivateReply: vi.fn().mockResolvedValue({ message_id: "private_1" }),
    sendDirectMessage: vi.fn().mockResolvedValue({ message_id: "direct_1" }),
    replyToComment: vi.fn().mockResolvedValue({ id: "public_1" }),
    sendQuickReply: vi.fn().mockResolvedValue({ message_id: "quick_1" }),
    getUserFollowStatus: vi.fn().mockResolvedValue({ isUserFollowingBusiness: true }),
    getMedia: vi.fn(),
  } as unknown as AutomationRunnerClient & { sendDirectMessage: ReturnType<typeof vi.fn> };
  const options = { client, tokenEncryptionKey: TOKEN_KEY, campaignsEnabled: true };
  const message = (accountId: string, text: string, id = `event_${accountId}`) => processNormalizedEvent(
    { id, accountId, type: "message.received", text, recipientId: `person_${accountId}`, timestamp: Date.now() }, repository, options,
  );
  return { repository, client, options, message };
}

describe("an account the plan has no room for", () => {
  it("answers nobody, while the other one goes on", async () => {
    const { repository, client, message } = await seed();
    await expect(message("ig_2", "hello")).resolves.toMatchObject({ sent: 0 });
    expect(client.sendDirectMessage).not.toHaveBeenCalled();
    // People who write are still in Contacts, ready for when it answers again.
    expect(await repository.getContact(WORKSPACE, "ig_2", "person_ig_2")).not.toBeNull();
    await expect(message("ig_1", "hello")).resolves.toMatchObject({ sent: 1 });
  });

  it("still takes a stop word seriously", async () => {
    const { repository, message } = await seed();
    await message("ig_2", "STOP");
    expect((await repository.getContact(WORKSPACE, "ig_2", "person_ig_2"))?.suppressedAt).toBeTruthy();
  });

  it("sends no reminder, no broadcast, and holds a sequence", async () => {
    const { repository, client, options, message } = await seed();
    await message("ig_2", "hello");

    const reminderKey = deliveryKeys.followUp("everywhere", "event_ig_2", 0);
    const reminder = { deliveryKey: reminderKey, workspaceId: WORKSPACE, automationId: "everywhere", instagramAccountId: "ig_2", recipientId: "person_ig_2", delayMinutes: 60, message: { type: "text" as const, text: "Still there?" } };
    await processFlowFollowUp(reminder, repository, options);
    expect(await repository.getOutboundDelivery(reminderKey)).toMatchObject({ state: "FAILED", lastError: ACCOUNT_OVER_LIMIT });

    const broadcast = await repository.createBroadcast(WORKSPACE, { name: "News", text: "Big news!", segment: "all_contacts", total: 1 });
    const deliveryKey = deliveryKeys.broadcastRecipient(broadcast.id, "ig_2", "person_ig_2");
    await repository.ensureOutboundDelivery({ deliveryKey, workspaceId: WORKSPACE, broadcastId: broadcast.id, instagramAccountId: "ig_2", recipientId: "person_ig_2", kind: "BROADCAST_RECIPIENT", payload: { type: "text", text: "Big news!" } });
    await processBroadcastSend({ deliveryKey, broadcastId: broadcast.id, workspaceId: WORKSPACE, igAccountId: "ig_2", igScopedUserId: "person_ig_2" }, repository, options);
    expect(await repository.getOutboundDelivery(deliveryKey)).toMatchObject({ state: "FAILED", lastError: ACCOUNT_OVER_LIMIT });

    const contact = await repository.getContact(WORKSPACE, "ig_2", "person_ig_2");
    const sequence = await repository.createSequence(WORKSPACE, { name: "Nurture", status: "ACTIVE", steps: [{ id: "step_1", delayHours: 0, text: "Hello" }] });
    await repository.enrollContactInSequence(WORKSPACE, sequence.id, contact!.id, 0, new Date().toISOString());
    await expect(processDueSequences(repository, options)).resolves.toMatchObject({ sent: 0, cancelled: 0, failed: 0 });
    expect(await repository.listDueSequenceSends(new Date().toISOString(), 10)).toHaveLength(0);
    expect(await repository.listDueSequenceSends(new Date(Date.now() + 61 * 60_000).toISOString(), 10)).toHaveLength(1);

    expect(client.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("answers no comments on a Page either", async () => {
    const { repository } = await seed();
    const postCommentReply = vi.fn().mockResolvedValue({ id: "reply_1" });
    const comment = (pageId: string) => processNormalizedFacebookEvent(
      { id: `fb_${pageId}`, type: "comment.created", pageId, postId: "post_1", commentId: `comment_${pageId}`, senderId: "fan", text: "hi", timestamp: Date.now() } as never,
      repository, { client: { postCommentReply } as never, tokenEncryptionKey: TOKEN_KEY },
    );
    await expect(comment("page_2")).resolves.toMatchObject({ sent: 0, failed: 0 });
    expect(postCommentReply).not.toHaveBeenCalled();
    await expect(comment("page_1")).resolves.toMatchObject({ sent: 1 });
  });
});
