/**
 * Instagram takes messages for 24 hours after a person's last one, and people
 * join a sequence with a message. A step due later than that only reaches
 * someone who has written again meanwhile.
 */
type TimedStep = { delayHours: number | string };

/** Hours after joining at which each step is due. */
export function hoursAfterJoining(steps: readonly TimedStep[]): number[] {
  let total = 0;
  return steps.map((step) => {
    total += Math.max(0, Math.round(Number(step.delayHours) || 0));
    return total;
  });
}

/** Number of the first step that only people who write again get, or null when everyone can get them all. */
export function firstLateStep(steps: readonly TimedStep[]): number | null {
  const index = hoursAfterJoining(steps).findIndex((hours) => hours >= 24);
  return index === -1 ? null : index + 1;
}

/** The gap a new step starts with: the next day, or what is left of the 24 hours. */
export function nextStepDelay(steps: readonly TimedStep[]): number {
  return Math.max(1, Math.min(20, 23 - (hoursAfterJoining(steps).at(-1) ?? 0)));
}
