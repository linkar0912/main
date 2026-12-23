import { beforeEach, describe, expect, it, vi } from "vitest";
// What needs the database's own rules is in plan-service.postgres.test.ts.
const mocks = vi.hoisted(() => ({ create: vi.fn(), plan: vi.fn(), planUpdate: vi.fn(), redemptionUpdate: vi.fn(), redemptionCount: vi.fn(), redemption: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/prisma", () => ({ prisma: {
  planDefinition: { create: mocks.create, findUnique: mocks.plan, updateMany: mocks.planUpdate },
  premiumInviteRedemption: { updateMany: mocks.redemptionUpdate, count: mocks.redemptionCount, findUniqueOrThrow: mocks.redemption },
} }));
const { MAX_PLAN_LIMIT } = await import("@/src/lib/entitlements/types");
const { createAdminPlan, endAdminPremiumAccess, PlanValuesSchema, retireAdminPlan } = await import("./plan-service");
const values = { name: "Growth", memberLimit: 5, automationLimit: 50, instagramConnectionLimit: 5,
  facebookConnectionLimit: 5, sequenceLimit: 25, monthlyBroadcastLimit: 10, monthlyDeliveryLimit: 25000,
  sequencesEnabled: true, broadcastsEnabled: true, trackedLinksEnabled: true, teamEnabled: true, facebookEnabled: true, exportsEnabled: true };
beforeEach(() => { vi.clearAllMocks(); });
describe("admin plan services", () => {
  it("creates a strict plan with a normalized key", async () => {
    mocks.create.mockImplementation(async ({ data }) => ({ ...data, createdAt: new Date(), updatedAt: new Date(), _count: { workspaceEntitlements: 0, entitlementGrants: 0 } }));
    expect(await createAdminPlan({ ...values, key: "Launch" })).toMatchObject({ key: "launch", name: "Growth" });
    expect(mocks.create).toHaveBeenCalledOnce();
  });
  it("still takes a plan from a console page opened before the switch for Linkar's line existed", () => {
    expect(PlanValuesSchema.parse(values)).toEqual(values);
    expect(PlanValuesSchema.parse({ ...values, linkarLineEnabled: false })).toEqual({ ...values, linkarLineEnabled: false });
    expect(PlanValuesSchema.safeParse({ ...values, linkarLineEnabled: null }).success).toBe(false);
  });
  it("refuses a limit larger than the database can count to", async () => {
    expect(PlanValuesSchema.safeParse({ ...values, monthlyDeliveryLimit: MAX_PLAN_LIMIT }).success).toBe(true);
    await expect(createAdminPlan({ ...values, key: "huge", monthlyDeliveryLimit: MAX_PLAN_LIMIT + 1 })).rejects.toThrow();
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe("plan lifecycle guards", () => {
  it("never retires the default free plan", async () => {
    mocks.plan.mockResolvedValue({ key: "free" });
    await expect(retireAdminPlan("plan_free", 1)).rejects.toMatchObject({ status: 409, code: "default_plan_protected" });
    expect(mocks.planUpdate).not.toHaveBeenCalled();
  });
  it("ends active premium access early and reports a missing redemption", async () => {
    mocks.redemptionUpdate.mockResolvedValueOnce({ count: 1 });
    mocks.redemption.mockResolvedValue({ workspaceId: "w1", expiresAt: new Date("2026-10-10T00:00:00.000Z") });
    await expect(endAdminPremiumAccess("code1")).resolves.toEqual({ codeId: "code1", workspaceId: "w1", endedAt: "2026-10-10T00:00:00.000Z" });
    expect(mocks.redemptionUpdate.mock.calls[0][0].where).toMatchObject({ codeId: "code1", expiresAt: { gt: expect.any(Date) } });
    mocks.redemptionUpdate.mockResolvedValueOnce({ count: 0 });
    mocks.redemptionCount.mockResolvedValue(0);
    await expect(endAdminPremiumAccess("missing")).rejects.toMatchObject({ status: 404, code: "premium_redemption_not_found" });
  });
});
