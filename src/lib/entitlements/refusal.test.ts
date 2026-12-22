import { describe, expect, it } from "vitest";
import { toReadableApiError } from "@/src/lib/api-error-message";
import { planRows as plans, type PlanRow } from "@/src/test/plan-limits";
import { entitlementErrorResponse } from "./http";
import { createMemoryEntitlementRepository } from "./memory-repository";
import { planNeeded, readRefusal, refusalFor, refusalMessage } from "./refusal";
import { createEntitlementService } from "./service";
import type { EntitlementCapability } from "./types";

const capabilities: EntitlementCapability[] = ["members", "automations", "instagram", "facebook", "sequences", "broadcasts", "tracked_links", "exports"];

/** The server's own answer to the same question. */
async function serverAnswer(plan: PlanRow, capability: EntitlementCapability, used: number) {
  const service = createEntitlementService(createMemoryEntitlementRepository({ plan }));
  try {
    await service.assertEntitled("ws", capability, used);
    return null;
  } catch (error) {
    const answer = await entitlementErrorResponse(error)!.json() as Record<string, unknown> & { plan: { name: string } | null };
    return { ...answer, plan: answer.plan?.name ?? null };
  }
}

describe("plan refusals", () => {
  it("are known beforehand exactly when the server would refuse", async () => {
    for (const plan of Object.values(plans)) {
      for (const capability of capabilities) {
        for (const used of [0, 1, 2, 5, 10, 25, 50, 99, 100, 101]) {
          const refusal = refusalFor(plan, capability, used);
          // The server also names the plan that has room, as planNeeded does here.
          expect(refusal && { ...refusal, plan: planNeeded(refusal) }, `${plan.key} ${capability} ${used}`).toEqual(await serverAnswer(plan, capability, used));
        }
      }
    }
  });

  it("name the first plan that has it", () => {
    const order = [plans.free, plans.creator, plans.growth, plans.agency];
    for (const capability of capabilities) {
      const refusal = refusalFor(plans.free, capability);
      if (!refusal) continue;
      expect(planNeeded(refusal), capability).toBe(order.find((plan) => refusalFor(plan, capability) === null)!.name);
    }
  });

  it("name the next plan once a limit is reached, while there is one", () => {
    expect(planNeeded(refusalFor(plans.free, "instagram", 1)!)).toBe("Creator");
    expect(planNeeded(refusalFor(plans.growth, "broadcasts", 10)!)).toBe("Agency");
    expect(planNeeded(refusalFor(plans.agency, "automations", 100)!)).toBeNull();
  });

  it("say what the plan allows, what the next one allows, and what else helps", () => {
    const say = (plan: PlanRow, capability: EntitlementCapability, used: number) => refusalMessage(refusalFor(plan, capability, used)!);
    expect(say(plans.free, "sequences", 0)).toBe("Sequences come with the Creator plan and above. See Billing.");
    expect(say(plans.free, "tracked_links", 0)).toBe("Tracked links come with the Creator plan and above. See Billing.");
    expect(say(plans.creator, "broadcasts", 0)).toBe("Broadcasts come with the Growth plan and above. See Billing.");
    expect(say(plans.creator, "exports", 0)).toBe("CSV exports come with the Growth plan and above. See Billing.");
    expect(say(plans.free, "automations", 5)).toBe("Your plan allows 5 automations, and you have 5. The Creator plan allows 20: see Billing, or delete one you no longer need.");
    expect(say(plans.free, "instagram", 1)).toBe("Your plan allows 1 Instagram account, and you have 1. The Creator plan allows 2: see Billing, or disconnect one first.");
    expect(say(plans.creator, "members", 2)).toBe("Your plan allows 2 people, and you have 2, counting open invitations. The Growth plan allows 5: see Billing, or revoke an invitation.");
    expect(say(plans.agency, "sequences", 50)).toBe("Your plan allows 50 sequences, and you have 50. Delete one you no longer need.");
    expect(say(plans.growth, "broadcasts", 10)).toBe("You have used all 10 broadcasts your plan includes this month. The count starts again next month. The Agency plan allows 25: see Billing.");
    expect(say(plans.agency, "broadcasts", 25)).toBe("You have used all 25 broadcasts your plan includes this month. The count starts again next month.");
  });

  it("offer no bigger plan where none helps", () => {
    expect(refusalMessage({ error: "entitlement_required", capability: "facebook" })).toBe("Facebook Pages are not part of your plan.");
    expect(refusalMessage({ error: "limit_reached", capability: "instagram" })).toBe("Your plan has no room for another Instagram account. See Billing, or disconnect one first.");
    // A limit of none is not having it at all.
    expect(refusalMessage({ error: "limit_reached", capability: "sequences", used: 0, limit: 0 })).toBe("Sequences come with the Creator plan and above. See Billing.");
  });

  it("never promise a new month for things that are not counted per month", () => {
    for (const capability of ["members", "automations", "instagram", "facebook", "sequences"] as const) {
      expect(refusalMessage({ error: "limit_reached", capability, used: 3, limit: 3 })).not.toMatch(/month/);
    }
  });

  it("read the server's answers, also short ones", () => {
    expect(toReadableApiError({ error: "entitlement_required", capability: "sequences" }, "Could not save"))
      .toBe("Sequences come with the Creator plan and above. See Billing.");
    // A reply from the inbox once the month's messages are used up names no numbers.
    expect(toReadableApiError({ error: "limit_reached", capability: "deliveries" }, "Could not send"))
      .toBe("You have used all the messages your plan includes this month. The count starts again next month. See Billing.");
    expect(toReadableApiError("limit_reached", "Could not save")).toBe("Your plan has no room for more of these. See Billing.");
    expect(toReadableApiError({ error: "limit_reached", capability: "something_new" }, "Could not save")).toBe("Your plan has no room for more of these. See Billing.");
    expect(toReadableApiError({ error: "That name is taken." }, "Could not save")).toBe("That name is taken.");
    expect(toReadableApiError({}, "Could not save")).toBe("Could not save");
    expect(readRefusal({ error: "forbidden", capability: "exports" })).toBeNull();
  });
});
