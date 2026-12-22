import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createMemoryRepository } from "@/src/lib/memory-repository";
import type { AutomationRepository } from "@/src/lib/repository";
import type { FlowDefinition } from "@/src/lib/automation/types";
import { testDatabaseUrl } from "@/src/test/postgres";
import { EntitlementError } from "./error";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
const definition = { version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "Hello" }] } as unknown as FlowDefinition;

/** Runs them all at the same moment: how many got through, and what the others were told. */
async function together<T>(count: number, run: (index: number) => Promise<T>) {
  const results = await Promise.allSettled(Array.from({ length: count }, (_, index) => run(index)));
  const refused = results.filter((result) => result.status === "rejected").map((result) => result.reason as Error);
  for (const reason of refused) if (!(reason instanceof EntitlementError)) throw reason;
  return { done: results.length - refused.length, refused: refused as EntitlementError[] };
}

type Store = { repository: AutomationRepository; workspaceId: string; limitAccount: (igUserId: string) => Promise<void> };

function rules(open: () => Promise<Store>) {
  let store: Store;
  beforeEach(async () => { store = await open(); });
  const id = () => randomUUID().slice(0, 18);
  const automation = (status: "DRAFT" | "ACTIVE", options?: { limit?: number | null }, instagramAccountId?: string) =>
    store.repository.createAutomation(store.workspaceId, { name: "Reply", definition, status, ...(instagramAccountId ? { instagramAccountId } : {}) }, options);
  const account = async (options?: { limit?: number | null }, igUserId = id()) =>
    store.repository.upsertConnection({ workspaceId: store.workspaceId, igUserId, username: "shop", accessTokenEncrypted: "x", status: "CONNECTED" }, options);

  it("creates no more automations than the plan allows, however many are asked for at once", async () => {
    const { done, refused } = await together(40, () => automation("ACTIVE", { limit: 20 }));
    expect(done).toBe(20);
    expect(refused[0]).toMatchObject({ code: "limit_reached", capability: "automations", used: 20, limit: 20 });
    expect(await store.repository.listAutomations(store.workspaceId)).toHaveLength(20);
  });

  it("creates no more sequences than the plan allows", async () => {
    const { done } = await together(30, () => store.repository.createSequence(store.workspaceId, { name: "Follow up", status: "ACTIVE", steps: [] }, { limit: 10 }));
    expect(done).toBe(10);
    expect(await store.repository.listSequences(store.workspaceId)).toHaveLength(10);
  });

  it("connects no more accounts than the plan allows, and always renews one that is there", async () => {
    const { done } = await together(8, () => account({ limit: 2 }));
    expect(done).toBe(2);
    const [first] = await store.repository.listConnections(store.workspaceId);
    await store.limitAccount(first!.igUserId);
    await expect(account({ limit: 1 }, first!.igUserId)).resolves.toMatchObject({ id: first!.id, planLimitedAt: expect.any(String) });

    const page = (pageId: string, limit: number) => store.repository.upsertFacebookPage({ workspaceId: store.workspaceId, pageId, pageName: "Shop", accessTokenEncrypted: "x", status: "CONNECTED" }, { limit });
    expect((await together(8, () => page(id(), 3))).done).toBe(3);
    const [stored] = await store.repository.listFacebookPages(store.workspaceId);
    await expect(page(stored!.pageId, 1)).resolves.toMatchObject({ id: stored!.id });
  });

  it("checks nothing for an unlimited plan", async () => {
    expect((await together(12, () => automation("ACTIVE", { limit: null }))).done).toBe(12);
  });

  it("switches on no more automations than the plan allows, and never refuses one that is on already", async () => {
    const [running] = await Promise.all([automation("ACTIVE"), automation("ACTIVE"), automation("ACTIVE")]);
    const drafts = await Promise.all(Array.from({ length: 6 }, () => automation("DRAFT")));
    const { done, refused } = await together(6, (index) => store.repository.updateAutomation(store.workspaceId, drafts[index]!.id, { status: "ACTIVE" }, { activeLimit: 5 }));
    expect(done).toBe(2);
    expect(refused[0]).toMatchObject({ code: "limit_reached", used: 5, limit: 5 });
    await expect(store.repository.updateAutomation(store.workspaceId, running.id, { status: "ACTIVE", name: "Renamed" }, { activeLimit: 1 })).resolves.toMatchObject({ name: "Renamed" });
  });

  it("switches on no more sequences than the plan allows", async () => {
    const rows = await Promise.all(Array.from({ length: 6 }, () => store.repository.createSequence(store.workspaceId, { name: "Follow up", status: "DRAFT", steps: [] })));
    const { done, refused } = await together(6, (index) => store.repository.updateSequence(store.workspaceId, rows[index]!.id, { status: "ACTIVE" }, { activeLimit: 4 }));
    expect(done).toBe(4);
    expect(refused[0]).toMatchObject({ code: "limit_reached", capability: "sequences", used: 4, limit: 4 });
  });

  it("refuses to run an automation on an account that waits for a bigger plan", async () => {
    const [answering, waiting] = [await account(), await account()];
    await store.limitAccount(waiting.igUserId);
    const expected = { code: "account_over_limit", capability: "instagram", used: 2, limit: 1 };
    await expect(automation("ACTIVE", { limit: 5 }, waiting.igUserId)).rejects.toMatchObject(expected);
    const draft = await automation("DRAFT", { limit: 5 }, waiting.igUserId);
    await expect(store.repository.updateAutomation(store.workspaceId, draft.id, { status: "ACTIVE" }, { activeLimit: 5 })).rejects.toMatchObject(expected);
    const live = await automation("ACTIVE", { limit: 5 }, answering.igUserId);
    await expect(store.repository.updateAutomation(store.workspaceId, live.id, { instagramAccountId: waiting.igUserId }, { activeLimit: 5 })).rejects.toMatchObject(expected);
    await expect(store.repository.updateAutomation(store.workspaceId, draft.id, { status: "ACTIVE", instagramAccountId: answering.igUserId }, { activeLimit: 5 })).resolves.toMatchObject({ status: "ACTIVE" });
  });

  it("chooses nobody for a broadcast who wrote to an account that waits for a bigger plan", async () => {
    const answering = await account();
    const waiting = await account();
    for (const [person, { igUserId }] of [["fan", answering], ["other_fan", waiting]] as const) {
      const at = new Date().toISOString();
      await store.repository.touchContact(store.workspaceId, igUserId, person, at);
      await store.repository.recordWebhookEvent(store.workspaceId, { providerEventId: id(), eventType: "message.received", receivedAt: at, payload: { accountId: igUserId, recipientId: person, text: "hi" } });
    }
    const chosen = async () => {
      const { recipients, totalEligible } = await store.repository.listBroadcastRecipients(store.workspaceId, "all_contacts", 10);
      return { people: recipients.map(({ igScopedUserId }) => igScopedUserId).sort(), totalEligible };
    };
    expect(await chosen()).toEqual({ people: ["fan", "other_fan"], totalEligible: 2 });
    await store.limitAccount(waiting.igUserId);
    expect(await chosen()).toEqual({ people: ["fan"], totalEligible: 1 });
  });

  it("brings a version back live only while the plan has room", async () => {
    const wasLive = await automation("ACTIVE");
    await store.repository.updateAutomation(store.workspaceId, wasLive.id, { status: "PAUSED", pausedReason: "plan_limit" }, { snapshotBy: "user_1" });
    const [version] = await store.repository.listAutomationVersions(store.workspaceId, wasLive.id, 1);
    await automation("ACTIVE");
    await expect(store.repository.restoreAutomationVersion(store.workspaceId, wasLive.id, version!.id, "user_1", { activeLimit: 1 })).rejects.toMatchObject({ code: "limit_reached" });
    expect(await store.repository.getAutomation(store.workspaceId, wasLive.id)).toMatchObject({ status: "PAUSED", pausedReason: "plan_limit" });
    const restored = await store.repository.restoreAutomationVersion(store.workspaceId, wasLive.id, version!.id, "user_1", { activeLimit: 2 });
    expect(restored).toMatchObject({ status: "ACTIVE" });
    expect(restored?.pausedReason).toBeUndefined();
  });

  it("remembers why something is paused when it is only saved again", async () => {
    const row = await automation("ACTIVE");
    await store.repository.updateAutomation(store.workspaceId, row.id, { status: "PAUSED", pausedReason: "plan_limit" });
    await expect(store.repository.updateAutomation(store.workspaceId, row.id, { status: "PAUSED", name: "Renamed" })).resolves.toMatchObject({ name: "Renamed", pausedReason: "plan_limit" });

    const sequence = await store.repository.createSequence(store.workspaceId, { name: "Follow up", status: "ACTIVE", steps: [] });
    const paused = await store.repository.updateSequence(store.workspaceId, sequence.id, { status: "PAUSED" });
    expect(paused).toMatchObject({ status: "PAUSED", pausedReason: "customer", pausedAt: expect.any(String) });
    await expect(store.repository.updateSequence(store.workspaceId, sequence.id, { status: "PAUSED", name: "Renamed" })).resolves.toMatchObject({ name: "Renamed", pausedAt: paused!.pausedAt });
    const on = await store.repository.updateSequence(store.workspaceId, sequence.id, { status: "ACTIVE" });
    expect(on?.pausedReason).toBeUndefined();
  });
}

