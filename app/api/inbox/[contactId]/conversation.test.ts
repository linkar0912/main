import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AutomationRepository } from "@/src/lib/repository";

const mocks = vi.hoisted(() => ({ repository: undefined as unknown, user: "user_me", send: vi.fn(), unseal: vi.fn() }));

vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: async () => ({ workspaceId: "workspace_1", userId: mocks.user, email: `${mocks.user}@example.test` }) }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => mocks.repository }));
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => ({ metaApiVersion: "v25.0", metaTokenEncryptionKey: "test-key" }) }));
vi.mock("@/src/lib/security/secrets", () => ({ unsealSecret: mocks.unseal }));
vi.mock("@/src/lib/entitlements/service", async (original) => ({
  ...await original<typeof import("@/src/lib/entitlements/service")>(), getEntitlementService: () => ({ getMonthlyDeliveryLimit: async () => null }),
}));
vi.mock("@/src/lib/meta/client", async (original) => ({
  ...await original<typeof import("@/src/lib/meta/client")>(), MetaClient: class { sendDirectMessage = mocks.send; },
}));

import { processManualReplyEcho } from "@/src/lib/automation/manual-reply";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import { MetaApiError } from "@/src/lib/meta/client";
import { META_ERROR_REASONS } from "@/src/lib/meta/errors";
import { GET as LIST_ASSIGNED } from "../assigned/route";
import { GET, PATCH, POST } from "./route";

let repository: AutomationRepository;
let contactId = "";

async function writes(text: string, at = Date.now()) {
  contactId = (await repository.touchContact("workspace_1", "ig_1", "person_1", new Date(at).toISOString())).record.id;
  await repository.recordWebhookEvent("workspace_1", {
    providerEventId: `${at}:${text}`, eventType: "message.received", receivedAt: new Date(at).toISOString(),
    payload: { accountId: "ig_1", recipientId: "person_1", text, timestamp: at, senderUsername: "asha" },
  });
}
const connect = (status: "CONNECTED" | "EXPIRED" = "CONNECTED") => repository.upsertConnection({
  workspaceId: "workspace_1", igUserId: "ig_1", username: "corner.cafe", accessTokenEncrypted: "sealed", status,
});
const context = () => ({ params: Promise.resolve({ contactId }) });
async function read() {
  return (await (await GET(new Request(`http://localhost/api/inbox/${contactId}`), context())).json()).data as {
    contact: Record<string, unknown>; messages: Array<{ text: string; status: string; error?: string; clientKey?: string; at: string; direction: string }>;
  };
}
async function reply(text = "Yes, it is back", key = "key_1") {
  const response = await POST(new Request(`http://localhost/api/inbox/${contactId}`, {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ text }),
  }), context());
  return { status: response.status, ...(await response.json()) as { error?: string; outcome?: string; data?: { message: { id: string; at: string }; pause?: unknown } } };
}
async function change(body: unknown) {
  const response = await PATCH(new Request(`http://localhost/api/inbox/${contactId}`, { method: "PATCH", body: JSON.stringify(body) }), context());
  return { status: response.status, ...(await response.json()) as { error?: string; data?: { contact?: { assigneeUserId?: string } } } };
}

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  mocks.user = "user_me";
  mocks.send.mockReset().mockResolvedValue({ message_id: "mid_1" });
  mocks.unseal.mockReset().mockReturnValue("token");
  repository = createMemoryRepository();
  mocks.repository = repository;
  await connect();
  await writes("Is the blue kurta back?", Date.now() - 60_000);
});

