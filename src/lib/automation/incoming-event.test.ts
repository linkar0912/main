import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "../memory-repository";
import { sealSecret } from "../security/secrets";
import { inboundEvent } from "./incoming-event";
import { isRetryableAutomationError, processNormalizedEvent, type AutomationRunnerClient } from "./runner";
import type { NormalizedEvent } from "./types";
import { withLine } from "@/src/test/linkar-line";

vi.mock("server-only", () => ({}));

const key = randomBytes(32).toString("hex");
const WORKSPACE = "workspace_a";
const ACCOUNT = "ig_1";
const PERSON = "person_1";
const NOTHING = { matched: 0, sent: 0, skipped: 0, failed: 0 };

let repository: ReturnType<typeof createMemoryRepository>;
let sent: Array<{ to: string; text: string }>;
let client: AutomationRunnerClient;

const connect = (status: "CONNECTED" | "EXPIRED") => repository.upsertConnection({
  workspaceId: WORKSPACE, igUserId: ACCOUNT, username: "studio", accessTokenEncrypted: sealSecret("token", key), status,
});
const message = (id: string, text: string, extra: Partial<NormalizedEvent> = {}): NormalizedEvent => ({
  id, accountId: ACCOUNT, type: "message.received", text, recipientId: PERSON, timestamp: Date.now(), ...extra,
});
const run = (event: NormalizedEvent) => processNormalizedEvent(event, repository, { client, tokenEncryptionKey: key });
const inbox = async () => (await repository.listInboxContacts(WORKSPACE, { limit: 10, sort: "newest", now: new Date().toISOString() })).rows;

beforeEach(async () => {
  repository = createMemoryRepository();
  await repository.ensureWorkspace(WORKSPACE, "owner@example.test", "user_owner");
  await connect("CONNECTED");
  for (const [name, trigger] of [
    ["Price by message", { type: "message", match: "keyword", keywords: ["price"] }],
    ["Price by comment", { type: "comment", match: "keyword", keywords: ["price"], mediaIds: [] }],
  ] as const) {
    await repository.createAutomation(WORKSPACE, {
      provider: "INSTAGRAM", name, status: "ACTIVE", instagramAccountId: ACCOUNT,
      definition: { version: 1, trigger: { ...trigger, keywords: ["price"] } as never, conditions: [], actions: [{ type: trigger.type === "comment" ? "private_reply" : "send_text", text: "Prices start at 499" }] },
    });
  }
  sent = [];
  const answer = async (_connection: unknown, to: string, content: unknown) => {
    sent.push({ to, text: typeof content === "string" ? content : (content as { text: string }).text });
    return { message_id: `sent_${sent.length}` };
  };
  client = { sendDirectMessage: answer, sendPrivateReply: answer } as unknown as AutomationRunnerClient;
});

describe("storing what comes in", () => {
  it.each([
    ["message", message("mid_1", "price?")],
    ["comment", { id: "comment_1", accountId: ACCOUNT, type: "comment.created", text: "price?", commentId: "comment_1", mediaId: "media_1", recipientId: PERSON, timestamp: Date.now() }],
  ] satisfies Array<[string, NormalizedEvent]>)("answers a %s only once it is stored, and the retry answers once", async (_kind, event) => {
    vi.spyOn(repository, "recordWebhookEvent").mockRejectedValueOnce(new Error("database unavailable"));

    const failure = await run(event).catch((error: unknown) => error);
    // The webhook route asks Meta to send it again when there is no queue.
    expect(isRetryableAutomationError(failure)).toBe(true);
    expect(sent).toEqual([]);

    await run(event);
    await run(event);
    expect(sent).toHaveLength(1);
    expect(await repository.listRecentWebhookEvents(WORKSPACE, 5)).toMatchObject([{ providerEventId: event.id }]);
  });

  it("knows a first message from a later one, also when the job runs again", async () => {
    await repository.createAutomation(WORKSPACE, {
      provider: "INSTAGRAM", name: "Welcome", status: "ACTIVE", instagramAccountId: ACCOUNT,
      definition: { version: 1, trigger: { type: "first_contact" }, conditions: [], actions: [{ type: "send_text", text: "Welcome!" }] },
    });
    const first = message("mid_1", "hi", { timestamp: Date.now() - 60_000 });
    vi.spyOn(repository, "claimExecution").mockRejectedValueOnce(new Error("database unavailable"));

    await expect(run(first)).rejects.toThrow("database unavailable");
    await run(first);
    await run(message("mid_2", "hi again"));

    expect(sent.map(({ text }) => text)).toEqual([withLine("Welcome!")]);
  });

  it("keeps a message with characters the database refuses: half an emoji, a zero character", () => {
    const { payload } = inboundEvent(message("mid_1", "Hi \ud83d and\u0000 bye", { senderUsername: "asha\u0000" }), 0);

    expect(payload).toMatchObject({ text: "Hi \ufffd and bye", senderUsername: "asha" });
    expect(inboundEvent(message("mid_1", "नमस्ते 👋"), 0).payload.text).toBe("नमस्ते 👋");
  });
});

describe("while the connection has expired", () => {
  beforeEach(() => connect("EXPIRED"));

  it("keeps the message for the inbox and does not answer it, then or later", async () => {
    const event = message("mid_1", "price?");

    expect(await run(event)).toEqual(NOTHING);

    expect(await inbox()).toMatchObject([{ preview: "price?", unread: true }]);
    expect(sent).toEqual([]);

    await connect("CONNECTED");
    expect(await inbox()).toHaveLength(1);
    expect(sent).toEqual([]);
    // The next message is answered as usual.
    await run(message("mid_2", "price please"));
    expect(sent).toHaveLength(1);
  });

  it("stops writing to somebody who says STOP", async () => {
    await run(message("mid_1", "STOP"));

    expect(await repository.getContact(WORKSPACE, ACCOUNT, PERSON)).toMatchObject({ suppressedAt: expect.any(String) });
    expect(sent).toEqual([]);

    await connect("CONNECTED");
    await run(message("mid_2", "price"));
    expect(sent).toEqual([]);
  });
});

describe("STOP", () => {
  it("is stored, honoured and answered once", async () => {
    await run(message("mid_1", "STOP"));
    await run(message("mid_1", "STOP"));

    expect(sent).toEqual([{ to: PERSON, text: expect.stringContaining("won't receive any more") }]);
    expect(await inbox()).toMatchObject([{ preview: "STOP" }]);
  });
});
