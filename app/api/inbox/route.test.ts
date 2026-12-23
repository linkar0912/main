import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getValidatedSession: vi.fn(),
  getRepository: vi.fn(),
  resolveUsernames: vi.fn(),
  env: { metaApiVersion: "v25.0" } as { metaApiVersion: string; metaTokenEncryptionKey?: string },
}));

vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: mocks.getRepository }));
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => mocks.env }));

vi.mock("@/src/lib/meta/username-resolver", async (original) => ({
  ...await original<typeof import("@/src/lib/meta/username-resolver")>(), resolveInstagramUsernames: mocks.resolveUsernames,
}));

import type { AutomationRepository } from "@/src/lib/repository";
import { GET } from "./route";

async function writes(
  repository: AutomationRepository, account: string, person: string, text: string,
  { writtenAt = Date.now(), receivedAt = writtenAt, type = "message.received" }: { writtenAt?: number; receivedAt?: number; type?: string } = {},
) {
  await repository.touchContact("workspace_1", account, person, new Date(writtenAt).toISOString());
  await repository.recordWebhookEvent("workspace_1", {
    providerEventId: `${person}:${writtenAt}:${text}`, eventType: type, receivedAt: new Date(receivedAt).toISOString(),
    payload: { accountId: account, recipientId: person, text, timestamp: writtenAt },
  });
}

