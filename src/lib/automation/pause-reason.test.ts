import { describe, expect, it } from "vitest";
import { pauseColumnsFor, toPauseReason } from "./pause-reason";

const at = new Date("2026-12-23T00:00:00.000Z");

describe("pause reasons", () => {
  it("records who paused something, and the customer when nobody says", () => {
    expect(pauseColumnsFor("PAUSED", "plan_limit", at)).toEqual({ pausedAt: at, pausedReason: "plan_limit" });
    expect(pauseColumnsFor("PAUSED", undefined, at)).toEqual({ pausedAt: at, pausedReason: "customer" });
  });

  it("clears the reason when something is switched on or becomes a draft", () => {
    expect(pauseColumnsFor("ACTIVE", undefined, at)).toEqual({ pausedAt: null, pausedReason: null, archivedAt: null });
    expect(pauseColumnsFor("DRAFT", undefined, at)).toEqual({ pausedAt: null, pausedReason: null });
  });

  it("leaves the reason alone when the status does not change", () => {
    expect(pauseColumnsFor(undefined, undefined, at)).toEqual({});
  });

  it("reads only known reasons back", () => {
    expect(toPauseReason("channel_disconnected")).toBe("channel_disconnected");
    expect(toPauseReason("something else")).toBeUndefined();
    expect(toPauseReason(null)).toBeUndefined();
  });
});
