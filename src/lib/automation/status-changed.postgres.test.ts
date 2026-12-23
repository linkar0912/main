import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createMemoryRepository } from "@/src/lib/memory-repository";
import type { AutomationRepository, AutomationStatus, UpdateAutomationInput } from "@/src/lib/repository";
import { testDatabaseUrl } from "@/src/test/postgres";
import { AutomationStatusChangedError } from "./status-changed";
import type { FlowDefinition } from "./types";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
const saying = (text: string): FlowDefinition => ({ version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text }] });

type Store = { repository: AutomationRepository; workspaceId: string };

function rules(open: () => Promise<Store>) {
  let store: Store;
  beforeEach(async () => { store = await open(); });
  const automation = async (status: AutomationStatus) => {
    const { id } = await store.repository.createAutomation(store.workspaceId, { name: "Menu", definition: saying("Old menu"), status: "ACTIVE" });
    if (status !== "ACTIVE") await store.repository.updateAutomation(store.workspaceId, id, { status });
    return id;
  };
  const save = (id: string, patch: UpdateAutomationInput, expectedStatus?: AutomationStatus) =>
    store.repository.updateAutomation(store.workspaceId, id, { definition: saying("New menu"), ...patch }, { snapshotBy: "user_1", expectedStatus });

  it.each<{ shows: AutomationStatus; asks?: AutomationStatus; is: AutomationStatus }>([
    { shows: "DRAFT", asks: "DRAFT", is: "ACTIVE" },
    { shows: "PAUSED", is: "ACTIVE" },
    { shows: "ACTIVE", is: "PAUSED" },
    { shows: "DRAFT", asks: "ACTIVE", is: "PAUSED" },
    { shows: "PAUSED", is: "DRAFT" },
  ])("changes nothing when the editor shows $shows, the save asks for $asks and it is $is by now", async ({ shows, asks, is }) => {
    const id = await automation(is);
    const before = await store.repository.getAutomation(store.workspaceId, id);
    const refused = await save(id, asks ? { status: asks } : {}, shows).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(AutomationStatusChangedError);
    expect((refused as AutomationStatusChangedError).automation).toEqual(before);
    expect(await store.repository.getAutomation(store.workspaceId, id)).toEqual(before);
    expect(await store.repository.listAutomationVersions(store.workspaceId, id, 5)).toEqual([]);
  });

  it("saves when nothing changed meanwhile, or when it is by now what the save asks for", async () => {
    await expect(save(await automation("PAUSED"), {}, "PAUSED")).resolves.toMatchObject({ status: "PAUSED", definition: saying("New menu") });
    await expect(save(await automation("DRAFT"), { status: "ACTIVE" }, "DRAFT")).resolves.toMatchObject({ status: "ACTIVE", definition: saying("New menu") });
    await expect(save(await automation("ACTIVE"), { status: "ACTIVE" }, "DRAFT")).resolves.toMatchObject({ status: "ACTIVE", definition: saying("New menu") });
  });

  it("asks nothing of a save that does not say what its editor shows", async () => {
    await expect(save(await automation("ACTIVE"), { status: "DRAFT" })).resolves.toMatchObject({ status: "DRAFT", definition: saying("New menu") });
  });

  it("keeps every one of several saves made in the same moment, and numbers the history without a gap", async () => {
    const id = await automation("DRAFT");
    const texts = Array.from({ length: 6 }, (_, index) => `Menu ${index}`);
    const saves = await Promise.allSettled(texts.map((text) => save(id, { definition: saying(text) })));

    expect(saves.map((saved) => saved.status)).toEqual(texts.map(() => "fulfilled"));
    const versions = await store.repository.listAutomationVersions(store.workspaceId, id, 20);
    expect(versions.map((version) => version.version).sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("leaves it on when somebody turns it on in the same moment as a draft is saved", async () => {
    for (let round = 0; round < 8; round += 1) {
      const id = await automation("DRAFT");
      const [, saved] = await Promise.allSettled([
        store.repository.updateAutomation(store.workspaceId, id, { status: "ACTIVE" }),
        save(id, { status: "DRAFT" }, "DRAFT"),
      ]);
      if (saved.status === "rejected") expect(saved.reason).toBeInstanceOf(AutomationStatusChangedError);
      expect(await store.repository.getAutomation(store.workspaceId, id)).toMatchObject({
        status: "ACTIVE", definition: saying(saved.status === "fulfilled" ? "New menu" : "Old menu"),
      });
    }
  });
}

describe("a save from an editor that was opened earlier, in memory", () => {
  rules(async () => ({ repository: createMemoryRepository(), workspaceId: `workspace_${randomUUID()}` }));
});

describe.skipIf(!url)("a save from an editor that was opened earlier, on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("@/src/lib/prisma");
  afterAll(async () => { await prisma.$disconnect(); });
  rules(async () => {
    const workspaceId = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id: workspaceId, name: "Test", slug: workspaceId } });
    return { repository: createPrismaRepository(prisma), workspaceId };
  });
});
