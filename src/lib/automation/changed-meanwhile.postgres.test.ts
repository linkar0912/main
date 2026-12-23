import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createMemoryRepository } from "@/src/lib/memory-repository";
import type { AutomationRecord, AutomationRepository } from "@/src/lib/repository";
import { testDatabaseUrl } from "@/src/test/postgres";
import { AutomationChangedMeanwhileError } from "./changed-meanwhile";
import { AutomationStatusChangedError } from "./status-changed";
import type { FlowDefinition } from "./types";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
const saying = (text: string): FlowDefinition => ({ version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text }] });
const words = (automation: AutomationRecord | null) => (automation?.definition as { actions: { text: string }[] }).actions[0]!.text;

type Store = { repository: AutomationRepository; workspaceId: string };

function rules(open: () => Promise<Store>) {
  let store: Store;
  beforeEach(async () => { store = await open(); });
  const create = () => store.repository.createAutomation(store.workspaceId, { name: "Menu", definition: saying("Old menu") });
  const read = (id: string) => store.repository.getAutomation(store.workspaceId, id);
  const save = (id: string, text: string, options: { expectedVersion?: number; expectedStatus?: "DRAFT" | "ACTIVE" } = {}) =>
    store.repository.updateAutomation(store.workspaceId, id, { definition: saying(text) }, { snapshotBy: "user_1", ...options });

  it("changes nothing when the automation was saved since, and hands back how it is now", async () => {
    const { id, version } = await create();
    const now = await save(id, "New menu");

    const refused = await save(id, "Worked out from the old menu", { expectedVersion: version }).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(AutomationChangedMeanwhileError);
    expect((refused as AutomationChangedMeanwhileError).automation).toEqual(now);
    expect(await read(id)).toEqual(now);
    expect(await store.repository.listAutomationVersions(store.workspaceId, id, 5)).toHaveLength(1);
  });

  it("saves when nothing changed since, and asks nothing of a save that does not say what it started from", async () => {
    const { id, version } = await create();
    await expect(save(id, "New menu", { expectedVersion: version })).resolves.toMatchObject({ version: version + 1, definition: saying("New menu") });
    await expect(save(id, "Newest menu")).resolves.toMatchObject({ version: version + 2, definition: saying("Newest menu") });
  });

  it("says first that it was switched on or off, when that changed as well", async () => {
    const { id, version } = await create();
    await store.repository.updateAutomation(store.workspaceId, id, { status: "ACTIVE" });
    await expect(save(id, "New menu", { expectedVersion: version, expectedStatus: "DRAFT" })).rejects.toBeInstanceOf(AutomationStatusChangedError);
  });

  it("keeps the change of every one who reads, adds their part and saves at the same moment", async () => {
    const { id } = await create();
    async function add(part: string) {
      for (;;) {
        const now = (await read(id))!;
        try {
          return await save(id, `${words(now)}, ${part}`, { expectedVersion: now.version });
        } catch (error) {
          if (!(error instanceof AutomationChangedMeanwhileError)) throw error;
        }
      }
    }
    await Promise.all(["tea", "cake", "soup"].map(add));
    expect(words(await read(id)).split(", ").sort()).toEqual(["Old menu", "cake", "soup", "tea"]);
  });
}

describe("a save worked out from an earlier state, in memory", () => {
  rules(async () => ({ repository: createMemoryRepository(), workspaceId: `workspace_${randomUUID()}` }));
});

describe.skipIf(!url)("a save worked out from an earlier state, on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("@/src/lib/prisma");
  afterAll(async () => { await prisma.$disconnect(); });
  rules(async () => {
    const workspaceId = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id: workspaceId, name: "Test", slug: workspaceId } });
    return { repository: createPrismaRepository(prisma), workspaceId };
  });
});
