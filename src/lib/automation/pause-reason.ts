/**
 * Why an automation or a sequence is paused. Stored beside its PAUSED status,
 * so that whatever paused it can put back exactly what it paused and nothing
 * the customer switched off themselves.
 *
 * - `customer`: someone in the workspace switched it off. Nothing but a person
 *   may switch it on again.
 * - `plan_limit`: it is over what the workspace's plan allows. Comes back with
 *   a bigger plan, oldest first. Room alone brings nothing back.
 * - `channel_disconnected`: its Instagram account or Facebook Page went away.
 *   Comes back when that same account or Page is connected again.
 * - `workspace_paused`: Linkar's owner paused the whole workspace from the
 *   console. Comes back with "Resume".
 *
 * A paused row without a reason is older than this column: treat it as
 * `customer`. Switching something on always clears the reason.
 *
 * "Archive" in the console pauses too, and leaves the choice with the customer:
 * once they switch it on again it is no longer archived, so "Pause live
 * automations" and "Resume" treat it like the others.
 */
export const PAUSE_REASONS = ["customer", "plan_limit", "channel_disconnected", "workspace_paused"] as const;

export type PauseReason = (typeof PAUSE_REASONS)[number];

export function toPauseReason(value: string | null | undefined): PauseReason | undefined {
  return PAUSE_REASONS.find((reason) => reason === value);
}

/** The pause columns that go with a status change, or nothing when the status stays. */
export function pauseColumnsFor(
  status: "DRAFT" | "ACTIVE" | "PAUSED" | undefined,
  reason: PauseReason | undefined,
  at: Date,
): { pausedAt: Date | null; pausedReason: PauseReason | null; archivedAt?: null } | Record<string, never> {
  if (status === undefined) return {};
  if (status === "PAUSED") return { pausedAt: at, pausedReason: reason ?? "customer" };
  return { pausedAt: null, pausedReason: null, ...(status === "ACTIVE" ? { archivedAt: null } : {}) };
}
