import { contactAutomationsPaused, MANUAL_REPLY_REASON } from "./manual-reply";
import type { AutomationContactRecord, AutomationParticipantRecord } from "../repository";

/**
 * End date of a pause that lasts until a teammate resumes it ("Hand off to
 * team"). It is a marker, not a moment to wait for: never compute a queue
 * delay from it.
 */
export const PAUSED_UNTIL_RESUMED = "9999-12-31T00:00:00.000Z";

export function isPausedUntilResumed(untilIso: string): boolean {
  return Date.parse(untilIso) >= Date.parse("9000-01-01T00:00:00.000Z");
}

/** Why automations are silent for one person, for the inbox and the contact window. */
export type ContactPause = {
  /** A reply typed by hand pauses for some hours, a handoff until someone resumes. */
  kind: "manual_reply" | "handoff";
  /** When it ends by itself. Absent = it lasts until a teammate resumes it. */
  until?: string;
  /** When it began, when known. */
  since?: string;
  /** The teammate who set it. Absent = unknown (e.g. a reply typed in the Instagram app). */
  byUserId?: string;
  /** What the teammate wrote when handing the chat over. */
  reason?: string;
};

/**
 * The pause that applies to a contact now. Handoffs made before the pause was
 * kept on the contact only marked the campaigns the person was in, so the
 * newest paused `participant` counts as well.
 */
export function describeContactPause(
  contact: Pick<AutomationContactRecord, "automationsPausedUntil" | "automationsPausedReason" | "automationsPausedAt" | "automationsPausedBy">,
  participant: Pick<AutomationParticipantRecord, "pausedAt" | "pausedReason" | "pausedByUserId"> | null | undefined,
  nowMs: number,
): ContactPause | undefined {
  const own: ContactPause | undefined = contactAutomationsPaused(contact, nowMs)
    ? {
      kind: contact.automationsPausedReason === MANUAL_REPLY_REASON ? "manual_reply" : "handoff",
      ...(isPausedUntilResumed(contact.automationsPausedUntil!) ? {} : { until: contact.automationsPausedUntil }),
      ...(contact.automationsPausedAt ? { since: contact.automationsPausedAt } : {}),
      ...(contact.automationsPausedBy ? { byUserId: contact.automationsPausedBy } : {}),
      ...(contact.automationsPausedReason && contact.automationsPausedReason !== MANUAL_REPLY_REASON
        ? { reason: contact.automationsPausedReason }
        : {}),
    }
    : undefined;
  // An open-ended pause on the contact says it all; a timed one ends while the
  // handed-off campaigns stay silent, so those are what the team must see.
  if (own && !own.until) return own;
  if (participant?.pausedAt) {
    return {
      kind: "handoff",
      since: participant.pausedAt,
      ...(participant.pausedByUserId ? { byUserId: participant.pausedByUserId } : {}),
      ...(participant.pausedReason ? { reason: participant.pausedReason } : {}),
    };
  }
  return own;
}
