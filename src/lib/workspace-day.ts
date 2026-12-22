/**
 * The workspace's own day. Daily limits, charts and quiet hours all take the
 * time zone from here, so "today" starts at the same midnight everywhere.
 */

/** The clock of a workspace that has not chosen a time zone. */
export const DEFAULT_TIME_ZONE = "Asia/Kolkata";

const DAY_MS = 24 * 60 * 60 * 1_000;

// Building a formatter is slow and charts ask for up to sixty days at once, so
// there is one per zone; null marks a name this runtime does not know.
const clocks = new Map<string, Intl.DateTimeFormat | null>();

function clock(timeZone: string): Intl.DateTimeFormat | null {
  let formatter = clocks.get(timeZone);
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat("en-GB", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      formatter = null;
    }
    clocks.set(timeZone, formatter);
  }
  return formatter;
}

/** The zone a workspace saved, or India's when there is none or this runtime does not know it. */
export function workspaceTimeZone(saved: string | null | undefined): string {
  return saved && clock(saved) ? saved : DEFAULT_TIME_ZONE;
}

/** What the clock on the wall shows there: "2026-12-23 02:00:00". */
export function localTime(at: Date, timeZone: string): string {
  const parts = (clock(timeZone) ?? clock(DEFAULT_TIME_ZONE)!).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
}

/** The calendar date there: "2026-12-23". */
export function localDay(at: Date, timeZone: string): string {
  return localTime(at, timeZone).slice(0, 10);
}

/** The first moment of that calendar date there. */
export function startOfDay(day: string, timeZone: string): Date {
  const midnight = Date.parse(`${day}T00:00:00Z`);
  // Where the clocks change that day, the distance to UTC differs before and
  // after. Of the two answers, the earlier one that is already on this date.
  const starts = [midnight - DAY_MS, midnight + DAY_MS]
    .map((near) => midnight - (Date.parse(`${localTime(new Date(near), timeZone).replace(" ", "T")}Z`) - near))
    .sort((left, right) => left - right);
  return new Date(starts.find((at) => localDay(new Date(at), timeZone) === day) ?? starts[1]);
}

export type WorkspaceDay = { day: string; startsAt: string };

/** The last `count` days there, today included, oldest first. */
export function recentDays(count: number, timeZone: string, now = new Date()): WorkspaceDay[] {
  const today = Date.parse(`${localDay(now, timeZone)}T00:00:00Z`);
  return Array.from({ length: count }, (_, index) => {
    const day = new Date(today - (count - 1 - index) * DAY_MS).toISOString().slice(0, 10);
    return { day, startsAt: startOfDay(day, timeZone).toISOString() };
  });
}

/** The zone in words: "India Standard Time", or its own name when it has none. */
export function timeZoneLabel(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-IN", { timeZone, timeZoneName: "longGeneric" }).formatToParts(new Date());
    return parts.find((part) => part.type === "timeZoneName")?.value ?? timeZone;
  } catch {
    return timeZone;
  }
}
