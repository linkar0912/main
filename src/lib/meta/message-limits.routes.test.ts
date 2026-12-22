import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowDefinition } from "../automation/types";
import { createMemoryRepository } from "../memory-repository";

const session = { userId: "user_1", email: "owner@linkar.in", workspaceId: "workspace_1" };
const sendDirectMessage = vi.hoisted(() => vi.fn());
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: async () => session }));
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => ({ metaApiVersion: "v25.0", metaTokenEncryptionKey: "test-key", platformOwnerUserIds: [] }) }));
vi.mock("@/src/lib/security/secrets", () => ({ unsealSecret: () => "plain-token" }));
vi.mock("@/src/lib/meta/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client")>()),
  MetaClient: class { sendDirectMessage = sendDirectMessage; },
}));
let repository = createMemoryRepository();
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));
vi.mock("@/src/lib/entitlements/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../entitlements/service")>()),
  getEntitlementService: () => ({
    assertEntitled: async () => 20,
    getMonthlyDeliveryLimit: async () => null,
    getEffectiveEntitlements: async () => ({ monthlyBroadcastLimit: 4 }),
  }),
}));

const automations = await import("@/app/api/automations/route");
const automation = await import("@/app/api/automations/[id]/route");
const sequences = await import("@/app/api/sequences/route");
const sequence = await import("@/app/api/sequences/[id]/route");
const broadcasts = await import("@/app/api/broadcasts/route");
const inbox = await import("@/app/api/inbox/[contactId]/route");

/** 417 letters, 1,077 bytes: under the old limit, over Instagram's. */
const HINDI = `${"नमस्ते दोस्त ".repeat(32)}a`;

function request(method: string, body: unknown) {
  return new Request("http://localhost/api", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
const withId = <Key extends string>(key: Key, id: string) => ({ params: Promise.resolve({ [key]: id } as Record<Key, string>) });

function reply(text: string): FlowDefinition {
  return { version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text }] };
}
function withButton(text: string, buttonLabel = "Open"): FlowDefinition {
  return { ...reply(""), version: 1, actions: [{ type: "send_button", text, buttonLabel, url: "https://example.com" }] } as FlowDefinition;
}

beforeEach(async () => {
  sendDirectMessage.mockReset().mockResolvedValue({ message_id: "mid_1", recipient_id: "person_1" });
  repository = createMemoryRepository();
  await repository.ensureWorkspace("workspace_1", "owner@linkar.in");
  await repository.upsertConnection({ workspaceId: "workspace_1", igUserId: "ig_1", username: "shop", accessTokenEncrypted: "sealed", status: "CONNECTED" });
});

describe("a message Instagram would refuse", () => {
  const create = (definition: FlowDefinition) =>
    automations.POST(request("POST", { provider: "INSTAGRAM", name: "Reply", status: "ACTIVE", instagramAccountId: "ig_1", definition }));

  it.each([
    ["a Hindi message over 1,000 bytes", reply(HINDI), /^This message is too long for Instagram\. Remove about \d+ characters\.$/],
    ["a button message over 640 characters", withButton("a".repeat(641)), /^This message is too long for Instagram\. Remove 1 character\.$/],
    ["a button of 27 characters", withButton("Hi", "Download the complete guide"), /^Button text must be 20 characters or fewer\.$/],
  ])("is not saved as an automation: %s", async (_name, definition, sentence) => {
    const response = await create(definition);

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(sentence);
    expect(await repository.listAutomations("workspace_1")).toEqual([]);
  });

  it("saves what just fits", async () => {
    expect((await create(withButton("a".repeat(640), "a".repeat(20)))).status).toBe(201);
    expect((await create(reply("a".repeat(1_000)))).status).toBe(201);
  });

  it("leaves an automation from before alone, and says what to shorten when it is edited", async () => {
    const saved = await repository.createAutomation("workspace_1", { name: "Old", definition: withButton("a".repeat(900)), instagramAccountId: "ig_1", status: "ACTIVE" });
    const patch = (body: unknown) => automation.PATCH(request("PATCH", body), withId("id", saved.id));

    expect((await patch({ status: "PAUSED" })).status).toBe(200);
    expect((await patch({ status: "ACTIVE" })).status).toBe(200);
    expect((await patch({ name: "Old one" })).status).toBe(200);

    const edited = await patch({ definition: withButton("a".repeat(800)) });
    expect(edited.status).toBe(400);
    expect((await edited.json()).error).toBe("This message is too long for Instagram. Remove 160 characters.");
    expect((await patch({ definition: withButton("a".repeat(600)) })).status).toBe(200);
  });

  it("is not saved as a step of a sequence", async () => {
    const steps = (text: string) => [{ id: "step_1", delayHours: 0, text: "Hi" }, { id: "step_2", delayHours: 2, text }];
    const refused = await sequences.POST(request("POST", { name: "Course", status: "DRAFT", steps: steps(HINDI) }));
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatch(/^steps 2 text: This message is too long for Instagram\. Remove about \d+ characters\.$/);

    const old = await repository.createSequence("workspace_1", { name: "Old", status: "PAUSED", steps: steps(HINDI) });
    expect((await sequence.PATCH(request("PATCH", { status: "ACTIVE" }), withId("id", old.id))).status).toBe(200);
    expect((await sequence.PATCH(request("PATCH", { steps: steps(HINDI) }), withId("id", old.id))).status).toBe(400);
  });

  it("is not sent as a broadcast, counting the line about STOP that is added to it", async () => {
    const create = (text: string) => broadcasts.POST(request("POST", { name: "Offer", text, segment: "all_contacts" }));

    const refused = await create("a".repeat(970));
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe("text: This message is too long for Instagram. Remove 6 characters.");
    expect((await create(HINDI)).status).toBe(400);
    expect((await create("a".repeat(964))).status).toBe(201);
    // One that says it already gets no second line.
    expect((await create(`${"a".repeat(980)} Reply STOP`)).status).toBe(201);
  });

  it("is not sent from the Inbox", async () => {
    const at = new Date().toISOString();
    const stored = await repository.recordInboundEvent({
      instagramAccountId: "ig_1", providerEventId: "mid_in", eventType: "message.received", receivedAt: at,
      payload: { accountId: "ig_1", recipientId: "person_1", text: "Hi" },
      contact: { igScopedUserId: "person_1", seenAt: at },
    });
    const send = (text: string) => inbox.POST(request("POST", { text }), withId("contactId", stored!.contact!.record.id));

    const refused = await send(HINDI);
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatch(/^This message is too long for Instagram\. Remove about \d+ characters\.$/);
    expect(sendDirectMessage).not.toHaveBeenCalled();
    expect((await send("न".repeat(333))).status).toBe(201);
  });
});
