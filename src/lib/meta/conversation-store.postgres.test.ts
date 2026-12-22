import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { describeConversationStore } from "@/src/test/conversation-store-cases";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

describe.skipIf(!url)("conversations on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("../prisma");
  const repository = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });

  describeConversationStore("the same rules as the memory store", () => repository);

  async function account() {
    const workspaceId = `workspace_${randomUUID()}`;
    const igUserId = `ig_${randomUUID()}`;
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    await repository.upsertConnection({ workspaceId, igUserId, username: "studio", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    return { workspaceId, igUserId };
  }
  const message = (igUserId: string, person: string, id: string, minute: number) => ({
    instagramAccountId: igUserId,
    providerEventId: id,
    eventType: "message.received",
    receivedAt: new Date(Date.UTC(2026, 11, 20, 6, minute)).toISOString(),
    payload: { accountId: igUserId, recipientId: person, text: `Message ${minute}` },
    contact: { igScopedUserId: person, seenAt: new Date(Date.UTC(2026, 11, 20, 6, minute)).toISOString() },
  });

  // Written side by side, each of the two missed the other's row, and the
  // inbox left the person out until a sweep came by.
  it("shows every new person at once, also when several of their messages come in together", async () => {
    const { workspaceId, igUserId } = await account();
    const people = Array.from({ length: 40 }, (_, index) => `person_${index}`);

    const stored = await Promise.all(people.flatMap((person) => [0, 1, 2].map((minute) =>
      repository.recordInboundEvent(message(igUserId, person, `mid_${person}_${minute}`, minute)))));

    expect(stored.filter((result) => result?.contact?.created)).toHaveLength(people.length);
    const contacts = await prisma.automationContact.findMany({ where: { workspaceId } });
    expect(contacts).toHaveLength(people.length);
    for (const contact of contacts) {
      expect(contact).toMatchObject({
        lastInboundAt: new Date(Date.UTC(2026, 11, 20, 6, 2)), lastInboundPreview: "Message 2", lastMessageDirection: "INBOUND",
        createdAt: new Date(Date.UTC(2026, 11, 20, 6, 0)), lastSeenAt: new Date(Date.UTC(2026, 11, 20, 6, 2)),
      });
    }
  }, 30_000);

  it("leaves no text behind when a message is taken back while it is being stored", async () => {
    const { workspaceId, igUserId } = await account();
    const people = Array.from({ length: 40 }, (_, index) => `person_${index}`);

    await Promise.all(people.flatMap((person) => [
      repository.recordInboundEvent(message(igUserId, person, `mid_${person}`, 0)),
      repository.forgetMessage({ accountId: igUserId, messageId: `mid_${person}`, personId: person, byAccount: false, timestamp: Date.UTC(2026, 11, 20, 6, 1) }),
    ]));

    const stored = await prisma.webhookEvent.findMany({ where: { workspaceId } });
    const contacts = await prisma.automationContact.findMany({ where: { workspaceId } });
    expect(stored).toHaveLength(people.length);
    expect(contacts).toHaveLength(people.length);
    expect(JSON.stringify([stored, contacts])).not.toContain("Message 0");
    // Somebody new whose two writes miss each other shows up with the worker's next sweep.
    await repository.reconcileContactLastInbound(new Date(Date.UTC(2026, 11, 20, 6, 0)).toISOString());
    const swept = await prisma.automationContact.findMany({ where: { workspaceId } });
    expect(swept.map((contact) => contact.lastInboundPreview)).toEqual(people.map(() => "Message deleted"));
  }, 30_000);

  it("keeps neither the message nor the person when one of them cannot be written", async () => {
    const { workspaceId, igUserId } = await account();
    const refused = message(igUserId, "person", "mid_1", 0);

    await expect(repository.recordInboundEvent({ ...refused, contact: { igScopedUserId: "\u0000", seenAt: refused.receivedAt } })).rejects.toThrow();

    expect(await prisma.webhookEvent.count({ where: { workspaceId } })).toBe(0);
    expect(await prisma.automationContact.count({ where: { workspaceId } })).toBe(0);
  });
});
