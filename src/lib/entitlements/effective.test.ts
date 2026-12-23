import { describe, expect, it } from "vitest";

import { bestOfPlans, customExtras, customRestrictions, withCustomLimits } from "./effective";
import type { PlanEntitlements } from "./types";

const free: PlanEntitlements = {
  key: "free", name: "Free", memberLimit: 1, automationLimit: 5, instagramConnectionLimit: 1,
  facebookConnectionLimit: 1, sequenceLimit: 0, monthlyBroadcastLimit: 0, monthlyDeliveryLimit: 1_000,
  sequencesEnabled: false, broadcastsEnabled: false, trackedLinksEnabled: false, teamEnabled: false, facebookEnabled: true, exportsEnabled: false,
  linkarLineEnabled: true,
};
const growth: PlanEntitlements = {
  ...free, key: "growth", name: "Growth", memberLimit: 5, automationLimit: 50, instagramConnectionLimit: 5, sequenceLimit: 25,
  monthlyBroadcastLimit: 10, monthlyDeliveryLimit: 25_000, sequencesEnabled: true, broadcastsEnabled: true, teamEnabled: true, exportsEnabled: true,
};
const custom: PlanEntitlements = { ...free, key: "partner", name: "Partner", automationLimit: 200, monthlyDeliveryLimit: 10_000, trackedLinksEnabled: true };

describe("several plans at once", () => {
  it("takes the highest of each limit and the name of the highest plan", () => {
    const best = bestOfPlans(growth, [custom, null, undefined]);
    expect(best).toMatchObject({ key: "growth", name: "Growth", automationLimit: 200, monthlyDeliveryLimit: 25_000, trackedLinksEnabled: true, exportsEnabled: true });
    expect(bestOfPlans(free, [growth])).toEqual(growth);
    expect(bestOfPlans(growth, [free])).toEqual(growth);
    expect(bestOfPlans(growth, [{ ...custom, memberLimit: null }]).memberLimit).toBeNull();
  });

  it("puts Linkar's line under messages only while none of them is without it", () => {
    const without = (plan: PlanEntitlements) => ({ ...plan, linkarLineEnabled: false });
    expect(bestOfPlans(free, [growth, custom]).linkarLineEnabled).toBe(true);
    // Whichever plan it is: the one they pay for, a gift, or the smaller of the two.
    expect(bestOfPlans(without(growth), [custom, null]).linkarLineEnabled).toBe(false);
    expect(bestOfPlans(free, [without(growth), custom]).linkarLineEnabled).toBe(false);
    expect(bestOfPlans(growth, [without(free)])).toEqual(without(growth));
    expect(bestOfPlans(without(growth), [null, undefined])).toEqual(without(growth));
  });
});

describe("custom limits", () => {
  // The owner gave a Free customer 2,000 messages and 8 automations.
  const gift = { monthlyDeliveryLimit: 2_000, automationLimit: 8, exportsEnabled: true };

  it("are a minimum once the customer pays for a bigger plan, and still there when they stop", () => {
    const extras = customExtras(free, gift);
    expect(extras).toEqual(["automationLimit", "monthlyDeliveryLimit", "exportsEnabled"]);
    expect(withCustomLimits(growth, gift, extras)).toMatchObject({ monthlyDeliveryLimit: 25_000, automationLimit: 50, exportsEnabled: true });
    expect(withCustomLimits(free, gift, extras)).toMatchObject({ monthlyDeliveryLimit: 2_000, automationLimit: 8, exportsEnabled: true });
  });

  it("still hold a customer back where the owner meant to", () => {
    const restriction = { automationLimit: 2, broadcastsEnabled: false, monthlyDeliveryLimit: null };
    const extras = customExtras(growth, restriction);
    expect(extras).toEqual(["monthlyDeliveryLimit"]);
    expect(withCustomLimits(growth, restriction, extras)).toMatchObject({ automationLimit: 2, broadcastsEnabled: false, monthlyDeliveryLimit: null });
    expect(withCustomLimits(free, restriction, extras)).toMatchObject({ automationLimit: 2, broadcastsEnabled: false, monthlyDeliveryLimit: null });
  });

  it("keep replacing the plan's value on rows saved before extras were marked", () => {
    expect(withCustomLimits(growth, gift, null)).toMatchObject({ monthlyDeliveryLimit: 2_000, automationLimit: 8 });
  });

  it("leave Linkar's line under messages to the plan", () => {
    const plan = { ...free, linkarLineEnabled: false };
    expect(withCustomLimits(plan, gift, customExtras(plan, gift)).linkarLineEnabled).toBe(false);
    expect(withCustomLimits(plan, gift, null).linkarLineEnabled).toBe(false);
    expect(withCustomLimits(free, gift, null).linkarLineEnabled).toBe(true);
  });

  it("are named as holding a customer back only when the customer really gets less", () => {
    expect(customRestrictions(growth, gift, null)).toEqual(["automationLimit", "monthlyDeliveryLimit"]);
    // The same numbers as extras on a smaller plan: nothing is lost.
    expect(customRestrictions(growth, gift, customExtras(free, gift))).toEqual([]);
    expect(customRestrictions({ ...growth, automationLimit: null }, { automationLimit: 500, memberLimit: null }, null)).toEqual(["automationLimit"]);
    // Switching off what the plan doesn't have changes nothing.
    expect(customRestrictions(free, { broadcastsEnabled: false }, null)).toEqual([]);
    expect(customRestrictions(growth, { broadcastsEnabled: false }, [])).toEqual(["broadcastsEnabled"]);
  });
});