describe("GET /api/inbox", () => {
  beforeEach(() => {
    mocks.getValidatedSession.mockReset().mockResolvedValue({ workspaceId: "workspace_1", userId: "user_1" });
    mocks.getRepository.mockReset();
  });

  it("passes validated filters to the paginated repository", async () => {
    const listInboxContacts = vi.fn().mockResolvedValue({
      rows: [{
        record: {
          id: "contact_1", workspaceId: "workspace_1", instagramAccountId: "ig_1", igScopedUserId: "person_1",
          state: "NONE", attempts: 0, tags: ["guide"], score: 0, leadStatus: "NEW", assigneeUserId: "user_1",
          inboxStatus: "OPEN", inboxFavorite: true, inboxReminderAt: "2026-09-04T10:30:00.000Z",
          lastSeenAt: "2026-09-04T10:00:00.000Z", createdAt: "2026-09-04T10:00:00.000Z", updatedAt: "2026-09-04T10:00:00.000Z",
        },
        preview: "Need the guide",
        latestInboundAt: new Date().toISOString(),
        unread: true,
      }],
      nextCursor: "next-page",
    });
    const listConnections = vi.fn().mockResolvedValue([]);
    mocks.getRepository.mockReturnValue({ listInboxContacts, listConnections, listMembers: vi.fn().mockResolvedValue([]) });

    const response = await GET(new Request("http://localhost/api/inbox?limit=40&status=open&unread=true&assignment=mine&favorite=true&label=guide&reminder=due&sort=unread&query=guide"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(listInboxContacts).toHaveBeenCalledWith("workspace_1", expect.objectContaining({
      limit: 40, status: "OPEN", unread: true, assignment: "mine", currentUserId: "user_1",
      favorite: true, label: "guide", reminder: "due", sort: "unread", query: "guide",
    }));
    expect(body.data).toMatchObject({ nextCursor: "next-page", contacts: [expect.objectContaining({ id: "contact_1", unread: true, preview: "Need the guide" })] });
  });

  it("names the workspace's accounts, says which one a chat belongs to, and filters by it", async () => {
    const { createMemoryRepository } = await import("@/src/lib/memory-repository");
    const repository = createMemoryRepository();
    mocks.getRepository.mockReturnValue(repository);
    for (const [igUserId, username] of [["ig_cafe", "corner.cafe"], ["ig_shop", "corner.shop"]]) {
      await repository.upsertConnection({ workspaceId: "workspace_1", igUserId, username, accessTokenEncrypted: "sealed", status: "CONNECTED" });
      await writes(repository, igUserId, `person_of_${igUserId}`, "Hello");
    }
    const read = async (search = "") => (await (await GET(new Request(`http://localhost/api/inbox${search}`))).json()).data;

    const all = await read();
    expect(all.accounts).toEqual([{ id: "ig_cafe", username: "corner.cafe" }, { id: "ig_shop", username: "corner.shop" }]);
    expect(all.contacts.map((contact: { accountId: string }) => contact.accountId).sort()).toEqual(["ig_cafe", "ig_shop"]);
    expect(JSON.stringify(all)).not.toContain("sealed");
    expect((await read("?account=ig_shop")).contacts).toEqual([expect.objectContaining({ accountId: "ig_shop" })]);
    expect((await read("?account=ig_of_somebody_else")).contacts).toEqual([]);
  });

  it("lets a teammate answer someone who opted out only after they have written again", async () => {
    const { createMemoryRepository } = await import("@/src/lib/memory-repository");
    const repository = createMemoryRepository();
    mocks.getRepository.mockReturnValue(repository);
    const stoppedAt = Date.now() - 60_000;
    const people = {
      silent: [["STOP", 0]],
      wroteAgain: [["STOP", 0], ["I want to order 2 pieces", 20_000]],
      stoppedAgain: [["STOP", 0], ["Hello?", 20_000], ["मैसेज मत भेजो", 30_000]],
      // Written before the STOP, but it reached Linkar after it.
      late: [["STOP", 0], ["One question", -5_000, 10_000]],
      mentioned: [["STOP", 0], ["", 20_000, 20_000, "story_mention.received"]],
    } as Record<string, Array<[text: string, writtenAfter: number, receivedAfter?: number, type?: string]>>;
    for (const [person, messages] of Object.entries(people)) {
      for (const [text, writtenAfter, receivedAfter = writtenAfter, type] of messages) {
        await writes(repository, "ig_1", person, text, { writtenAt: stoppedAt + writtenAfter, receivedAt: stoppedAt + receivedAfter + 1_500, type });
      }
      await repository.suppressContact("workspace_1", "ig_1", person, new Date(stoppedAt).toISOString());
    }
    await writes(repository, "ig_1", "normal", "Hello");

    const { contacts } = (await (await GET(new Request("http://localhost/api/inbox"))).json()).data as { contacts: Array<{ id: string; optedOut?: boolean; canMessage: boolean }> };
    const answers = Object.fromEntries(await Promise.all(contacts.map(async ({ id, optedOut, canMessage }) =>
      [(await repository.getContactById("workspace_1", id))!.igScopedUserId, { optedOut, canMessage }] as const)));
    expect(answers).toEqual({
      silent: { optedOut: true, canMessage: false },
      wroteAgain: { optedOut: true, canMessage: true },
      stoppedAgain: { optedOut: true, canMessage: false },
      late: { optedOut: true, canMessage: false },
      mentioned: { optedOut: true, canMessage: false },
      normal: { optedOut: undefined, canMessage: true },
    });
  });

  it("says who spoke last, so a read but unanswered conversation still waits after a reload", async () => {
    const row = (id: string, lastMessageDirection?: "INBOUND" | "OUTBOUND") => ({
      record: {
        id, workspaceId: "workspace_1", instagramAccountId: "ig_1", igScopedUserId: id,
        state: "NONE", attempts: 0, tags: [], score: 0, leadStatus: "NEW", inboxStatus: "OPEN", inboxFavorite: false,
        lastSeenAt: "2026-09-04T10:00:00.000Z", createdAt: "2026-09-04T10:00:00.000Z", updatedAt: "2026-09-04T10:00:00.000Z",
      },
      preview: "hello",
      latestInboundAt: "2026-09-04T10:00:00.000Z",
      unread: false,
      ...(lastMessageDirection ? { lastMessageDirection } : {}),
    });
    mocks.getRepository.mockReturnValue({
      listInboxContacts: vi.fn().mockResolvedValue({ rows: [row("waiting", "INBOUND"), row("answered", "OUTBOUND"), row("unknown")] }),
      listMembers: vi.fn().mockResolvedValue([]),
      listConnections: vi.fn().mockResolvedValue([]),
    });

    const contacts = (await (await GET(new Request("http://localhost/api/inbox"))).json()).data.contacts as Array<{ id: string; lastMessageDirection?: string }>;

    expect(contacts.map((contact) => [contact.id, contact.lastMessageDirection])).toEqual([
      ["waiting", "inbound"],
      ["answered", "outbound"],
      ["unknown", undefined],
    ]);
  });

  it("falls back to the un-enriched page when username enrichment fails", async () => {
    mocks.env = { metaApiVersion: "v25.0", metaTokenEncryptionKey: "key" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.resolveUsernames.mockRejectedValueOnce(new Error("Meta is down"));
    try {
      const listInboxContacts = vi.fn().mockResolvedValue({
        rows: [{
          record: {
            id: "contact_1", workspaceId: "workspace_1", instagramAccountId: "ig_1", igScopedUserId: "person_1",
            state: "NONE", attempts: 0, tags: [], score: 0, leadStatus: "NEW", inboxStatus: "OPEN", inboxFavorite: false,
            lastSeenAt: "2026-09-04T10:00:00.000Z", createdAt: "2026-09-04T10:00:00.000Z", updatedAt: "2026-09-04T10:00:00.000Z",
          },
          preview: "hello",
          unread: false,
        }],
      });
      mocks.getRepository.mockReturnValue({
        listInboxContacts,
        listMembers: vi.fn().mockResolvedValue([]),
        listConnections: vi.fn().mockResolvedValue([]),
      });

      const response = await GET(new Request("http://localhost/api/inbox?enrich=1"));

      expect(response.status).toBe(200);
      expect((await response.json()).data.contacts).toEqual([expect.objectContaining({ id: "contact_1" })]);
    } finally {
      mocks.env = { metaApiVersion: "v25.0" };
      warn.mockRestore();
    }
  });

  it("rejects invalid filters", async () => {
    mocks.getRepository.mockReturnValue({});
    const response = await GET(new Request("http://localhost/api/inbox?sort=random"));
    expect(response.status).toBe(400);
    expect(mocks.getRepository).not.toHaveBeenCalled();
  });
});
