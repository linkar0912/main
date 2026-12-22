import { onForget } from "@/src/lib/client/private-memory";
import type { InboxAccount, InboxContact, InboxFiltersValue, InboxMember } from "./types";

export type InboxListSnapshot = {
  contacts: InboxContact[];
  members: InboxMember[];
  accounts: InboxAccount[];
  nextCursor?: string;
  fetchedAt: number;
  // Fetcher identity ties the cache to the current session/test stub; a
  // swapped global fetch (new login, new test) implicitly invalidates it.
  fetcher?: typeof fetch;
};

// Stale-while-revalidate per filter set, mirroring src/lib/client/workspace-data.ts:
// revisiting the inbox paints the last roster instantly while a background
// refresh runs, instead of skeleton-flashing on every navigation.
const INBOX_FRESH_FOR_MS = 120_000;
const INBOX_CACHE_LIMIT = 20;
const inboxFirstPageCache = new Map<string, InboxListSnapshot>();
onForget(() => inboxFirstPageCache.clear());

export function inboxCacheKey(filters: InboxFiltersValue): string {
  return JSON.stringify(filters);
}

export function readInboxCache(filters: InboxFiltersValue): { snapshot?: InboxListSnapshot; fresh: boolean } {
  const snapshot = inboxFirstPageCache.get(inboxCacheKey(filters));
  if (!snapshot || snapshot.fetcher !== fetch) return { fresh: false };
  return { snapshot, fresh: Date.now() - snapshot.fetchedAt < INBOX_FRESH_FOR_MS };
}

export function writeInboxCache(filters: InboxFiltersValue, snapshot: Omit<InboxListSnapshot, "fetchedAt" | "fetcher">): void {
  while (inboxFirstPageCache.size >= INBOX_CACHE_LIMIT) {
    const oldest = inboxFirstPageCache.keys().next().value;
    if (oldest === undefined) break;
    inboxFirstPageCache.delete(oldest);
  }
  inboxFirstPageCache.set(inboxCacheKey(filters), { ...snapshot, fetchedAt: Date.now(), fetcher: fetch });
}

type RowChange = (contact: InboxContact) => InboxContact;
const listeners = new Set<(contactId: string, change: RowChange) => void>();
/** Longer than any answer can still be on its way. */
const RECENT_MS = 60_000;
let recentChanges: { contactId: string; change: RowChange; at: number }[] = [];
onForget(() => { recentChanges = []; });

/** Tells an open inbox about every change to one person's row. */
export function onRowChange(listener: (contactId: string, change: RowChange) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Changes one person's row wherever it is kept: on screen, and in every list
 * remembered for another filter, so going back to one never shows the old
 * state. Works while the inbox is closed too (a reply may settle later).
 */
export function changeRow(contactId: string, change: RowChange): void {
  const at = Date.now();
  recentChanges = [...recentChanges.filter((recent) => at - recent.at < RECENT_MS), { contactId, change, at }];
  for (const snapshot of inboxFirstPageCache.values()) {
    snapshot.contacts = snapshot.contacts.map((contact) => contact.id === contactId ? change(contact) : contact);
  }
  for (const listener of listeners) listener(contactId, change);
}

/** People as the server had them at `askedAt`, with what was changed here while the answer was on its way. */
export function withRecentChanges(contacts: InboxContact[], askedAt: number): InboxContact[] {
  const missed = recentChanges.filter((recent) => recent.at >= askedAt);
  if (missed.length === 0) return contacts;
  return contacts.map((contact) => missed.reduce((current, { contactId, change }) => contactId === current.id ? change(current) : current, contact));
}
