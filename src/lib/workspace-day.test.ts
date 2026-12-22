import { describe, expect, it } from "vitest";
import { localDay, localTime, recentDays, startOfDay, timeZoneLabel, workspaceTimeZone } from "./workspace-day";

const INDIA = "Asia/Kolkata";

describe("the workspace's day", () => {
  it("is India's until the workspace chooses a time zone", () => {
    expect(workspaceTimeZone(null)).toBe(INDIA);
    expect(workspaceTimeZone("Not/AZone")).toBe(INDIA);
    expect(workspaceTimeZone("Asia/Dubai")).toBe("Asia/Dubai");
    // Many browsers in India still report the older name.
    expect(workspaceTimeZone("Asia/Calcutta")).toBe("Asia/Calcutta");
  });

  it("changes at midnight there, not at 5:30 in the morning", () => {
    expect(localDay(new Date("2026-12-22T18:29:59.999Z"), INDIA)).toBe("2026-12-22");
    expect(localDay(new Date("2026-12-22T18:30:00.000Z"), INDIA)).toBe("2026-12-23");
    expect(localTime(new Date("2026-12-22T20:30:00.000Z"), INDIA)).toBe("2026-12-23 02:00:00");
  });

  it("knows the moment a day starts, also where the clocks change", () => {
    const start = (day: string, zone: string) => startOfDay(day, zone).toISOString();
    expect(start("2026-12-23", INDIA)).toBe("2026-12-22T18:30:00.000Z");
    expect(start("2026-12-23", "UTC")).toBe("2026-12-23T00:00:00.000Z");
    // Clocks change in the small hours of the day itself.
    expect(start("2026-03-08", "America/New_York")).toBe("2026-03-08T05:00:00.000Z");
    expect(start("2026-11-01", "America/New_York")).toBe("2026-11-01T04:00:00.000Z");
    expect(start("2026-11-02", "America/New_York")).toBe("2026-11-02T05:00:00.000Z");
    // Clocks go forward at midnight: the day starts at one o'clock.
    expect(start("2026-03-08", "America/Havana")).toBe("2026-03-08T05:00:00.000Z");
    expect(start("2026-04-24", "Africa/Cairo")).toBe("2026-04-23T22:00:00.000Z");
    // Clocks go back at midnight: the hour before still belongs to the day before.
    expect(start("2026-10-30", "Africa/Cairo")).toBe("2026-10-29T22:00:00.000Z");
  });

  it("lists the last days, today last, each starting where the one before ends", () => {
    const days = recentDays(3, INDIA, new Date("2026-12-22T20:30:00.000Z"));
    expect(days).toEqual([
      { day: "2026-12-21", startsAt: "2026-12-20T18:30:00.000Z" },
      { day: "2026-12-22", startsAt: "2026-12-21T18:30:00.000Z" },
      { day: "2026-12-23", startsAt: "2026-12-22T18:30:00.000Z" },
    ]);
    expect(recentDays(60, "America/New_York", new Date("2026-03-20T12:00:00.000Z")).map((entry) => localTime(new Date(entry.startsAt), "America/New_York").slice(11)))
      .toEqual(Array(60).fill("00:00:00"));
  });

  it("names the time zone in words", () => {
    expect(timeZoneLabel(INDIA)).toBe("India Standard Time");
    expect(timeZoneLabel("Asia/Calcutta")).toBe("India Standard Time");
    expect(timeZoneLabel("Not/AZone")).toBe("Not/AZone");
  });
});
