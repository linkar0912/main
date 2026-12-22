/**
 * The audit log keeps a "started" row and a result row for each action. A short
 * activity list shows one line: the result, or "started" while there is none.
 */
export function onePerAction<T extends { requestId: string; phase: string }>(events: T[]): T[] {
  const finished = new Set(events.filter((event) => event.phase !== "ATTEMPT").map((event) => event.requestId));
  return events.filter((event) => event.phase !== "ATTEMPT" || !finished.has(event.requestId));
}