describe("a reply that did not go out", () => {
  it("can be sent again under the same key once Instagram accepts it", async () => {
    mocks.send.mockRejectedValueOnce(new MetaApiError(META_ERROR_REASONS.tokenExpired, 400, true, false, 190));
    expect(await reply()).toMatchObject({ status: 502, outcome: "refused", error: META_ERROR_REASONS.tokenExpired });
    expect((await read()).messages.at(-1)).toMatchObject({ text: "Yes, it is back", status: "failed", error: META_ERROR_REASONS.tokenExpired, clientKey: "key_1" });
    // Still disconnected: nothing is tried.
    expect(await reply()).toMatchObject({ status: 409, error: "The Instagram account is not connected" });
    expect(mocks.send).toHaveBeenCalledTimes(1);

    await connect();
    await writes("Hello?", Date.now() + 5);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await reply()).toMatchObject({ status: 201 });
    expect(mocks.send).toHaveBeenCalledTimes(2);
    // It stands where it was finally said, once.
    expect((await read()).messages.map(({ text, status }) => [text, status])).toEqual([
      ["Is the blue kurta back?", "received"], ["Hello?", "received"], ["Yes, it is back", "sent"],
    ]);
    expect((await reply()).data!.message.id).toBe((await reply()).data!.message.id);
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["no answer", () => new MetaApiError("Meta API request failed", 0)],
    ["a broken answer", () => new MetaApiError(META_ERROR_REASONS.temporary, 503)],
    ["a gateway timeout", () => new MetaApiError(META_ERROR_REASONS.temporary, 504)],
  ])("is never sent a second time when Instagram may have received it: %s", async (_name, failure) => {
    mocks.send.mockRejectedValueOnce(failure());
    const first = await reply();
    expect(first).toMatchObject({ status: 502, outcome: "unconfirmed", error: expect.stringContaining("Linkar won’t send it again") });
    for (let again = 0; again < 3; again += 1) expect(await reply()).toEqual(first);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect((await read()).messages.at(-1)).toMatchObject({ status: "unknown", error: first.error, clientKey: "key_1" });
  });

  it("does not promise that Linkar tries again by itself", async () => {
    mocks.send.mockRejectedValue(new MetaApiError(META_ERROR_REASONS.rateLimited, 400, true, true, 613));
    const { error } = await reply();
    expect(error).toBe("Instagram is limiting how fast messages can go out right now. Try again in a few minutes.");
  });

  it("goes out once when it is pressed twice at the same moment", async () => {
    let accept: (value: unknown) => void = () => undefined;
    mocks.send.mockImplementation(() => new Promise((resolve) => { accept = resolve; }));
    const first = reply();
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
    expect(await reply()).toMatchObject({ status: 409, outcome: "sending" });
    accept({ message_id: "mid_1" });
    expect((await first).status).toBe(201);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("is reported as sent when only the answer was lost, whatever has changed since", async () => {
    const sent = await reply();
    await repository.suppressContact("workspace_1", "ig_1", "person_1", new Date(Date.now() + 1_000).toISOString());
    await connect("EXPIRED");
    const again = (await reply()).data!.message;
    // The stored time is the send's, a few milliseconds before the first answer's.
    expect(again).toEqual({ ...sent.data!.message, at: expect.any(String) });
    expect(Math.abs(Date.parse(again.at) - Date.parse(sent.data!.message.at))).toBeLessThan(1_000);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("is one message once Instagram reports it after all, and one typed there is not taken for it", async () => {
    mocks.send.mockRejectedValueOnce(new MetaApiError("Meta API request failed", 0));
    await reply("Yes, it is back", "key_1");
    const appears = (text: string, messageId: string, receivedAt = Date.now()) => processManualReplyEcho({
      accountId: "ig_1", recipientId: "person_1", messageId, text, timestamp: receivedAt, receivedAt,
    }, repository);
    await appears("Yes, it is back", "mid_late");
    await appears("In every size", "mid_app", Date.now() + 1_000);
    expect((await read()).messages.slice(1)).toMatchObject([
      { text: "Yes, it is back", status: "sent", clientKey: "key_1" }, { text: "In every size", status: "sent" },
    ]);
    expect((await read()).messages.at(-1)).not.toHaveProperty("clientKey");
  });

  it("says so when the saved connection cannot be read, without calling Instagram", async () => {
    mocks.unseal.mockImplementation(() => { throw new Error("bad key"); });
    expect(await reply()).toMatchObject({ status: 409, error: "The Instagram account has to be connected again in Settings" });
    expect(mocks.send).not.toHaveBeenCalled();
    expect((await read()).messages).toHaveLength(1);
  });
});

describe("someone who opted out", () => {
  it("can be answered by hand once they write again, and automations stay off", async () => {
    await writes("STOP", Date.now() + 10);
    await repository.suppressContact("workspace_1", "ig_1", "person_1", new Date(Date.now() + 5).toISOString());
    expect(await reply()).toMatchObject({ status: 409, error: expect.stringContaining("opted out") });
    expect(mocks.send).not.toHaveBeenCalled();

    await writes("I want to order 2 pieces", Date.now() + 20);
    expect((await read()).contact).toMatchObject({ optedOut: true, canMessage: true });
    expect((await reply()).status).toBe(201);
    expect((await repository.getContactById("workspace_1", contactId))!.suppressedAt).toBeDefined();
  });
});

describe("the person beside the conversation", () => {
  it("comes with it, so a chat outside the list can be opened", async () => {
    expect((await read()).contact).toMatchObject({ id: contactId, username: "asha", canMessage: true, unread: true, accountId: "ig_1", lastMessageDirection: "inbound" });
  });

  it("shows who paused automations, and a reply does not shorten a handoff", async () => {
    const sent = await reply();
    const pause = { kind: "manual_reply", byUserId: "user_me", since: sent.data!.message.at };
    expect(sent.data!.pause).toMatchObject(pause);
    expect((await read()).contact.pause).toMatchObject(pause);

    await repository.pauseContactAutomations("workspace_1", "ig_1", "person_1", "9999-12-31T00:00:00.000Z", "Wants a refund", { userId: "user_ravi" });
    const handedOver = { kind: "handoff", byUserId: "user_ravi", reason: "Wants a refund" };
    expect((await reply("One moment", "key_2")).data!.pause).toMatchObject(handedOver);
    const { pause: shown } = (await read()).contact as { pause: { until?: string } };
    expect(shown).toMatchObject(handedOver);
    expect(shown.until).toBeUndefined();
  });
});

describe("giving a chat to a teammate", () => {
  beforeEach(async () => {
    for (const user of ["user_me", "user_ravi", "user_zoya"]) await repository.addMember("workspace_1", `${user}@example.test`, "MEMBER", user);
  });
  const assigned = async (user: string) => {
    mocks.user = user;
    return (await (await LIST_ASSIGNED(new Request("http://localhost/api/inbox/assigned"))).json()).data as Array<Record<string, unknown>>;
  };

  it("tells them in the app until they open it", async () => {
    expect((await change({ action: "set_assignment", assigneeUserId: "user_ravi", from: null })).status).toBe(200);
    expect(await assigned("user_ravi")).toEqual([{ contactId, username: "asha", by: "user_me@example.test", createdAt: expect.any(String) }]);
    expect(await assigned("user_me")).toEqual([]);

    mocks.user = "user_zoya";
    await change({ action: "assignment_seen" });
    expect(await assigned("user_ravi")).toHaveLength(1);
    await change({ action: "assignment_seen" });
    expect(await assigned("user_ravi")).toEqual([]);
  });

  it("does not tell someone who takes a chat themselves", async () => {
    await change({ action: "set_assignment", assigneeUserId: "user_me" });
    expect(await assigned("user_me")).toEqual([]);
  });

  it("does not overrule a teammate who was faster", async () => {
    await change({ action: "set_assignment", assigneeUserId: "user_ravi", from: null });
    const late = await change({ action: "set_assignment", assigneeUserId: "user_zoya", from: null });
    expect(late).toMatchObject({ status: 409, error: "Someone else changed the owner meanwhile. This chat is with user_ravi@example.test now.", data: { contact: { assigneeUserId: "user_ravi" } } });
    expect((await change({ action: "set_assignment", assigneeUserId: null, from: "user_ravi" })).status).toBe(200);
    expect((await change({ action: "set_assignment", assigneeUserId: "user_nobody", from: null })).status).toBe(400);
  });
});
