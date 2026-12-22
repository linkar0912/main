import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { EntitlementError } from "./error";
import { entitlementErrorResponse } from "./http";
import { neededPlan } from "./needed-plan";

describe("the plan a refusal names", () => {
  it("is the smallest one that includes it", () => {
    for (const [capability, plan] of [
      ["sequences", "Creator"], ["tracked_links", "Creator"], ["members", "Creator"], ["broadcasts", "Growth"], ["exports", "Growth"],
    ] as const) expect(neededPlan(capability)?.name, capability).toBe(plan);
  });

  it("is the smallest one with more room than the limit that was reached", () => {
    expect(neededPlan("automations", 5)?.name).toBe("Creator");
    expect(neededPlan("automations", 20)?.name).toBe("Growth");
    // A custom limit between two plans.
    expect(neededPlan("automations", 60)?.name).toBe("Agency");
    expect(neededPlan("deliveries", 25_000)?.name).toBe("Agency");
  });

  it("is nothing when no plan has more, or the workspace was restricted by hand", () => {
    expect(neededPlan("automations", 100)).toBeNull();
    expect(neededPlan("instagram", 10)).toBeNull();
    expect(neededPlan("facebook")).toBeNull();
  });

  it("travels with every refusal, beside a code that stays the same", async () => {
    const answer = (error: EntitlementError) => entitlementErrorResponse(error)!;
    const required = answer(new EntitlementError("entitlement_required", "exports"));
    expect(required.status).toBe(403);
    await expect(required.json()).resolves.toEqual({ error: "entitlement_required", capability: "exports", plan: { key: "growth", name: "Growth" } });
    const over = answer(new EntitlementError("account_over_limit", "instagram", 3, 2));
    expect(over.status).toBe(409);
    await expect(over.json()).resolves.toEqual({ error: "account_over_limit", capability: "instagram", used: 3, limit: 2, plan: { key: "growth", name: "Growth" } });
  });
});
