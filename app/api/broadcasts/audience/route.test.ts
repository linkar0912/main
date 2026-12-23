import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";

const mocks = vi.hoisted(() => ({ getValidatedSession: vi.fn() }));
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
let repository = createMemoryRepository();
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));
vi.mock("@/src/lib/entitlements/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/entitlements/service")>()),
  getEntitlementService: () => ({
    getEffectiveEntitlements: async () => ({ monthlyBroadcastLimit: 10 }),
    getMonthlyDeliveryLimit: async () => 1_000,
  }),
}));

const { GET } = await import("./route");
const ask = (query: string) => GET(new Request(`http://localhost/api/broadcasts/audience?${query}`));

describe("checking a broadcast before it is confirmed", () => {
  beforeEach(async () => {
    repository = createMemoryRepository();
    await repository.ensureWorkspace("workspace_1", "owner@example.test");
    await repository.addMember("workspace_1", "member@example.test", "MEMBER", "user_2");
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "user_1", email: "owner@example.test", workspaceId: "workspace_1" });
  });

  it("says how many people, from which account, and what is left, and changes nothing", async () => {
    const at = new Date(Date.now() - 60_000).toISOString();
    await repository.upsertConnection({ workspaceId: "workspace_1", igUserId: "ig_1", username: "shop", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    await repository.touchContact("workspace_1", "ig_1", "person_1", at);
    await repository.recordWebhookEvent("workspace_1", { providerEventId: "dm_1", eventType: "message.received", receivedAt: at, payload: { accountId: "ig_1", recipientId: "person_1", text: "hi" } });

    const response = await ask("segment=all_contacts");

    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({
      startsLater: false, people: 1, willMessage: 1, accounts: [{ instagramAccountId: "ig_1", people: 1 }], messagesLeft: 1_000, broadcastsLeft: 10,
    });
    expect(await repository.listBroadcasts("workspace_1", 10)).toEqual([]);
    expect((await repository.getWorkspaceUsage("workspace_1", `${new Date().toISOString().slice(0, 7)}-01`)).broadcastsCreated).toBe(0);
  });

  it("is for owners and admins, and refuses a group or time it does not know", async () => {
    expect((await ask("segment=inactive_7d")).status).toBe(400);
    expect((await ask("segment=all_contacts&startAt=tomorrow")).status).toBe(400);
    mocks.getValidatedSession.mockResolvedValue({ userId: "user_2", email: "member@example.test", workspaceId: "workspace_1" });
    expect((await ask("segment=all_contacts")).status).toBe(403);
    mocks.getValidatedSession.mockResolvedValue(null);
    expect((await ask("segment=all_contacts")).status).toBe(401);
  });
});
