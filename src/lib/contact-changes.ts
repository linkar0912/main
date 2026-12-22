import { cutText } from "./automation/cut-text";
import { AUTOMATIC_CONTACT_TAGS, LEAD_STATUS_SCORE_DELTA, LEAD_STATUSES, type AutomationContactRecord, type LeadStatus } from "./repository";

export const MAX_CONTACT_NOTES_LENGTH = 4_000;
export const MAX_MANUAL_CONTACT_TAGS = 20;
export const MAX_CONTACT_TAGS = 30;
export const MAX_CONTACT_SCORE = 9_999;

/**
 * A change to the labels people set by hand; automatic labels always stay.
 * `replace` is the whole new set, `add`/`remove` keep what a teammate changed
 * at the same time.
 */
export type ContactTagChange = { replace: string[] } | { add: string[]; remove: string[] };

/** Fields left out stay as they are; null clears. */
export type ContactProfilePatch = {
  leadStatus?: LeadStatus;
  assigneeUserId?: string | null;
  notes?: string | null;
  sourceAutomationId?: string | null;
  tags?: ContactTagChange;
  /** One more line under the notes. Left out when there is no room for it: older notes are never cut. */
  appendNote?: string;
};

/** What a field held when the person began changing it. */
export type ContactProfileBase = Pick<ContactProfilePatch, "leadStatus" | "assigneeUserId" | "notes">;

export function manualTags(tags: readonly string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))]
    .filter((tag) => !(AUTOMATIC_CONTACT_TAGS as readonly string[]).includes(tag));
}

export function trimmedNotes(notes: string | null | undefined): string | null {
  return cutText((notes ?? "").trim(), MAX_CONTACT_NOTES_LENGTH) || null;
}

/** The labels a contact ends up with: its automatic ones, then the manual ones. */
export function changedTags(current: readonly string[], change: ContactTagChange): string[] {
  const automatic = current.filter((tag) => (AUTOMATIC_CONTACT_TAGS as readonly string[]).includes(tag));
  if ("replace" in change) return [...automatic, ...manualTags(change.replace).slice(0, MAX_MANUAL_CONTACT_TAGS)];
  const removed = manualTags(change.remove);
  const kept = manualTags(current).filter((tag) => !removed.includes(tag));
  return [...automatic, ...new Set([...kept, ...manualTags(change.add)])].slice(0, automatic.length + MAX_MANUAL_CONTACT_TAGS);
}

/** False when somebody else changed a field this patch also changes (to something different). */
export function baseStillHolds(
  current: Pick<AutomationContactRecord, "leadStatus" | "assigneeUserId" | "notes">,
  patch: ContactProfilePatch,
  base: ContactProfileBase | undefined,
): boolean {
  if (!base) return true;
  const untouched = (now: string | null, wanted: string | null | undefined, seen: string | null | undefined) =>
    wanted === undefined || seen === undefined || now === (seen || null) || now === (wanted || null);
  return untouched(current.leadStatus, patch.leadStatus, base.leadStatus)
    && untouched(current.assigneeUserId ?? null, patch.assigneeUserId, base.assigneeUserId)
    && untouched(current.notes ?? null, patch.notes === undefined ? undefined : trimmedNotes(patch.notes), base.notes);
}

/** The values a tab had on screen for the fields it changes (`base` in a request), as far as they make sense. */
export function readContactBase(value: unknown): ContactProfileBase & { tags?: string[] } {
  const base = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const text = (field: "assigneeUserId" | "notes") => (base[field] === null || typeof base[field] === "string" ? { [field]: base[field] } : {});
  return {
    ...(typeof base.leadStatus === "string" && (LEAD_STATUSES as readonly string[]).includes(base.leadStatus) ? { leadStatus: base.leadStatus as LeadStatus } : {}),
    ...text("assigneeUserId"),
    ...text("notes"),
    ...(Array.isArray(base.tags) ? { tags: base.tags.filter((tag): tag is string => typeof tag === "string") } : {}),
  };
}

/** `current` with the patch applied: the rules contactChangesSql writes as SQL. */
export function applyContactPatch(current: AutomationContactRecord, patch: ContactProfilePatch): AutomationContactRecord {
  const updated = { ...current };
  if (patch.leadStatus) {
    const delta = LEAD_STATUS_SCORE_DELTA[patch.leadStatus] - LEAD_STATUS_SCORE_DELTA[current.leadStatus];
    updated.leadStatus = patch.leadStatus;
    if (delta !== 0) updated.score = Math.min(Math.max(current.score + delta, 0), MAX_CONTACT_SCORE);
  }
  if (patch.assigneeUserId !== undefined) updated.assigneeUserId = patch.assigneeUserId || undefined;
  if (patch.notes !== undefined) updated.notes = trimmedNotes(patch.notes) ?? undefined;
  if (patch.appendNote) {
    const notes = updated.notes ? `${updated.notes}\n${patch.appendNote}` : patch.appendNote;
    if (notes.length <= MAX_CONTACT_NOTES_LENGTH) updated.notes = notes;
  }
  if (patch.sourceAutomationId !== undefined) updated.sourceAutomationId = patch.sourceAutomationId || undefined;
  if (patch.tags) updated.tags = changedTags(current.tags, patch.tags);
  return updated;
}
