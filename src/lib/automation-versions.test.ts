import { describe, expect, it } from "vitest";
import { createMemoryRepository } from "./memory-repository";
import type { FlowDefinition } from "./automation/types";

const baseDefinition: FlowDefinition = {
  version: 1,
  trigger: { type: "message", match: "keyword", keywords: ["hi"] },
  conditions: [],
  actions: [{ type: "send_text", text: "Hello" }],
};

const nextDefinition: FlowDefinition = {
  ...baseDefinition,
  actions: [{ type: "send_text", text: "Hello v2" }],
};

async function seed(repository: ReturnType<typeof createMemoryRepository>) {
  await repository.ensureWorkspace("workspace_versions", "owner@team.com");
  const created = await repository.createAutomation("workspace_versions", {
    name: "Test flow",
    definition: baseDefinition,
  });
  return created;
}

describe("automation version history", () => {
  it("snapshots the previous state when an edit and its history entry are requested together", async () => {
    const repository = createMemoryRepository();
    const automation = await seed(repository);

    await (repository.updateAutomation as unknown as (
      workspaceId: string,
      id: string,
      patch: { definition: FlowDefinition },
      options: { snapshotBy: string },
    ) => Promise<unknown>)(
      "workspace_versions",
      automation.id,
      { definition: nextDefinition },
      { snapshotBy: "user_editor" },
    );

    const current = await repository.getAutomation("workspace_versions", automation.id);
    const [history] = await repository.listAutomationVersions("workspace_versions", automation.id, 10);
    expect(current?.definition).toEqual(nextDefinition);
    expect(history?.definition).toEqual(baseDefinition);
    expect(history?.snapshotBy).toBe("user_editor");
  });

  it("snapshots the current state on demand and increments the version number", async () => {
    const repository = createMemoryRepository();
    const automation = await seed(repository);
    const first = await repository.snapshotAutomation("workspace_versions", automation.id);
    expect(first).not.toBeNull();
    expect(first!.version).toBe(1);
    expect(first!.name).toBe("Test flow");
    expect(first!.definition).toEqual(baseDefinition);

    const second = await repository.snapshotAutomation("workspace_versions", automation.id, "user_42");
    expect(second!.version).toBe(2);
    expect(second!.snapshotBy).toBe("user_42");
  });

  it("lists snapshots newest first and respects the limit", async () => {
    const repository = createMemoryRepository();
    const automation = await seed(repository);
    for (let i = 0; i < 5; i += 1) {
      await repository.snapshotAutomation("workspace_versions", automation.id);
    }
    const versions = await repository.listAutomationVersions("workspace_versions", automation.id, 3);
    expect(versions).toHaveLength(3);
    expect(versions[0].version).toBeGreaterThan(versions[1].version);
  });

  it("restores a snapshot and keeps the history append-only", async () => {
    const repository = createMemoryRepository();
    const automation = await seed(repository);
    const baselineSnapshot = await repository.snapshotAutomation("workspace_versions", automation.id);
    await repository.updateAutomation("workspace_versions", automation.id, { definition: nextDefinition });
    const midSnapshot = await repository.snapshotAutomation("workspace_versions", automation.id);
    const restored = await repository.restoreAutomationVersion(
      "workspace_versions",
      automation.id,
      baselineSnapshot!.id,
      "user_42",
    );
    expect(restored).not.toBeNull();
    expect(restored!.definition).toEqual(baseDefinition);
    const all = await repository.listAutomationVersions("workspace_versions", automation.id, 10);
    // baseline + post-update + pre-restore (captured by restoreAutomationVersion itself) = 3.
    expect(all).toHaveLength(3);
    // The most-recent snapshot was captured *during* the restore call (pre-state).
    const latest = all[0];
    expect(latest.snapshotBy).toBe("user_42");
    expect(latest.definition).toEqual(nextDefinition);
    // The original snapshot is still in the list, untouched.
    const original = all.find((snapshot) => snapshot.id === baselineSnapshot!.id);
    expect(original).toBeDefined();
    expect(original!.version).toBeLessThan(latest.version);
    expect(midSnapshot).not.toBeNull();
  });

  it("preserves activation-time state (status, priority, boundMediaId, activatedAt) across snapshot + restore", async () => {
    const repository = createMemoryRepository();
    const automation = await seed(repository);
    // Activate, pin to a media id, and bump the priority so the snapshot is
    // visibly different from a default-DRAFT state.
    await repository.updateAutomation("workspace_versions", automation.id, {
      status: "ACTIVE",
      priority: 7,
      activatedAt: "2026-08-21T10:00:00.000Z",
      boundMediaId: "media_42",
    });
    const baseline = await repository.snapshotAutomation("workspace_versions", automation.id);
    // Move forward and clear the binding so restore has something to bring back.
    await repository.updateAutomation("workspace_versions", automation.id, {
      status: "PAUSED",
      priority: 0,
      boundMediaId: undefined,
      activatedAt: undefined,
    });
    const restored = await repository.restoreAutomationVersion(
      "workspace_versions",
      automation.id,
      baseline!.id,
    );
    expect(restored).not.toBeNull();
    expect(restored!.status).toBe("ACTIVE");
    expect(restored!.priority).toBe(7);
    expect(restored!.activatedAt).toBe("2026-08-21T10:00:00.000Z");
    expect(restored!.boundMediaId).toBe("media_42");
  });

  it("returns null when the version does not exist", async () => {
    const repository = createMemoryRepository();
    const automation = await seed(repository);
    const result = await repository.restoreAutomationVersion(
      "workspace_versions",
      automation.id,
      "missing_version_id",
    );
    expect(result).toBeNull();
  });

  it("isolates versions across workspaces", async () => {
    const repository = createMemoryRepository();
    const automation = await seed(repository);
    await repository.snapshotAutomation("workspace_versions", automation.id);
    const list = await repository.listAutomationVersions("other_workspace", automation.id, 10);
    expect(list).toHaveLength(0);
    const missing = await repository.getAutomationVersion("other_workspace", automation.id, "anything");
    expect(missing).toBeNull();
  });

  // The database has no link from versions to automations; contacts' older answers find their questions here.
  it("keeps version history when the automation is deleted, as the database does", async () => {
    const repository = createMemoryRepository();
    const automation = await seed(repository);
    await repository.snapshotAutomation("workspace_versions", automation.id);
    await repository.deleteAutomation("workspace_versions", automation.id);
    const list = await repository.listAutomationVersions("workspace_versions", automation.id, 10);
    expect(list).toHaveLength(1);
  });

  it("treats Automation.version as a write counter, never the definition version", async () => {
    const repository = createMemoryRepository();
    await repository.ensureWorkspace("workspace_versions", "owner@team.com");
    const campaign = await repository.createAutomation("workspace_versions", {
      name: "Campaign",
      definition: { ...baseDefinition },
    });
    expect(campaign.version).toBe(1);

    const renamed = await repository.updateAutomation("workspace_versions", campaign.id, { name: "Renamed" });
    const paused = await repository.updateAutomation("workspace_versions", campaign.id, { status: "PAUSED" });
    expect(renamed?.version).toBe(2);
    expect(paused?.version).toBe(3);
    expect(paused?.definition.version).toBe(1);

    const [snapshot] = await Promise.all([repository.snapshotAutomation("workspace_versions", campaign.id)]);
    const restored = await repository.restoreAutomationVersion("workspace_versions", campaign.id, snapshot!.id);
    expect(restored?.version).toBe(4);
  });

  it("snapshots and restores the provider together with the pins", async () => {
    const repository = createMemoryRepository();
    await repository.ensureWorkspace("workspace_versions", "owner@team.com");
    const automation = await repository.createAutomation("workspace_versions", {
      provider: "FACEBOOK",
      facebookPageId: "page_1",
      name: "Page flow",
      definition: baseDefinition,
    });
    const snapshot = await repository.snapshotAutomation("workspace_versions", automation.id);
    expect(snapshot?.provider).toBe("FACEBOOK");

    await repository.updateAutomation("workspace_versions", automation.id, {
      provider: "INSTAGRAM",
      instagramAccountId: "ig_1",
      facebookPageId: null,
    });
    const restored = await repository.restoreAutomationVersion("workspace_versions", automation.id, snapshot!.id);

    expect(restored).toMatchObject({ provider: "FACEBOOK", facebookPageId: "page_1" });
    expect(restored?.instagramAccountId).toBeUndefined();
  });
});
