import { beforeEach, describe, expect, it, vi } from "vitest";

import { createMemoryRepository } from "../memory-repository";
import type { AutomationRepository, CreateAutomationInput } from "../repository";

const limits = vi.hoisted(() => ({ automationLimit: null as number | null }));
vi.mock("../entitlements/service", () => ({ getEntitlementService: () => ({ getEffectiveEntitlements: async () => limits }) }));

const { restoreChannelAutomations } = await import("./channel-return");

const definition: CreateAutomationInput["definition"] = {
  version: 1,
  trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: [] },
  conditions: [],
  actions: [{ type: "private_reply", text: "Here is the guide" }],
};

describe("an account that comes back", () => {
  let repository: AutomationRepository;
  beforeEach(() => { repository = createMemoryRepository(); limits.automationLimit = null; });

  async function automation(name: string, pin: { instagramAccountId?: string; facebookPageId?: string }, pausedReason?: "channel_disconnected" | "customer" | "workspace_paused") {
    const created = await repository.createAutomation("w1", { name, definition, provider: pin.facebookPageId ? "FACEBOOK" : "INSTAGRAM", ...pin } as CreateAutomationInput);
    await repository.updateAutomation("w1", created.id, pausedReason ? { status: "PAUSED", pausedReason } : { status: "ACTIVE" });
    return created.id;
  }
  const state = async () => Object.fromEntries((await repository.listAutomations("w1")).map((row) => [row.name, row.status === "PAUSED" ? row.pausedReason : row.status]));

  it("switches on only what went off because this account was gone", async () => {
    await automation("was live", { instagramAccountId: "ig_A" }, "channel_disconnected");
    await automation("switched off by the customer", { instagramAccountId: "ig_A" }, "customer");
    await automation("paused by Linkar", { instagramAccountId: "ig_A" }, "workspace_paused");
    await automation("other account", { instagramAccountId: "ig_B" }, "channel_disconnected");
    await automation("Page", { facebookPageId: "page_1" }, "channel_disconnected");

    await expect(restoreChannelAutomations("w1", { provider: "INSTAGRAM", instagramAccountId: "ig_A" }, repository)).resolves.toEqual({ restored: 1, overLimit: 0 });
    expect(await state()).toEqual({ "was live": "ACTIVE", "switched off by the customer": "customer", "paused by Linkar": "workspace_paused", "other account": "channel_disconnected", Page: "channel_disconnected" });

    await restoreChannelAutomations("w1", { provider: "FACEBOOK", facebookPageId: "page_1" }, repository);
    expect(await state()).toMatchObject({ Page: "ACTIVE", "other account": "channel_disconnected" });
    await expect(restoreChannelAutomations("w1", { provider: "INSTAGRAM", instagramAccountId: "ig_A" }, repository)).resolves.toEqual({ restored: 0, overLimit: 0 });
  });

  it("stays within the plan: the oldest come back, the rest wait for a bigger plan", async () => {
    limits.automationLimit = 3;
    await automation("still live", { instagramAccountId: "ig_B" });
    for (const name of ["first", "second", "third"]) {
      await automation(name, { instagramAccountId: "ig_A" }, "channel_disconnected");
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await expect(restoreChannelAutomations("w1", { provider: "INSTAGRAM", instagramAccountId: "ig_A" }, repository)).resolves.toEqual({ restored: 2, overLimit: 1 });
    expect(await state()).toEqual({ "still live": "ACTIVE", first: "ACTIVE", second: "ACTIVE", third: "plan_limit" });
  });

  it("never fails the connect", async () => {
    await automation("was live", { instagramAccountId: "ig_A" }, "channel_disconnected");
    const broken = { ...repository, updateAutomation: async () => { throw new Error("database went away"); } };
    await expect(restoreChannelAutomations("w1", { provider: "INSTAGRAM", instagramAccountId: "ig_A" }, broken)).resolves.toEqual({ restored: 0, overLimit: 0 });
  });
});
