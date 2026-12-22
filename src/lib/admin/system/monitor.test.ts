import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { createSystemMonitor } = await import("./monitor");

const healthy = { state: "healthy" };
const parts = { web: healthy, database: healthy, redis: healthy, worker: healthy };

describe("system monitor", () => {
  it("snapshots, reconciles, then dispatches pending lifecycle alerts", async () => {
    const snapshot = { ...parts, generatedAt: "2026-09-05T06:00:00Z", stuckClaims: 0, deletionJobs: { failed: 0 }, billing: { failedWebhooksLastHour: 0, driftedSubscriptions: 0 }, queues: [] };
    const candidates = [{ fingerprint: "component:redis" }];
    const dependencies = {
      snapshot: vi.fn().mockResolvedValue(snapshot),
      evaluate: vi.fn().mockReturnValue(candidates),
      reconcile: vi.fn().mockResolvedValue([{ kind: "OPENED", incident: { id: "i_1" } }]),
      dispatch: vi.fn().mockResolvedValue({ attempted: 1, delivered: 1 }),
      now: () => new Date("2026-09-05T06:00:00Z"),
    };
    const monitor = createSystemMonitor(dependencies as never);
    await expect(monitor.run()).resolves.toMatchObject({ candidates: 1, lifecycleChanges: 1, alertsDelivered: 1 });
    expect(dependencies.evaluate).toHaveBeenCalledWith(snapshot, expect.any(Date), new Map());
    expect(dependencies.reconcile).toHaveBeenCalledWith(candidates, expect.anything(), expect.any(Date), new Set());
    expect(dependencies.dispatch).toHaveBeenCalledWith(expect.any(Date));
  });

  it("does not overlap a slow monitoring run", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const monitor = createSystemMonitor({
      snapshot: vi.fn().mockImplementation(() => pending.then(() => ({ ...parts, generatedAt: new Date().toISOString(), stuckClaims: 0, deletionJobs: { failed: 0 }, billing: { failedWebhooksLastHour: 0, driftedSubscriptions: 0 }, queues: [] }))),
      evaluate: vi.fn().mockReturnValue([]), reconcile: vi.fn().mockResolvedValue([]),
      dispatch: vi.fn().mockResolvedValue({ attempted: 0, delivered: 0 }), now: () => new Date(),
    } as never);
    const first = monitor.run();
    await expect(monitor.run()).resolves.toEqual({ skipped: true });
    release();
    await first;
  });

  it("counts missed answers in a row, and starts again once the part answers", async () => {
    const snapshots = ["unknown", "unknown", "healthy", "unknown", "unknown", "unknown"].map((state) => ({
      ...parts, database: { state }, generatedAt: new Date().toISOString(), stuckClaims: 0, deletionJobs: { failed: 0 }, billing: { failedWebhooksLastHour: 0, driftedSubscriptions: 0 }, queues: [],
    }));
    const missed: Array<number | undefined> = [];
    const monitor = createSystemMonitor({
      snapshot: vi.fn().mockImplementation(async () => snapshots.shift()),
      evaluate: vi.fn().mockImplementation((_snapshot, _now, checks: Map<string, number>) => { missed.push(checks.get("component:database")); return []; }),
      reconcile: vi.fn().mockResolvedValue([]), dispatch: vi.fn().mockResolvedValue({ attempted: 0, delivered: 0 }), now: () => new Date(),
    } as never);
    for (let check = 0; check < 6; check += 1) await monitor.run();
    expect(missed).toEqual([1, 2, undefined, 1, 2, 3]);
  });
});
