import type { FlowFollowUpJob } from "../queue";
import { renderTemplate } from "./send-limits";
import type { FlowFollowUp } from "./types";

/** The wait a new reminder starts with: hours for the person to answer, and still inside Instagram's 24. */
export const DEFAULT_REMINDER_MINUTES = 20 * 60;

/**
 * What to tell the owner when a reminder waits too long to reach anyone, or
 * null. Instagram takes messages for 24 hours after the person's last one, and
 * whoever writes again gets no reminder. Waits that were saved this way stay
 * as they are.
 */
export function reminderReachProblem(...delayMinutes: number[]): string | null {
  return delayMinutes.some((minutes) => minutes >= 24 * 60)
    ? "Nobody gets a reminder set to 24 hours or more, because Instagram only allows messages for 24 hours after the person’s last one. Choose a shorter wait, such as 1200 minutes (20 hours)."
    : null;
}

type ReminderMessage = FlowFollowUpJob["message"];

function sameReminder(a: FlowFollowUp, b: FlowFollowUp): boolean {
  return a.text === b.text && a.buttonLabel === b.buttonLabel && a.url === b.url;
}

/**
 * What a waiting reminder should say now, or null when the owner removed it.
 * An unchanged reminder goes out as promised, a corrected one with its new
 * words. `followUps` are the automation's reminders today; the job carries
 * those of the day it was queued, so one that only moved up a place is not
 * mistaken for a correction and sent twice.
 */
export function currentReminder(job: FlowFollowUpJob, followUps: FlowFollowUp[]): ReminderMessage | null {
  const index = Number(job.deliveryKey.slice(job.deliveryKey.lastIndexOf(":") + 1));
  const samePlace = followUps[index]?.delayMinutes === job.delayMinutes ? followUps[index] : undefined;
  const queued = job.reminders?.[index];
  // A job from before jobs carried their reminders only tells its place.
  if (!queued) return samePlace ? job.message : null;
  if (followUps.some((followUp) => sameReminder(followUp, queued))) return job.message;
  if (!samePlace || job.reminders!.some((reminder) => sameReminder(reminder, samePlace))) return null;
  const text = renderTemplate(samePlace.text, job.variables ?? {});
  return samePlace.buttonLabel && samePlace.url
    ? { type: "button", text, buttonLabel: renderTemplate(samePlace.buttonLabel, job.variables ?? {}), url: samePlace.url }
    : { type: "text", text };
}
