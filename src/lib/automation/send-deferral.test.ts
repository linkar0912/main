import { describe, expect, it } from "vitest";
import { SendDeferredError, spreadWait } from "./send-deferral";

const MINUTE = 60_000;

describe("spreadWait", () => {
  it("spreads sends held until the same moment over a quarter of the wait", () => {
    expect(spreadWait(60 * MINUTE, Infinity, () => 0)).toBe(60 * MINUTE);
    expect(spreadWait(60 * MINUTE, Infinity, () => 1)).toBe(75 * MINUTE);
  });

  it("spreads over at least a minute and at most half an hour", () => {
    expect(spreadWait(10_000, Infinity, () => 1)).toBe(10_000 + MINUTE);
    expect(spreadWait(10 * 60 * MINUTE, Infinity, () => 1)).toBe(10 * 60 * MINUTE + 30 * MINUTE);
  });

  it("stays inside the longest wait that still helps", () => {
    expect(spreadWait(60 * MINUTE, 65 * MINUTE, () => 1)).toBe(65 * MINUTE);
    // Too late already: no extra wait on top, the caller decides what happens.
    expect(spreadWait(60 * MINUTE, 50 * MINUTE, () => 1)).toBe(60 * MINUTE);
  });

  it("puts 200 held sends minutes apart, not in one burst", () => {
    const waits = Array.from({ length: 200 }, () => new SendDeferredError("Quiet hours", 8 * 60 * MINUTE).delayMs);
    const minutes = waits.map((wait) => Math.floor(wait / MINUTE));
    const busiest = Math.max(...[...new Set(minutes)].map((minute) => minutes.filter((entry) => entry === minute).length));
    expect(busiest).toBeLessThan(40);
  });
});
