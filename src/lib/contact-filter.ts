import { z } from "zod";
import { cutText } from "./automation/cut-text";
import type { AutomationContactRecord, AutomationRepository, ContactSearch } from "./repository";

/**
 * Which contacts to list, count or export, beside the stage and the search.
 * Every part that is given has to hold. "From" includes its own moment,
 * "Before" does not, so two ranges that share a boundary share nobody.
 */
export type ContactFilter = {
  tag?: string;
  optedOut?: boolean;
  hasEmail?: boolean;
  /** The automation that collected their email address, or that is set as where they came from. */
  automationId?: string;
  lastSeenFrom?: string;
  lastSeenBefore?: string;
  firstSeenFrom?: string;
  firstSeenBefore?: string;
};

const TIMES = ["lastSeenFrom", "lastSeenBefore", "firstSeenFrom", "firstSeenBefore"] as const;
const FLAGS = ["optedOut", "hasEmail"] as const;
const MAX_VALUE_LENGTH = 128;
const MAX_SEARCH_LENGTH = 100;

/** The moment as stored, or null when it is none, has no time zone, or is outside the years a database takes. */
function readTime(value: string): string | null {
  const parsed = z.iso.datetime({ offset: true }).safeParse(value);
  const iso = parsed.success && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : "";
  return /^(?!0000)\d{4}-/.test(iso) ? iso : null;
}

/** The filter in a request's address. A value that makes no sense is an error, not a filter left out. */
export function readContactFilter(params: URLSearchParams): { filter?: ContactFilter; error?: string } {
  const filter: ContactFilter = {};
  for (const field of ["tag", "automationId"] as const) {
    const value = params.get(field)?.trim();
    if (!value) continue;
    if (value.length > MAX_VALUE_LENGTH) return { error: `${field} is too long.` };
    if (value.includes("\0")) return { error: `${field} holds a character that cannot be in it.` };
    filter[field] = field === "tag" ? value.toLowerCase() : value;
  }
  for (const field of FLAGS) {
    const value = params.get(field);
    if (!value) continue;
    if (value !== "true" && value !== "false") return { error: `${field} must be true or false.` };
    filter[field] = value === "true";
  }
  for (const field of TIMES) {
    const value = params.get(field);
    if (!value) continue;
    const time = readTime(value);
    if (!time) return { error: `${field} must be a date and time with a time zone, such as 2026-12-24T10:00:00+05:30.` };
    filter[field] = time;
  }
  return Object.keys(filter).length ? { filter } : {};
}

/** True when a contact passes: the rule of the memory store. contactFilterSql writes the same as SQL. */
export function contactMatchesFilter(
  contact: Pick<AutomationContactRecord, "tags" | "suppressedAt" | "email" | "emailCapturedBy" | "sourceAutomationId" | "lastSeenAt" | "createdAt">,
  { tag, optedOut, hasEmail, automationId, lastSeenFrom, lastSeenBefore, firstSeenFrom, firstSeenBefore }: ContactFilter,
): boolean {
  if (tag !== undefined && !contact.tags.includes(tag)) return false;
  if (optedOut !== undefined && Boolean(contact.suppressedAt) !== optedOut) return false;
  if (hasEmail !== undefined && Boolean(contact.email) !== hasEmail) return false;
  if (automationId !== undefined && contact.emailCapturedBy !== automationId && contact.sourceAutomationId !== automationId) return false;
  const [lastSeen, firstSeen] = [Date.parse(contact.lastSeenAt), Date.parse(contact.createdAt)];
  if (lastSeenFrom !== undefined && lastSeen < Date.parse(lastSeenFrom)) return false;
  if (lastSeenBefore !== undefined && lastSeen >= Date.parse(lastSeenBefore)) return false;
  if (firstSeenFrom !== undefined && firstSeen < Date.parse(firstSeenFrom)) return false;
  return firstSeenBefore === undefined || firstSeen < Date.parse(firstSeenBefore);
}

/**
 * `q` in a request's address: a username ("@meera" as people type it), an
 * email address, a tag, or the address of the teammate who owns the contact.
 */
export async function readContactSearch(
  repository: Pick<AutomationRepository, "listMembers">,
  workspaceId: string,
  q: string | null,
): Promise<ContactSearch | undefined> {
  const text = cutText((q ?? "").trim().replace(/^@+/, ""), MAX_SEARCH_LENGTH);
  if (!text) return undefined;
  const needle = text.toLowerCase();
  const owners = (await repository.listMembers(workspaceId))
    .flatMap((member) => (member.userId && member.email.toLowerCase().includes(needle) ? [member.userId] : []));
  return { text, ...(owners.length ? { assigneeUserIds: owners } : {}) };
}
