import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { createMemoryEntitlementRepository } from "./memory-repository";
import { createEntitlementService, EntitlementError } from "./service";

describe("EntitlementService", () => {
  it("allows one Facebook Page on the default free plan", async () => {
    const service = createEntitlementService(createMemoryEntitlementRepository());

    await expect(service.assertEntitled("w1", "facebook", 0)).resolves.toBe(1);
    await expect(service.getEffectiveEntitlements("w1")).resolves.toMatchObject({
      facebookEnabled: true,
      facebookConnectionLimit: 1,
    });
  });

  it("resolves strict workspace overrides over plan defaults", async () => {
    const repository = createMemoryEntitlementRepository({
      plan: {
        key: "free",
        name: "Free",
        memberLimit: 2,
        automationLimit: 3,
        instagramConnectionLimit: 1,
        facebookConnectionLimit: 0,
        sequenceLimit: 0,
        monthlyBroadcastLimit: 0,
        monthlyDeliveryLimit: 100,
        sequencesEnabled: false,
        broadcastsEnabled: false,
        trackedLinksEnabled: false,
        teamEnabled: false,
        facebookEnabled: false,
        exportsEnabled: false,
      },
      overrides: { automationLimit: 10, broadcastsEnabled: true },
    });
    const service = createEntitlementService(repository);

    await expect(service.getEffectiveEntitlements("w1")).resolves.toMatchObject({
      planKey: "free",
      automationLimit: 10,
      monthlyDeliveryLimit: 100,
      broadcastsEnabled: true,
    });
  });

  it("shares one database read between callers that arrive while it is in flight", async () => {
    const repository = createMemoryEntitlementRepository({ plan: { monthlyDeliveryLimit: 500 } });
    const read = vi.spyOn(repository, "getWorkspaceEntitlement");
    const service = createEntitlementService(repository);

    // The worker warms this while an event's other reads run; the send path
    // then asks again before the first read has answered.
    const [warm, send] = await Promise.all([
      service.getMonthlyDeliveryLimit("w1"),
      service.getMonthlyDeliveryLimit("w1"),
    ]);
    expect([warm, send]).toEqual([500, 500]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("says whether messages end with Linkar's line in the same read as the monthly limit", async () => {
    const lineOf = async (plan: { linkarLineEnabled?: boolean }) => {
      const repository = createMemoryEntitlementRepository({ plan });
      const read = vi.spyOn(repository, "getWorkspaceEntitlement");
      const service = createEntitlementService(repository);
      const [, line] = await Promise.all([service.getMonthlyDeliveryLimit("w1"), service.getLinkarLineEnabled("w1")]);
      expect(await service.getLinkarLineEnabled("w1")).toBe(line);
      expect(read).toHaveBeenCalledTimes(1);
      return line;
    };
    expect(await lineOf({})).toBe(true);
    expect(await lineOf({ linkarLineEnabled: false })).toBe(false);
    // Only a plain no switches it off.
    expect(await lineOf({ linkarLineEnabled: undefined })).toBe(true);
  });

  it("never caches a read that was in flight when the plan changed", async () => {
    let monthlyDeliveryLimit = 100;
    const inner = createMemoryEntitlementRepository({ plan: { monthlyDeliveryLimit: 100 } });
    let releaseRead: () => void = () => undefined;
    const repository = {
      ...inner,
      async getWorkspaceEntitlement(workspaceId: string) {
        const limit = monthlyDeliveryLimit;
        await new Promise<void>((resolve) => { releaseRead = resolve; });
        const config = await inner.getWorkspaceEntitlement(workspaceId);
        return config && { ...config, plan: { ...config.plan, monthlyDeliveryLimit: limit } };
      },
    };
    const service = createEntitlementService(repository);

    const stale = service.getMonthlyDeliveryLimit("w1");
    monthlyDeliveryLimit = 5_000; // the owner upgrades mid-read
    service.invalidateWorkspace("w1");
    releaseRead();
    await expect(stale).resolves.toBe(100);

    const fresh = service.getMonthlyDeliveryLimit("w1");
    await Promise.resolve();
    releaseRead();
    await expect(fresh).resolves.toBe(5_000);
  });

  it("rejects unknown override keys instead of silently widening access", async () => {
    const repository = createMemoryEntitlementRepository({ overrides: { secretFeature: true } as never });

    await expect(createEntitlementService(repository).getEffectiveEntitlements("w1"))
      .rejects.toThrow("invalid_entitlement_overrides");
  });

  it("allows only atomic, idempotent reservations within the monthly limit", async () => {
    const repository = createMemoryEntitlementRepository({
      plan: { monthlyDeliveryLimit: 2 },
    });
    const service = createEntitlementService(repository, () => new Date("2026-08-31T10:00:00.000Z"));

    const results = await Promise.all(["d1", "d2", "d3"].map((key) => service.reserveMonthlyDelivery("w1", key)));
    expect(results.filter((result) => result.reserved)).toHaveLength(2);
    await expect(service.reserveMonthlyDelivery("w1", "d1")).resolves.toEqual({ reserved: true, used: 2, limit: 2 });
  });

  it("returns explicit feature and numeric limit errors", async () => {
    const service = createEntitlementService(createMemoryEntitlementRepository({
      plan: { broadcastsEnabled: false, automationLimit: 3 },
    }));

    await expect(service.assertEntitled("w1", "broadcasts", 0)).rejects.toEqual(
      new EntitlementError("entitlement_required", "broadcasts"),
    );
    await expect(service.assertEntitled("w1", "automations", 3)).rejects.toEqual(
      new EntitlementError("limit_reached", "automations", 3, 3),
    );
  });

  it("lets a customer who has just upgraded create more at once, whichever server took the payment", async () => {
    const repository = createMemoryEntitlementRepository({ plan: { automationLimit: 5 } });
    const service = createEntitlementService(repository);
    await expect(service.assertEntitled("w1", "automations", 5)).rejects.toMatchObject({ code: "limit_reached", used: 5, limit: 5 });

    vi.spyOn(repository, "getWorkspaceEntitlement").mockImplementation(
      createMemoryEntitlementRepository({ plan: { automationLimit: 20 } }).getWorkspaceEntitlement,
    );

    await expect(service.assertEntitled("w1", "automations", 5)).resolves.toBe(20);
  });

  it("caches entitlement configuration for 30 seconds without caching usage", async () => {
    const repository = createMemoryEntitlementRepository({
      plan: { monthlyDeliveryLimit: 25 },
    });
    const entitlementRead = vi.spyOn(repository, "getWorkspaceEntitlement");
    let timestamp = Date.parse("2026-08-31T10:00:00.000Z");
    const service = createEntitlementService(repository, () => new Date(timestamp), 30_000);

    await expect(service.getMonthlyDeliveryLimit("w1")).resolves.toBe(25);
    await expect(service.getMonthlyDeliveryLimit("w1")).resolves.toBe(25);
    expect(entitlementRead).toHaveBeenCalledOnce();

    timestamp += 30_001;
    await expect(service.getMonthlyDeliveryLimit("w1")).resolves.toBe(25);
    expect(entitlementRead).toHaveBeenCalledTimes(2);

    await service.reserveMonthlyDelivery("w1", "delivery_1");
    await service.reserveMonthlyDelivery("w1", "delivery_2");
    expect(entitlementRead).toHaveBeenCalledTimes(2);
  });

  it("invalidates one workspace after a webhook changes its plan", async () => {
    const repository = createMemoryEntitlementRepository({ plan: { key: "free", name: "Free", monthlyDeliveryLimit: 1_000 } });
    const read = vi.spyOn(repository, "getWorkspaceEntitlement");
    const service = createEntitlementService(repository);

    await expect(service.getEffectiveEntitlements("w1")).resolves.toMatchObject({ planKey: "free" });
    read.mockResolvedValueOnce({
      plan: {
        key: "creator", name: "Creator", memberLimit: 2, automationLimit: 20,
        instagramConnectionLimit: 2, facebookConnectionLimit: 2, sequenceLimit: 10,
        monthlyBroadcastLimit: 0, monthlyDeliveryLimit: 5_000, sequencesEnabled: true,
        broadcastsEnabled: false, trackedLinksEnabled: true, teamEnabled: true,
        facebookEnabled: true, exportsEnabled: false, linkarLineEnabled: true,
      },
      overrides: {},
    });

    service.invalidateWorkspace("w1");

    await expect(service.getEffectiveEntitlements("w1")).resolves.toMatchObject({ planKey: "creator" });
  });
});
