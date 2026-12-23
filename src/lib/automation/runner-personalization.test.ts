import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowDefinition } from "./types";
import type { NormalizedEvent } from "./types";
import { createMemoryRepository } from "../memory-repository";
import { sealSecret } from "../security/secrets";
import { processNormalizedEvent, type AutomationRunnerClient } from "./runner";
import { withLine } from "@/src/test/linkar-line";

// Comments must be < 7 days old for Meta to accept a private reply.
const RECENT_COMMENT_AT = Date.now();

const TOKEN_KEY = "a".repeat(64);

vi.mock("../queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queue")>()),
  enqueueFlowFollowUps: vi.fn().mockResolvedValue(1),
}));

const { enqueueFlowFollowUps } = await import("../queue");

function runnerClient(): AutomationRunnerClient {
  return {
    sendPrivateReply: vi.fn().mockResolvedValue({ message_id: "pr_1" }),
    sendDirectMessage: vi.fn().mockResolvedValue({ message_id: "dm_1" }),
    replyToComment: vi.fn(),
    sendQuickReply: vi.fn(),
    getUserFollowStatus: vi.fn(),
    getMedia: vi.fn(),
  };
}

async function seed(definition: FlowDefinition) {
  const repository = createMemoryRepository([
    {
      id: "automation_1",
      workspaceId: "workspace_a",
      name: "Personalized",
      status: "ACTIVE",
      version: definition.version,
      priority: 0,
      definition,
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

describe("personalization tokens and follow-up scheduling", () => {
  beforeEach(() => {
    vi.mocked(enqueueFlowFollowUps).mockClear();
  });

  it("fills {username}, {keyword}, and {media} on a comment private reply", async () => {
    const repository = await seed({
      version: 1,
      trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: [] },
      conditions: [],
      actions: [{ type: "private_reply", text: "Thanks {username}! The {keyword} for {media} is on its way." }],
    });
    const client = runnerClient();
    const event: NormalizedEvent = {
      id: "comment_1",
      accountId: "ig_1",
      type: "comment.created",
      text: "guide please",
      commentId: "comment_1",
      mediaId: "media_9",
      recipientId: "person_1",
      senderUsername: "ravi",
      timestamp: RECENT_COMMENT_AT,
    };

    const result = await processNormalizedEvent(event, repository, {
      client,
      tokenEncryptionKey: TOKEN_KEY,
    });

    expect(result).toMatchObject({ sent: 1 });
    expect(client.sendPrivateReply).toHaveBeenCalledWith(
      expect.anything(),
      "comment_1",
      withLine("Thanks ravi! The guide for your post is on its way."),
    );
  });

  it("degrades {username} to 'there' when the webhook has no handle", async () => {
    const repository = await seed({
      version: 1,
      trigger: { type: "message", match: "any", keywords: [] },
      conditions: [],
      actions: [{ type: "send_text", text: "Hi {username}! Welcome." }],
    });
    const client = runnerClient();
    const event: NormalizedEvent = {
      id: "message_1",
      accountId: "ig_1",
      type: "message.received",
      text: "hello",
      recipientId: "person_2",
      timestamp: RECENT_COMMENT_AT,
    };

    await processNormalizedEvent(event, repository, { client, tokenEncryptionKey: TOKEN_KEY });

    expect(client.sendDirectMessage).toHaveBeenCalledWith(
      expect.anything(),
      "person_2",
      expect.objectContaining({ type: "text", text: withLine("Hi there! Welcome.") }),
    );
  });

  it("schedules rendered follow-up jobs after a successful DM flow", async () => {
    const repository = await seed({
      version: 1,
      trigger: { type: "message", match: "keyword", keywords: ["offer"] },
      conditions: [],
      actions: [{ type: "send_text", text: "Offer for {username}" }],
      followUps: [{ delayMinutes: 1440, text: "Still interested, {username}?", buttonLabel: "Claim", url: "https://example.com/o" }],
    });
    const client = runnerClient();
    const event: NormalizedEvent = {
      id: "message_2",
      accountId: "ig_1",
      type: "message.received",
      text: "offer",
      recipientId: "person_3",
      timestamp: RECENT_COMMENT_AT,
    };

    const result = await processNormalizedEvent(event, repository, {
      client,
      tokenEncryptionKey: TOKEN_KEY,
    });

    expect(result).toMatchObject({ sent: 1 });
    expect(vi.mocked(enqueueFlowFollowUps)).toHaveBeenCalledTimes(1);
    const jobs = vi.mocked(enqueueFlowFollowUps).mock.calls[0][0];
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      automationId: "automation_1",
      recipientId: "person_3",
      delayMinutes: 1440,
      message: { type: "button", text: "Still interested, there?", buttonLabel: "Claim", url: "https://example.com/o" },
    });
  });

  describe("the moment from which a message counts as a reply", () => {
    const offer: FlowDefinition = {
      version: 1,
      trigger: { type: "message", match: "keyword", keywords: ["offer"] },
      conditions: [],
      actions: [{ type: "send_text", text: "20% off" }, { type: "send_text", text: "Until Sunday" }],
      followUps: [{ delayMinutes: 60, text: "Still interested?" }],
    };
    const event = (timestamp: number): NormalizedEvent => ({ id: "message_4", accountId: "ig_1", type: "message.received", text: "offer", recipientId: "person_5", timestamp });
    const answeredAt = () => vi.mocked(enqueueFlowFollowUps).mock.calls.at(-1)![0][0].answeredAt!;

    it("is when the first message goes out, not when the reminder is scheduled after the last", async () => {
      const repository = await seed(offer);
      const client = runnerClient();
      let first = 0;
      vi.mocked(client.sendDirectMessage).mockImplementation(async () => {
        first ||= Date.now();
        await new Promise((done) => setTimeout(done, 15));
        return { message_id: "dm_1" };
      });
      await processNormalizedEvent(event(Date.now() - 1_000), repository, { client, tokenEncryptionKey: TOKEN_KEY });
      expect(client.sendDirectMessage).toHaveBeenCalledTimes(2);
      expect(answeredAt()).toBeLessThanOrEqual(first);
    });

    it("stays the same when the job is tried again", async () => {
      const repository = await seed(offer);
      const client = runnerClient();
      vi.mocked(enqueueFlowFollowUps).mockRejectedValueOnce(new Error("the queue is not there"));
      const mine = event(Date.now() - 1_000);
      await expect(processNormalizedEvent(mine, repository, { client, tokenEncryptionKey: TOKEN_KEY })).rejects.toThrow();
      const { sentAt } = (await repository.getOutboundDelivery("automation:automation_1:event:message_4:action:0"))!;
      await new Promise((done) => setTimeout(done, 15));
      await processNormalizedEvent(mine, repository, { client, tokenEncryptionKey: TOKEN_KEY });
      expect(client.sendDirectMessage).toHaveBeenCalledTimes(2);
      expect(answeredAt()).toBe(Date.parse(sentAt!));
    });

    it("is never before the message that was answered, should the clocks differ", async () => {
      const repository = await seed(offer);
      const ahead = Date.now() + 5_000;
      await processNormalizedEvent(event(ahead), repository, { client: runnerClient(), tokenEncryptionKey: TOKEN_KEY });
      expect(answeredAt()).toBe(ahead);
    });
  });

  it("does not schedule follow-ups when the flow defines none", async () => {
    const repository = await seed({
      version: 1,
      trigger: { type: "message", match: "any", keywords: [] },
      conditions: [],
      actions: [{ type: "send_text", text: "Hello" }],
    });
    const client = runnerClient();

    await processNormalizedEvent({
      id: "message_3",
      accountId: "ig_1",
      type: "message.received",
      text: "hi",
      recipientId: "person_4",
      timestamp: RECENT_COMMENT_AT,
    }, repository, { client, tokenEncryptionKey: TOKEN_KEY });

    expect(vi.mocked(enqueueFlowFollowUps)).not.toHaveBeenCalled();
  });
});
