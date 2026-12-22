import { describe, expect, it } from "vitest";
import { createMemoryRepository } from "./memory-repository";
import type { FlowDefinition } from "./automation/types";

const definition = { version: 1, trigger: { type: "comment", keywords: ["price"] }, actions: [] } as unknown as FlowDefinition;

describe("why an automation is paused", () => {
  async function liveAutomation() {
    const repository = createMemoryRepository();
    const created = await repository.createAutomation("workspace_1", { name: "Prices", provider: "INSTAGRAM", definition, status: "ACTIVE" });
    return { repository, id: created.id };
  }

  it("is kept with the pause and cleared when it is switched on", async () => {
    const { repository, id } = await liveAutomation();
    const paused = await repository.updateAutomation("workspace_1", id, { status: "PAUSED", pausedReason: "plan_limit" });
    expect(paused).toMatchObject({ status: "PAUSED", pausedReason: "plan_limit" });
    expect(paused?.pausedAt).toBeTruthy();

    const live = await repository.updateAutomation("workspace_1", id, { status: "ACTIVE" });
    expect(live?.status).toBe("ACTIVE");
    expect(live?.pausedReason).toBeUndefined();
    expect(live?.pausedAt).toBeUndefined();
  });

  it("is the customer when nobody else says so, and survives an edit", async () => {
    const { repository, id } = await liveAutomation();
    await repository.updateAutomation("workspace_1", id, { status: "PAUSED" });
    const renamed = await repository.updateAutomation("workspace_1", id, { name: "Price list" });
    expect(renamed).toMatchObject({ name: "Price list", status: "PAUSED", pausedReason: "customer" });
  });
});

describe("lasting opt-outs", () => {
  const person = { workspaceId: "workspace_1", instagramAccountId: "ig_1", igScopedUserId: "person_1" };

  it("keeps the first date, and forgets only the person asked for", async () => {
    const repository = createMemoryRepository();
    await repository.recordMessagingOptOut({ ...person, source: "stop", optedOutAt: "2026-12-01T00:00:00.000Z" });
    await repository.recordMessagingOptOut({ ...person, source: "contact_deleted", optedOutAt: "2026-12-20T00:00:00.000Z" });
    await repository.recordMessagingOptOut({ ...person, igScopedUserId: "person_2", source: "stop", optedOutAt: "2026-12-02T00:00:00.000Z" });
    expect(await repository.findMessagingOptOut("workspace_1", "ig_1", "person_1")).toEqual({ ...person, source: "stop", optedOutAt: "2026-12-01T00:00:00.000Z" });

    expect(await repository.clearMessagingOptOut("workspace_1", "ig_1", "person_1")).toBe(true);
    expect(await repository.findMessagingOptOut("workspace_1", "ig_1", "person_1")).toBeNull();
    expect(await repository.findMessagingOptOut("workspace_1", "ig_1", "person_2")).not.toBeNull();
    expect(await repository.findMessagingOptOut("workspace_2", "ig_1", "person_2")).toBeNull();
  });
});
