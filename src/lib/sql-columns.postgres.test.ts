import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";
import { databaseAdapter } from "./database-adapter";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
const TABLES = ["AutomationContact", "OutboundDelivery", "WorkspaceOnboarding"];

describe.skipIf(!url)("a release that is still running while the next one adds columns, on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository } = await import("./prisma");
  // One connection, so everything runs again on the one that prepared it.
  const client = new PrismaClient({ adapter: databaseAdapter(`${url}${url.includes("?") ? "&" : "?"}connection_limit=1`) });
  const repository = createPrismaRepository(client);
  afterAll(async () => { await client.$disconnect(); });

  it("goes on as before", async () => {
    const run = randomUUID();
    const [workspaceId, account, who] = [`workspace_${run}`, `ig_${run}`, `asha_${run}`];
    await repository.ensureWorkspace(workspaceId, `${run}@example.test`, run);
    await repository.upsertConnection({ workspaceId, igUserId: account, username: "shop", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    const at = () => new Date().toISOString();
    const work = async () => {
      const came = await repository.recordInboundEvent({
        providerEventId: randomUUID(), eventType: "message.received", instagramAccountId: account, receivedAt: at(),
        payload: { accountId: account, recipientId: who, text: "hello" }, contact: { igScopedUserId: who, seenAt: at() },
      });
      const { id } = came!.contact!.record;
      await repository.touchContact(workspaceId, account, who, at());
      await repository.setContactTags(workspaceId, account, who, ["vip"]);
      await repository.addContactTags(workspaceId, account, who, [`tag-${randomUUID().slice(0, 8)}`]);
      await repository.updateContactProfile(workspaceId, id, { notes: randomUUID() });
      expect(await repository.listContactsByLeadStatus(workspaceId, { search: { text: "vip" }, limit: 5 })).toHaveLength(1);
      expect((await repository.listInboxContacts(workspaceId, { limit: 5, sort: "newest", now: at() })).rows).toHaveLength(1);
      const delivery = {
        deliveryKey: `test:${randomUUID()}`, workspaceId, kind: "CLASSIC_ACTION" as const, recipientId: who, instagramAccountId: account, payload: { text: "Hi" },
        owner: "worker", leaseUntil: new Date(Date.now() + 60_000).toISOString(), periodStart: at().slice(0, 7) + "-01", monthlyLimit: null,
      };
      await repository.prepareOutboundDelivery(delivery);
      await repository.prepareOutboundDelivery(delivery);
      await repository.updateWorkspaceOnboarding(workspaceId, () => ({}));
    };
    await work();
    await work();
    for (const table of TABLES) await client.$executeRawUnsafe(`ALTER TABLE "${table}" ADD COLUMN "ofTheNextRelease" TEXT`);
    try {
      await work();
    } finally {
      for (const table of TABLES) await client.$executeRawUnsafe(`ALTER TABLE "${table}" DROP COLUMN "ofTheNextRelease"`);
    }
    await work();
  });
});