describe("what a plan has room for, in memory", () => {
  rules(async () => {
    const repository = createMemoryRepository();
    const workspaceId = `workspace_${randomUUID()}`;
    return {
      workspaceId,
      repository,
      // Only a plan change marks an account, and those exist on Postgres alone.
      limitAccount: async (igUserId) => {
        const row = (await repository.listConnections(workspaceId)).find((connection) => connection.igUserId === igUserId)!;
        await repository.upsertConnection({ ...row, planLimitedAt: new Date().toISOString() } as never);
      },
    };
  });
});

describe.skipIf(!url)("what a plan has room for, on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("@/src/lib/prisma");
  const { setBilledPlan } = await import("@/src/lib/billing/billed-plan");
  const { serializable } = await import("@/src/lib/billing/sync");
  const open = async (planId = "plan_growth") => {
    const workspaceId = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id: workspaceId, name: "Test", slug: workspaceId, entitlement: { create: { planId } } } });
    return {
      workspaceId,
      repository: createPrismaRepository(prisma),
      limitAccount: async (igUserId: string) => { await prisma.instagramConnection.update({ where: { igUserId }, data: { planLimitedAt: new Date() } }); },
    };
  };
  afterAll(async () => { await prisma.$disconnect(); });
  rules(open);

  it("keeps the new limit when something is created or switched on during a downgrade", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { repository, workspaceId } = await open();
      const drafts = await Promise.all(Array.from({ length: 3 }, () => repository.createAutomation(workspaceId, { name: "Draft", definition })));
      await Promise.all(Array.from({ length: 4 }, () => repository.createAutomation(workspaceId, { name: "Live", definition, status: "ACTIVE" })));
      await Promise.all([
        ...Array.from({ length: 4 }, () => repository.createAutomation(workspaceId, { name: "New", definition, status: "ACTIVE" }, { limit: 50 })),
        ...drafts.map((draft) => repository.updateAutomation(workspaceId, draft.id, { status: "ACTIVE" }, { activeLimit: 50 })),
        serializable(prisma, (transaction) => setBilledPlan(transaction, { workspaceId, planId: "plan_free", hadSubscription: true, now: new Date() })),
      ]);
      // Whatever came first was paused with the rest. What came after was asked
      // for with the old plan's limit, which nobody holds for more than a moment.
      const paused = await prisma.automation.count({ where: { workspaceId, status: "PAUSED", pausedReason: "plan_limit" } });
      const live = await prisma.automation.count({ where: { workspaceId, status: "ACTIVE" } });
      expect(live + paused).toBe(11);
      const change = await prisma.workspaceEntitlement.findUniqueOrThrow({ where: { workspaceId } });
      expect(change.planId).toBe("plan_free");
      expect(live - await prisma.automation.count({ where: { workspaceId, status: "ACTIVE", updatedAt: { gt: change.updatedAt } } })).toBeLessThanOrEqual(5);
    }
  });
});
