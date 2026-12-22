"use client";

import { Presence } from "@/src/components/ui/use-presence";
import { Fragment, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ArrowLeft, ArrowUp, BellOff, BellRing, Check, ChevronDown, Clock3, ExternalLink, Inbox, Info, MoreHorizontal, PauseCircle, PenLine, RotateCcw, Star, UserRound, X } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ContactDetailModal, type ContactUpdate } from "../contact-detail-modal";
import { formatDateParts, formatDateTime, formatShortDate, formatTime } from "@/src/lib/format-date";
import { RelativeTime } from "../ui/relative-time";
import { ActivityContentSkeleton } from "../skeleton";
import { Collapse } from "../ui/collapse";
import { SocialAvatar } from "../social-avatar";
import { ConversationHeaderActions, type InboxOperation } from "./conversation-header-actions";
import { InboxFilters } from "./inbox-filters";
import { groupConversations, lastSpeaker, type ConversationGroupKey } from "./conversation-groups";
import { changeRow, onRowChange, readInboxCache, withRecentChanges, writeInboxCache } from "./inbox-cache";
import { ask } from "./inbox-request";
import { PauseNote } from "./pause-note";
import { discardReply, drafts, isUnsent, localReplies, markRepliesSeen, retryReply, sendReply, withLocalReplies, yieldToServer } from "./replies";
import type { InboxAccount, InboxContact, InboxFiltersValue, InboxMember, InboxMessage } from "./types";
import { markAssignedChatSeen, refreshAssignedChats, useAssignedChats, type AssignedChat } from "@/src/lib/client/assigned-chats";
import { replaceAddress, useBackToClose, useNarrowScreen } from "@/src/lib/client/back-to-close";
import { backoffDelay } from "@/src/lib/client/workspace-data";

const DEFAULT_FILTERS: InboxFiltersValue = {
  query: "",
  status: "all",
  unread: false,
  assignment: "all",
  favorite: false,
  label: "",
  reminder: "all",
  account: "",
  sort: "newest",
};
const MAX_MESSAGE_LENGTH = 1_000;
/** Messages this close together from the same side read as one burst. */
const GROUP_GAP_MS = 5 * 60_000;

function displayName(contact: Pick<InboxContact, "username">): string {
  // No raw ID suffix: the preview line and time already tell unnamed rows apart.
  return contact.username ? `@${contact.username.replace(/^@+/, "")}` : "Instagram contact";
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function daysAgo(value: string): number {
  return Math.round((startOfDay(new Date()) - startOfDay(new Date(value))) / 86_400_000);
}

function formatListTime(value: string): string {
  const age = daysAgo(value);
  if (age <= 0) return formatTime(value);
  if (age === 1) return "Yesterday";
  if (age < 7) return formatDateParts(value, { weekday: "short" });
  return formatShortDate(value);
}

function formatDayLabel(value: string): string {
  const age = daysAgo(value);
  if (age <= 0) return "Today";
  if (age === 1) return "Yesterday";
  const date = new Date(value);
  return formatDateParts(date, age < 7 ? { weekday: "long" } : { weekday: "short", month: "short", day: "numeric", ...(date.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) });
}

function formatBubbleTime(value: string): string {
  return formatTime(value);
}

function isReminderDue(value?: string): boolean {
  return value ? Date.parse(value) <= Date.now() : false;
}

/** "Reminder due", or when it is set for ("Tomorrow 10:00") with the full time on hover. */
function ReminderLabel({ value }: { value: string }) {
  if (isReminderDue(value)) return <>Reminder due</>;
  return <RelativeTime value={value} />;
}

/** The pause that silences automations for someone right now. The list may have been read a while ago. */
function pauseOf(contact: InboxContact): InboxContact["pause"] {
  const { pause } = contact;
  return pause && (!pause.until || Date.parse(pause.until) > Date.now()) ? pause : undefined;
}

function inboxUrl(filters: InboxFiltersValue, cursor?: string): string {
  const params = new URLSearchParams();
  if (cursor) params.set("cursor", cursor);
  if (filters.query.trim()) params.set("query", filters.query.trim());
  if (filters.status !== "all") params.set("status", filters.status);
  if (filters.unread) params.set("unread", "true");
  if (filters.assignment !== "all") params.set("assignment", filters.assignment);
  if (filters.favorite) params.set("favorite", "true");
  if (filters.label) params.set("label", filters.label);
  if (filters.reminder !== "all") params.set("reminder", filters.reminder);
  if (filters.account) params.set("account", filters.account);
  if (filters.sort !== "newest") params.set("sort", filters.sort);
  const query = params.toString();
  return query ? `/api/inbox?${query}` : "/api/inbox";
}

function mergeContacts(current: InboxContact[], incoming: InboxContact[]): InboxContact[] {
  const seen = new Set(current.map((contact) => contact.id));
  return [...current, ...incoming.filter((contact) => !seen.has(contact.id))];
}

function mergeMessages(older: InboxMessage[], current: InboxMessage[]): InboxMessage[] {
  const seen = new Set(older.map((message) => message.id));
  return [...older, ...current.filter((message) => !seen.has(message.id))];
}

/**
 * Folds the newest server page of a conversation into what's on screen.
 * The new page wins for anything they both hold (status updates), and
 * messages from older pages stay.
 */
export function mergeLiveMessages(current: InboxMessage[], latest: InboxMessage[]): InboxMessage[] {
  const fresh = new Set(latest.map((message) => message.id));
  return [...current.filter((message) => !fresh.has(message.id)), ...latest].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** Keeps pages already scrolled into view while the first page refreshes in place. */
export function mergeLiveContacts(current: InboxContact[], firstPage: InboxContact[]): InboxContact[] {
  const fresh = new Set(firstPage.map((contact) => contact.id));
  return [...firstPage, ...current.filter((contact) => !fresh.has(contact.id))];
}

type ConversationChange = InboxOperation | { action: "mark_read" };

/** The one field a change is about, with its new value. */
function changedField(change: ConversationChange): Partial<InboxContact> {
  switch (change.action) {
    case "mark_read": return { unread: false };
    case "set_status": return { inboxStatus: change.status };
    case "set_favorite": return { favorite: change.favorite };
    case "set_reminder": return { reminderAt: change.reminderAt ?? undefined };
    case "set_assignment": return { assigneeUserId: change.assigneeUserId ?? undefined };
  }
}

type InboxPage = { contacts: InboxContact[]; members?: InboxMember[]; accounts?: InboxAccount[]; nextCursor?: string; needsProfileEnrichment?: boolean };
type ConversationPage = { contact?: InboxContact; messages: InboxMessage[]; nextCursor?: string };

/** One page of the list. A change made here while it was on its way is newer than the answer. */
async function askForPeople(url: string, options: Parameters<typeof ask>[1]) {
  const askedAt = Date.now();
  const answer = await ask<InboxPage>(url, options);
  return answer.data ? { ...answer, data: { ...answer.data, contacts: withRecentChanges(answer.data.contacts, askedAt) } } : answer;
}

/**
 * Requests answer late, out of order, or after somebody moved on. So every
 * look at a filter and every opening of a conversation has a number of its
 * own, everything that belongs to it lives in one object, and an answer only
 * ever changes the object it was asked for. Moving on replaces the object:
 * nothing of the one before, not even a "Loading…", can stay behind.
 */
let lastNumber = 0;
function nextNumber(): number {
  lastNumber += 1;
  return lastNumber;
}

/** The list of people under one filter. */
type Roster = {
  visit: number;
  requests: AbortController;
  filters: InboxFiltersValue;
  contacts: InboxContact[];
  members: InboxMember[];
  accounts: InboxAccount[];
  nextCursor?: string;
  /** There is nothing to show yet; the first page is on its way. */
  loading: boolean;
  /** No list was on this screen before. */
  first: boolean;
  loadingMore: boolean;
  /** Older people were loaded below the first page. */
  extended: boolean;
  error: string;
  moreError: string;
};

/** The open conversation: the person, their messages and whatever is said about them. */
type Thread = {
  opening: number;
  requests: AbortController;
  contactId: string;
  /** Unknown at first when it was opened by a link to somebody who is not in the list. */
  contact?: InboxContact;
  state: "loading" | "ready" | "failed" | "gone";
  /** What the server has. Replies on their way are in replies.ts. */
  messages: InboxMessage[];
  cursor?: string;
  olderLoading: boolean;
  resuming: boolean;
  error: string;
  // Screen readers hear only newly arrived inbound messages, not every
  // re-render of the thread (sends, status changes, loading earlier pages).
  announcement: string;
  detailsOpen: boolean;
  // Phones fold the owner / reminder / close controls behind one button so the
  // thread keeps its height; wider panes always show them.
  optionsOpen: boolean;
  /** Counts up when the cursor should go to the reply box ("Reply" on a row). */
  focus: number;
};

/** A new look at the list: what was remembered for this filter, or nothing yet. */
function visitFilters(filters: InboxFiltersValue, previous?: Roster): Roster {
  const { snapshot } = readInboxCache(filters);
  return {
    visit: nextNumber(),
    requests: new AbortController(),
    filters,
    contacts: snapshot?.contacts ?? [],
    members: snapshot?.members ?? previous?.members ?? [],
    accounts: snapshot?.accounts ?? previous?.accounts ?? [],
    nextCursor: snapshot?.nextCursor,
    loading: !snapshot,
    first: previous ? previous.first && previous.loading : true,
    loadingMore: false,
    extended: false,
    error: "",
    moreError: "",
  };
}

/** The list with a new first page. `live` pages leave everybody already on screen there. */
function withFirstPage(roster: Roster, page: InboxPage, live: boolean): Roster {
  const fresh = new Set(page.contacts.map((contact) => contact.id));
  // Nobody in common while there is more: people are missing in between, so start again from the new page.
  const joins = !page.nextCursor || roster.contacts.some((contact) => fresh.has(contact.id));
  const keep = joins && (live || roster.extended || roster.loadingMore);
  return {
    ...roster,
    contacts: keep ? mergeLiveContacts(roster.contacts, page.contacts) : page.contacts,
    nextCursor: keep ? roster.nextCursor : page.nextCursor,
    members: page.members ?? roster.members,
    accounts: page.accounts ?? roster.accounts,
    loading: false,
    first: false,
    extended: keep && roster.extended,
    error: "",
  };
}

/** The conversation with the newest messages from the server. */
function withNewestMessages(thread: Thread, page: ConversationPage): Pick<Thread, "messages" | "cursor"> {
  const known = new Set(thread.messages.map((message) => message.id));
  // As in the list: when the new page does not reach what is on screen, there is a gap in between.
  const joins = !page.nextCursor || page.messages.some((message) => known.has(message.id));
  return thread.messages.length > 0 && joins
    ? { messages: mergeLiveMessages(thread.messages, page.messages), cursor: thread.cursor }
    : { messages: page.messages, cursor: page.nextCursor };
}

/** The person was deleted: nothing more is asked or sent, what is on screen stays. */
function conversationGone(thread: Thread): Thread {
  return { ...thread, state: "gone", error: "This conversation is no longer available." };
}

/** What a screen reader says about messages that have just come in. */
function announceArrived(known: InboxMessage[], latest: InboxMessage[], name: string): string | undefined {
  const ids = new Set(known.map((message) => message.id));
  const arrived = latest.filter((message) => message.direction === "inbound" && !ids.has(message.id));
  if (arrived.length === 0) return undefined;
  return arrived.length === 1
    ? `New message from ${name}: ${arrived[0].text}`
    : `${arrived.length} new messages from ${name}. Latest: ${arrived[arrived.length - 1].text}`;
}

/** State whose latest value an answer that arrives later can still look at. */
function useLatest<Value>(initial: () => Value) {
  const [value, setValue] = useState(initial);
  const latest = useRef(value);
  const show = useCallback((next: Value) => {
    latest.current = next;
    setValue(next);
  }, []);
  return [value, latest, show] as const;
}

/** How often an open inbox checks for new messages while the tab is visible. */
export const INBOX_LIVE_REFRESH_MS = 8_000;
/** Failed checks back off from that, doubling each time, up to this. */
export const INBOX_LIVE_REFRESH_MAX_MS = 120_000;
/** Each request of a live check gives up after this long, and the check counts as failed. */
export const INBOX_LIVE_TIMEOUT_MS = 15_000;
/**
 * While checks back off, a tab coming back into view checks once at once
 * if the last attempt is at least this old (or as soon as it is), instead
 * of waiting out a backoff of up to two minutes.
 */
const INBOX_VISIBLE_RECHECK_MS = 2 * INBOX_LIVE_REFRESH_MS;

/**
 * The wait before the next live check: the normal pace while checks work,
 * then twice as long after each failure in a row (16 s, 32 s... up to two
 * minutes, spread a little so open tabs do not retry together).
 */
export function liveRefreshDelay(failures: number, random: () => number = Math.random): number {
  if (failures <= 0) return INBOX_LIVE_REFRESH_MS;
  return backoffDelay(failures + 1, { baseMs: INBOX_LIVE_REFRESH_MS, capMs: INBOX_LIVE_REFRESH_MAX_MS, random });
}

type MessageGroup = { key: string; day?: string; direction: InboxMessage["direction"]; messages: InboxMessage[] };

/** Splits a thread into day sections and same-sender bursts. */
function groupMessages(messages: InboxMessage[]): MessageGroup[] {
  const groups: MessageGroup[] = [];
  let lastDay = "";
  for (const message of messages) {
    const day = new Date(message.at).toDateString();
    const previous = groups.at(-1);
    const lastAt = previous?.messages.at(-1)?.at;
    const continues = previous
      && day === lastDay
      && previous.direction === message.direction
      && lastAt !== undefined
      && Math.abs(Date.parse(message.at) - Date.parse(lastAt)) < GROUP_GAP_MS;
    if (continues) {
      previous.messages.push(message);
    } else {
      groups.push({ key: message.id, direction: message.direction, messages: [message], ...(day !== lastDay ? { day: message.at } : {}) });
    }
    lastDay = day;
  }
  return groups;
}

const IMAGE_ATTACHMENTS = new Set(["image", "animated_image_share", "sticker"]);
const ATTACHMENT_LINK_LABELS: Record<string, string> = {
  video: "Watch video",
  audio: "Play voice message",
  file: "Open file",
  share: "Open post",
  ig_post: "Open post",
  ig_reel: "Open reel",
  reel: "Open reel",
};

/** Text plus whatever the contact attached. Meta's CDN links expire, so a
 *  photo that no longer loads falls back to its label. */
function MessageBody({ message }: { message: InboxMessage }) {
  const [imageFailed, setImageFailed] = useState(false);
  const attachment = message.attachment;
  const url = attachment?.url;
  const showImage = Boolean(url && attachment && IMAGE_ATTACHMENTS.has(attachment.type) && !imageFailed);
  const showText = !showImage || message.text !== attachment?.label;
  return <>
    {showImage && <a className="ibx-attachment-image" href={url} target="_blank" rel="noopener noreferrer">
      {/* eslint-disable-next-line @next/next/no-img-element -- expiring Meta CDN URL, not a static asset */}
      <img src={url} alt={attachment!.label} loading="lazy" referrerPolicy="no-referrer" onError={() => setImageFailed(true)} />
    </a>}
    {showText && <p>{message.text}</p>}
    {url && attachment && !showImage && ATTACHMENT_LINK_LABELS[attachment.type] && <a className="ibx-attachment-link" href={url} target="_blank" rel="noopener noreferrer">
      {ATTACHMENT_LINK_LABELS[attachment.type]} <ExternalLink size={12} aria-hidden="true" />
    </a>}
  </>;
}

function DeliveryState({ message, onRetry, onDiscard }: { message: InboxMessage; onRetry?: () => void; onDiscard?: () => void }) {
  if (message.direction !== "outbound") return null;
  if (message.status === "sending") return <span className="ibx-state is-sending"><Clock3 size={12} aria-hidden="true" />Sending</span>;
  if (isUnsent(message)) {
    return <span className={`ibx-state ${message.status === "failed" ? "is-failed" : ""}`}>
      <AlertCircle size={12} aria-hidden="true" />{message.status === "failed" ? "Not sent" : "Delivery unconfirmed"}
      {onRetry && <button type="button" onClick={onRetry}><RotateCcw size={12} aria-hidden="true" />Retry</button>}
      {onDiscard && <button type="button" onClick={onDiscard}><X size={12} aria-hidden="true" />Discard</button>}
    </span>;
  }
  return <span className="ibx-state is-sent"><Check size={12} aria-hidden="true" />Sent</span>;
}

/**
 * Follows /activity?contact=<id> (from the command palette or an email), also
 * while the inbox is open already, and then takes the parameter out of the
 * address: the same link works again, and Back never reopens that person.
 */
function LinkedConversation({ onFollow }: { onFollow: (contactId: string) => void }) {
  // Null outside the app's router (previews and tests).
  const params = useSearchParams() as URLSearchParams | null;
  const linkedId = (params ?? new URLSearchParams(typeof window === "undefined" ? "" : window.location.search)).get("contact")?.trim();
  const follow = useEffectEvent(onFollow);
  useEffect(() => {
    if (!linkedId) return;
    follow(linkedId);
    const url = new URL(window.location.href);
    url.searchParams.delete("contact");
    replaceAddress(url.pathname + url.search + url.hash);
  }, [linkedId]);
  return null;
}

/** What this tab still holds for someone: a half-typed reply, or one that did not go out. */
function UnfinishedTags({ contactId, open }: { contactId: string; open: boolean }) {
  const draft = drafts.use(contactId).trim();
  const unsent = localReplies.use(contactId).filter(isUnsent);
  return <>
    {unsent.length > 0 && <span className="ibx-tag is-failed"><AlertCircle size={12} aria-hidden="true" />{unsent.some((reply) => reply.status === "failed") ? "Not sent" : "Unconfirmed"}</span>}
    {draft && !open && <span className="ibx-tag"><PenLine size={12} aria-hidden="true" />Draft</span>}
  </>;
}

/** Replies that did not go out in conversations that are not open. Nobody would see them otherwise. */
function UnsentNotice({ except, onOpen }: { except?: string; onOpen: (contactId: string) => void }) {
  const unsent = [...localReplies.useAll()].flatMap(([contactId, replies]) => {
    const reply = contactId === except ? undefined : replies.findLast((candidate) => isUnsent(candidate) && !candidate.seen);
    return reply ? [{ contactId, reply }] : [];
  });
  const last = unsent.at(-1);
  if (!last) return null;
  const others = unsent.length - 1;
  return <p className="ibx-banner ibx-notice is-error" role="alert">
    <AlertCircle size={16} aria-hidden="true" />
    <span>
      Your reply to {last.reply.to} {last.reply.status === "failed" ? "was not sent." : "is not confirmed."}
      {others > 0 && ` The same goes for ${others === 1 ? "1 more chat" : `${others} more chats`}.`}
    </span>
    <button type="button" aria-label={`Open your reply to ${last.reply.to}`} onClick={() => onOpen(last.contactId)}>Open</button>
  </p>;
}

/** Chats a teammate gave to whoever is signed in, until they open them. */
function AssignedNotice({ chats, onOpen }: { chats: AssignedChat[]; onOpen: (contactId: string) => void }) {
  return chats.slice(0, 3).map((chat) => {
    const name = chat.username ? `@${chat.username}` : "someone on Instagram";
    return <p key={chat.contactId} className="ibx-banner is-paused" role="status">
      <UserRound size={16} aria-hidden="true" />
      <span>{chat.by ?? "A teammate"} gave you the chat with {name}{chat.reason ? `: ${chat.reason}` : "."}</span>
      <button type="button" aria-label={`Open your chat with ${name}`} onClick={() => onOpen(chat.contactId)}>Open</button>
    </p>;
  });
}

/** The reply box of one conversation. What is typed belongs to that person, not to the box. */
function Composer({ contactId, name, focus, onSend }: { contactId: string; name: string; focus: number; onSend: (text: string) => void }) {
  const draft = drafts.use(contactId);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const tooLong = draft.trim().length > MAX_MESSAGE_LENGTH;

  // After "Reply", the composer for the newly opened thread takes focus.
  useEffect(() => {
    if (focus > 0) composerRef.current?.focus();
  }, [focus]);

  // Grow the composer with its content, up to the CSS max-height.
  useLayoutEffect(() => {
    const element = composerRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [draft]);

  function sendMessage() {
    const text = draft.trim();
    if (!text || text.length > MAX_MESSAGE_LENGTH) return;
    drafts.change(contactId, () => "");
    onSend(text);
  }

  return <form className="ibx-composer" onSubmit={(event) => { event.preventDefault(); sendMessage(); }}>
    <div className={`ibx-composer-field ${tooLong ? "is-over" : ""}`}>
      <textarea ref={composerRef} aria-label={`Message ${name}`} placeholder="Write a reply" rows={1} value={draft} onChange={(event) => { const typed = event.target.value; drafts.change(contactId, () => typed); }} onKeyDown={(event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); sendMessage(); }
      }} />
      <button type="submit" aria-label="Send message" disabled={!draft.trim() || tooLong}><ArrowUp size={18} strokeWidth={2.4} /></button>
    </div>
    <small className="ibx-composer-hint">{draft.length > MAX_MESSAGE_LENGTH * 0.8 ? <span className={tooLong ? "is-over" : ""}>{draft.trim().length}/{MAX_MESSAGE_LENGTH} characters</span> : <span>Enter to send, Shift+Enter for a new line</span>}</small>
  </form>;
}

/** A contact-first, text-only Instagram conversation desk. */
export function InstagramInbox({ onLinkFollowed }: { onLinkFollowed?: () => void } = {}) {
  const [roster, rosterRef, showRoster] = useLatest<Roster>(() => visitFilters(DEFAULT_FILTERS));
  const [thread, threadRef, showThread] = useLatest<Thread | null>(() => null);
  const { visit, filters, contacts, members, accounts, nextCursor } = roster;
  /** A change that failed for somebody whose conversation is not open. */
  const [notice, setNotice] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<ConversationGroupKey>>(() => new Set());
  const messageEndRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  /** The newest message is in view, so the next one may scroll into it. */
  const atEndRef = useRef(true);
  const narrow = useNarrowScreen();
  const assignedChats = useAssignedChats();
  const replies = localReplies.use(thread?.contactId ?? "");
  const allReplies = localReplies.useAll();

  function changeRoster(visit: number, change: (roster: Roster) => Roster) {
    if (rosterRef.current.visit === visit) showRoster(change(rosterRef.current));
  }

  function changeThread(opening: number, change: (thread: Thread) => Thread) {
    const current = threadRef.current;
    if (current?.opening === opening) showThread(change(current));
  }

  // Every change to somebody's row, from here, from a reply that has just
  // settled or from the contact window, also reaches their open conversation.
  const applyRowChange = useEffectEvent((contactId: string, change: (contact: InboxContact) => InboxContact) => {
    changeRoster(rosterRef.current.visit, (current) => ({
      ...current, contacts: current.contacts.map((contact) => contact.id === contactId ? change(contact) : contact),
    }));
    const open = threadRef.current;
    if (open?.contactId === contactId && open.contact) showThread({ ...open, contact: change(open.contact) });
  });
  useEffect(() => onRowChange((contactId, change) => applyRowChange(contactId, change)), []);

  /** Says what went wrong where the person is looking: in that conversation, or above the list. */
  function sayFailed(contact: Pick<InboxContact, "id" | "username">, error: string) {
    const open = threadRef.current;
    if (open?.contactId === contact.id) showThread({ ...open, error });
    else setNotice(`${displayName(contact)}: ${error}`);
  }

  function rememberFirstPage(filters: InboxFiltersValue, page: InboxPage) {
    writeInboxCache(filters, { contacts: page.contacts, members: page.members ?? [], accounts: page.accounts ?? [], nextCursor: page.nextCursor });
  }

  async function loadFirstPage() {
    const { visit, filters, requests } = rosterRef.current;
    changeRoster(visit, (current) => ({ ...current, loading: current.contacts.length === 0, error: "" }));
    const { data: page, error } = await askForPeople(inboxUrl(filters), { signal: requests.signal, fallback: "Could not load inbox" });
    changeRoster(visit, (current) => page ? withFirstPage(current, page, false) : { ...current, loading: false, first: false, error });
    if (!page) return;
    rememberFirstPage(filters, page);
    if (!page.needsProfileEnrichment) return;
    const enrichUrl = new URL(inboxUrl(filters), window.location.origin);
    enrichUrl.searchParams.set("enrich", "1");
    const { data: enriched } = await ask<InboxPage>(enrichUrl.pathname + enrichUrl.search, { signal: requests.signal, fallback: "" });
    for (const { id, username, avatarUrl } of enriched?.contacts ?? []) {
      changeRow(id, (contact) => ({ ...contact, username: username ?? contact.username, avatarUrl: avatarUrl || contact.avatarUrl }));
    }
  }

  async function loadMore() {
    const { visit, filters, requests, nextCursor: cursor, loadingMore } = rosterRef.current;
    if (!cursor || loadingMore) return;
    changeRoster(visit, (current) => ({ ...current, loadingMore: true, moreError: "" }));
    const { data: page, error } = await askForPeople(inboxUrl(filters, cursor), { signal: requests.signal, fallback: "Could not load more conversations" });
    changeRoster(visit, (current) => {
      const settled = { ...current, loadingMore: false };
      if (!page) return { ...settled, moreError: error };
      // The list started again from a newer page meanwhile: these people do not follow it.
      if (current.nextCursor !== cursor) return settled;
      return { ...settled, extended: true, contacts: mergeContacts(current.contacts, page.contacts), nextCursor: page.nextCursor };
    });
  }

  const startVisit = useEffectEvent(() => {
    // A list seen moments ago needs no request.
    if (!readInboxCache(filters).fresh) void loadFirstPage();
  });
  const searching = filters.query !== "";
  useEffect(() => {
    const timer = window.setTimeout(() => startVisit(), searching ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [visit, searching]);

  // Leaving the inbox: what is still on its way for the open conversation is
  // dropped, so it cannot be marked as read unseen.
  useEffect(() => () => {
    threadRef.current?.requests.abort();
    threadRef.current = null;
  }, [threadRef]);

  /** Puts the newest part of a conversation on screen, if that conversation is still the open one. */
  function showNewestMessages(opening: number, page: ConversationPage, askedAt: number) {
    const open = threadRef.current;
    if (open?.opening !== opening) return;
    const opened = open.state !== "ready";
    const contact = page.contact ? withRecentChanges([page.contact], askedAt)[0] : open.contact;
    showThread({
      ...open,
      ...withNewestMessages(open, page),
      contact,
      state: "ready",
      error: opened ? "" : open.error,
      announcement: opened ? "" : announceArrived(open.messages, page.messages, contact ? displayName(contact) : "this contact") ?? open.announcement,
    });
    yieldToServer(open.contactId, page.messages, askedAt, opened);
    markAssignedChatSeen(open.contactId);
    if (contact?.unread) void patchContact(contact, { action: "mark_read" });
  }

  const checkingRef = useRef(false);
  /**
   * Live updates: new DMs and replies show up without a reload. One quiet
   * check while the tab is visible; says whether it worked, so the timer can
   * back off. It never waits for a conversation or an older page to load.
   */
  const refreshLive = useEffectEvent(async (): Promise<"ok" | "failed" | "skipped"> => {
    const { visit, filters, requests, loading } = rosterRef.current;
    if (checkingRef.current || loading || document.visibilityState !== "visible") return "skipped";
    checkingRef.current = true;
    try {
      void refreshAssignedChats();
      // A check that hangs gives up (and backs off) instead of holding every later check.
      const { data: page } = await askForPeople(inboxUrl(filters), { signal: requests.signal, limitMs: INBOX_LIVE_TIMEOUT_MS, fallback: "" });
      // Another filter was picked meanwhile; its own first page is on the way.
      if (rosterRef.current.visit !== visit) return "ok";
      // A failed list means the server is struggling: skip the thread too.
      if (!page) return "failed";
      changeRoster(visit, (current) => withFirstPage(current, page, true));
      rememberFirstPage(filters, page);

      const open = threadRef.current;
      const row = open?.contact && page.contacts.find((contact) => contact.id === open.contactId);
      // The list does not know about handoffs from before pauses were kept on the contact.
      if (row) changeThread(open.opening, (current) => ({ ...current, contact: { ...row, pause: row.pause ?? current.contact?.pause } }));
      if (!open || open.state === "loading" || open.state === "gone") return "ok";
      const askedAt = Date.now();
      const { data: conversation, status } = await ask<ConversationPage>(`/api/inbox/${open.contactId}`, { signal: open.requests.signal, limitMs: INBOX_LIVE_TIMEOUT_MS, fallback: "" });
      if (threadRef.current?.opening !== open.opening) return "ok";
      if (conversation) {
        showNewestMessages(open.opening, conversation, askedAt);
        return "ok";
      }
      if (status === 404) changeThread(open.opening, conversationGone);
      // Only a struggling server slows the checks down (5xx, 429, or no
      // answer at all). Any other refusal is about this one conversation,
      // so the list keeps its normal pace.
      return status >= 400 && status < 500 && status !== 429 ? "ok" : "failed";
    } finally {
      checkingRef.current = false;
    }
  });
  // Each check schedules the next one, so checks never pile up, and a run of
  // failures (a 502 during an outage) slows them down instead of keeping a
  // struggling server busy every 8 seconds.
  useEffect(() => {
    let timer: number | undefined;
    let dueAt = 0;
    let stopped = false;
    let failures = 0;
    // When the last check that actually asked the server started.
    let lastAttemptAt = 0;
    const schedule = (delay = liveRefreshDelay(failures)) => {
      window.clearTimeout(timer);
      dueAt = Date.now() + delay;
      timer = window.setTimeout(() => void tick(), delay);
    };
    const tick = async () => {
      const startedAt = Date.now();
      const outcome = await refreshLive();
      if (stopped) return;
      if (outcome !== "skipped") lastAttemptAt = startedAt;
      if (outcome === "failed") failures += 1;
      else if (outcome === "ok") failures = 0;
      schedule();
    };
    // Coming back to the tab checks at once. While checks are backing off it
    // still checks once, at once if the last attempt is 16 s old or more
    // (otherwise as soon as it is), so a tab that sat out an outage does not
    // wait up to two minutes for the next check.
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const wait = failures > 0 ? Math.max(0, lastAttemptAt + INBOX_VISIBLE_RECHECK_MS - Date.now()) : 0;
      if (wait === 0) {
        window.clearTimeout(timer);
        void tick();
      } else if (dueAt - Date.now() > wait) {
        schedule(wait);
      }
    };
    schedule();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const selectedId = thread?.contactId;
  const labels = useMemo(() => Array.from(new Set(contacts.flatMap((contact) => contact.tags))).sort(), [contacts]);
  const memberNames = useMemo(() => new Map(members.map((member) => [member.userId, member.email.split("@")[0]])), [members]);
  const accountNames = useMemo(() => new Map(accounts.map((account) => [account.id, account.username ? `@${account.username}` : "Instagram account"])), [accounts]);
  const messages = useMemo(() => withLocalReplies(thread?.messages ?? [], replies), [thread?.messages, replies]);
  const groups = useMemo(() => groupMessages(messages), [messages]);
  const filtersActive = JSON.stringify(filters) !== JSON.stringify(DEFAULT_FILTERS);
  // The open thread knows who spoke last before the list does, and a reply on
  // its way counts wherever it is; every other row uses the server's
  // lastMessageDirection.
  const openSpeaker = thread?.state === "ready" ? lastSpeaker(messages) : undefined;
  const conversationGroups = useMemo(
    () => groupConversations(contacts, (contactId) => contactId === selectedId
      ? openSpeaker
      : allReplies.get(contactId)?.some((reply) => reply.status === "sending") ? "outbound" : undefined),
    [contacts, openSpeaker, selectedId, allReplies],
  );

  function toggleGroup(key: ConversationGroupKey) {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  /** Which of the workspace's accounts someone writes to; only worth saying when it is not the only one. */
  function accountLabel(contact: InboxContact): string | undefined {
    if (!contact.accountId || accounts.length === 0) return undefined;
    const name = accountNames.get(contact.accountId);
    if (!name) return "Account no longer connected";
    return accounts.length > 1 ? name : undefined;
  }

  /** Saves a change to one conversation. It shows at once, and goes back if the server does not take it. */
  async function patchContact(contact: InboxContact, operation: ConversationChange) {
    const changed = changedField(operation);
    changeRow(contact.id, (current) => ({ ...current, ...changed }));
    const { data, current: theirs, error } = await ask<{ contact?: Partial<InboxContact> }>(`/api/inbox/${contact.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      // The owner on screen goes along, so a teammate who was faster is not overruled.
      body: JSON.stringify(operation.action === "set_assignment" ? { ...operation, from: contact.assigneeUserId ?? null } : operation),
      fallback: "Could not update conversation",
    });
    if (data) {
      // Again, for an answer that was read just before this was saved.
      changeRow(contact.id, (current) => ({ ...current, ...changed }));
      return;
    }
    const field = Object.keys(changed)[0] as keyof InboxContact;
    // Only this one field, and only if nothing newer was picked meanwhile.
    changeRow(contact.id, (current) => current[field] === changed[field] ? { ...current, [field]: (theirs?.contact ?? contact)[field] } : current);
    // Nobody asked for the read mark; the next check tries again.
    if (operation.action !== "mark_read") sayFailed(contact, error);
  }

  async function resumeAutomations(open: Thread, contact: InboxContact) {
    changeThread(open.opening, (current) => ({ ...current, resuming: true, error: "" }));
    const { data, error } = await ask(`/api/contacts/${contact.id}/handoff`, { method: "DELETE", fallback: "Could not resume automations" });
    changeThread(open.opening, (current) => ({ ...current, resuming: false }));
    if (data) changeRow(contact.id, (current) => ({ ...current, pause: undefined }));
    else sayFailed(contact, error);
  }

  /** Carries who spoke last in the thread being left onto its row, until the next list refresh. */
  function rememberOpenSpeaker() {
    const open = threadRef.current;
    const speaker = open ? lastSpeaker(open.messages) : undefined;
    if (open && speaker) changeRow(open.contactId, (contact) => contact.lastMessageDirection === speaker ? contact : { ...contact, lastMessageDirection: speaker });
  }

  function closeConversation() {
    rememberOpenSpeaker();
    threadRef.current?.requests.abort();
    showThread(null);
  }
  // On a phone the conversation covers the list, so Back returns to the list.
  useBackToClose(narrow && thread !== null, closeConversation);

  /** Mirrors stage, owner, tag and pause changes from the contact window into the list. */
  function applyContactUpdate(contactId: string, update: ContactUpdate) {
    const fields: Partial<InboxContact> = {};
    if (update.leadStatus) fields.leadStatus = update.leadStatus;
    if (update.tags) fields.tags = update.tags;
    // Present-but-undefined means the owner or the pause was cleared.
    if ("assigneeUserId" in update) fields.assigneeUserId = update.assigneeUserId;
    if ("pause" in update) fields.pause = update.pause;
    changeRow(contactId, (contact) => ({ ...contact, ...fields }));
  }

  async function openConversation(contactId: string, { focus = false, again = false } = {}) {
    const previous = threadRef.current;
    if (previous?.contactId === contactId && !again && previous.state !== "failed") {
      if (focus) showThread({ ...previous, focus: previous.focus + 1 });
      return;
    }
    if (previous?.contactId !== contactId) rememberOpenSpeaker();
    previous?.requests.abort();
    const opening = nextNumber();
    const requests = new AbortController();
    atEndRef.current = true;
    showThread({
      opening, requests, contactId,
      contact: rosterRef.current.contacts.find((contact) => contact.id === contactId) ?? (previous?.contactId === contactId ? previous.contact : undefined),
      state: "loading", messages: [], olderLoading: false, resuming: false, error: "", announcement: "",
      // Beside the conversation the contact window follows; on a phone it would cover it.
      detailsOpen: !narrow && Boolean(previous?.detailsOpen),
      optionsOpen: false,
      focus: focus ? 1 : 0,
    });
    const askedAt = Date.now();
    const { data, status, error } = await ask<ConversationPage>(`/api/inbox/${contactId}`, { signal: requests.signal, fallback: "Could not load conversation" });
    if (data) showNewestMessages(opening, data, askedAt);
    else changeThread(opening, (current) => status === 404 ? conversationGone(current) : { ...current, state: "failed", error });
  }

  async function loadEarlier() {
    const open = threadRef.current;
    if (!open?.cursor || open.olderLoading) return;
    const { opening, contactId, cursor, requests } = open;
    changeThread(opening, (current) => ({ ...current, olderLoading: true, error: "" }));
    const { data: page, error } = await ask<ConversationPage>(`/api/inbox/${contactId}?cursor=${encodeURIComponent(cursor)}`, { signal: requests.signal, fallback: "Could not load earlier messages" });
    const container = messagesRef.current;
    const previousScrollHeight = container?.scrollHeight ?? 0;
    const previousScrollTop = container?.scrollTop ?? 0;
    changeThread(opening, (current) => {
      const settled = { ...current, olderLoading: false };
      if (!page) return { ...settled, error };
      if (current.cursor !== cursor) return settled;
      return { ...settled, messages: mergeMessages(page.messages, current.messages), cursor: page.nextCursor };
    });
    requestAnimationFrame(() => {
      if (container && threadRef.current?.opening === opening) container.scrollTop = previousScrollTop + (container.scrollHeight - previousScrollHeight);
    });
  }

  function followLink(contactId: string) {
    onLinkFollowed?.();
    void openConversation(contactId, { again: threadRef.current?.contactId === contactId && threadRef.current.state === "gone" });
  }

  const threadShown = thread !== null && thread.state !== "loading";
  // A reply that failed is on screen now, so it needs no notice of its own.
  useEffect(() => {
    if (threadShown && selectedId) markRepliesSeen(selectedId);
  }, [threadShown, selectedId, replies]);

  // The end of the thread comes into view when it opens and when something is
  // added there, unless somebody is reading further up.
  const last = messages.at(-1);
  const lastKey = last && `${last.clientKey ?? last.id} ${last.status}`;
  useEffect(() => {
    if (!atEndRef.current || !lastKey) return;
    if (typeof messageEndRef.current?.scrollIntoView === "function") messageEndRef.current.scrollIntoView({ block: "nearest" });
  }, [threadShown, selectedId, lastKey]);

  const toolbar = <InboxFilters value={filters} labels={labels} accounts={accounts} onChange={changeFilters} />;
  function changeFilters(next: InboxFiltersValue) {
    closeConversation();
    rosterRef.current.requests.abort();
    showRoster(visitFilters(next, rosterRef.current));
  }

  const linked = <Suspense key="linked" fallback={null}><LinkedConversation onFollow={followLink} /></Suspense>;
  if (roster.first && roster.loading && !thread) return <>{toolbar}<ActivityContentSkeleton />{linked}</>;

  const inboxEmpty = contacts.length === 0 && !filtersActive && !roster.loading && !roster.error;

  function renderRow(contact: InboxContact, group: ConversationGroupKey) {
    const name = displayName(contact);
    const isSelected = selectedId === contact.id;
    const assignee = contact.assigneeUserId ? memberNames.get(contact.assigneeUserId) ?? "Assigned" : undefined;
    const reminderDue = isReminderDue(contact.reminderAt);
    const account = accountLabel(contact);
    // One action, only where it moves the conversation on.
    const action = group === "waiting" && contact.canMessage
      ? <button type="button" className="ibx-row-action" aria-label={`Reply to ${name}`} onClick={() => void openConversation(contact.id, { focus: true })}>Reply</button>
      : group === "closed"
        ? <button type="button" className="ibx-row-action" aria-label={`Reopen ${name}`} onClick={() => void patchContact(contact, { action: "set_status", status: "OPEN" })}>Reopen</button>
        : null;
    return <li key={contact.id} className={`ibx-row-item ${isSelected ? "is-selected" : ""} ${contact.unread ? "is-unread" : ""} ${action ? "has-action" : ""}`}>
      <button type="button" className={`ibx-row ${isSelected ? "is-selected" : ""} ${contact.unread ? "is-unread" : ""}`} aria-current={isSelected ? "true" : undefined} aria-label={`Open conversation with ${name}`} onClick={() => void openConversation(contact.id)}>
        <span className="ibx-avatar"><SocialAvatar channel="instagram" name={name} src={contact.avatarUrl} />{contact.unread && <span className="ibx-unread-dot" aria-label="Unread" />}</span>
        <span className="ibx-row-copy">
          <span className="ibx-row-top">
            <strong>{name}</strong>
            {contact.favorite && <Star className="ibx-row-star" size={12} fill="currentColor" aria-label="Favourite" />}
            <time dateTime={contact.lastMessageAt} title={formatDateTime(contact.lastMessageAt)}>{formatListTime(contact.lastMessageAt)}</time>
          </span>
          <span className="ibx-row-preview">{contact.preview}</span>
          <span className="ibx-row-tags">
            <UnfinishedTags contactId={contact.id} open={isSelected} />
            {contact.reminderAt && <span className={`ibx-tag ${reminderDue ? "is-due" : ""}`}><BellRing size={12} aria-hidden="true" /><ReminderLabel value={contact.reminderAt} /></span>}
            {assignee && <span className="ibx-tag" title={`Owner: ${assignee}`}><UserRound size={12} aria-hidden="true" /><span className="ibx-tag-text">{assignee}</span></span>}
            {account && <span className="ibx-tag" title="The Instagram account they wrote to"><span className="ibx-tag-text">{account}</span></span>}
            {contact.optedOut ? <span className="ibx-tag is-muted">Opted out</span>
              : !contact.canMessage && contact.inboxStatus !== "CLOSED" && <span className="ibx-tag is-muted">Window closed</span>}
            {!contact.optedOut && pauseOf(contact) && <span className="ibx-tag"><PauseCircle size={12} aria-hidden="true" />Automations paused</span>}
          </span>
        </span>
      </button>
      {action}
    </li>;
  }

  /** The part of the desk that belongs to one person. Everything in it comes from the one `open` object. */
  function renderThread(open: Thread) {
    const contact = open.contact;
    const name = contact ? displayName(contact) : "Instagram contact";
    const pause = contact && !contact.optedOut ? pauseOf(contact) : undefined;
    const account = contact && accountLabel(contact);
    const own = new Map(replies.map((reply) => [reply.clientKey, reply]));
    const stored = new Set(open.messages.map((message) => message.clientKey));
    const change = (update: Partial<Thread>) => changeThread(open.opening, (current) => ({ ...current, ...update }));
    const patch = (operation: InboxOperation) => {
      if (!contact) return;
      change({ error: "" });
      void patchContact(contact, operation);
    };

    function renderMessage(message: InboxMessage, isLast: boolean) {
      const reply = message.clientKey ? own.get(message.clientKey) : undefined;
      // Asking again what became of a reply is always possible; sending one again only while they can be messaged.
      const canRetry = message.clientKey !== undefined
        && (message.status === "failed" ? Boolean(contact?.canMessage) : message.status === "unknown" && reply?.retry === true);
      return <article className={`ibx-bubble is-${message.direction} ${message.status === "failed" ? "is-failed" : ""} ${message.status === "sending" ? "is-sending" : ""}`} key={message.clientKey ?? message.id}>
        <MessageBody message={message} />
        {(isLast || isUnsent(message)) && <footer>
          <time dateTime={message.at}>{formatBubbleTime(message.at)}</time>
          <DeliveryState
            message={message}
            onRetry={canRetry ? () => { atEndRef.current = true; retryReply(open.contactId, message, name); } : undefined}
            onDiscard={reply && isUnsent(message) && !stored.has(reply.clientKey) ? () => discardReply(open.contactId, reply.clientKey) : undefined}
          />
        </footer>}
        {message.error && <small role={reply ? "alert" : undefined}>{message.error}</small>}
      </article>;
    }

    return <Fragment key={open.opening}>
      <header className={`ibx-thread-head ${open.optionsOpen ? "is-options-open" : ""}`}>
        <button className="ibx-back" type="button" aria-label="Back to contacts" onClick={closeConversation}><ArrowLeft size={19} /></button>
        {contact ? <button className="ibx-who" type="button" aria-label={`View details for ${name}`} onClick={() => change({ detailsOpen: true })}>
          <SocialAvatar channel="instagram" name={name} src={contact.avatarUrl} />
          <span className="ibx-who-copy">
            <strong className="ibx-who-name">{name}</strong>
            <span className={`ibx-window ${contact.canMessage ? "is-open" : ""}`}>{contact.canMessage ? "Can reply now" : contact.optedOut ? "Opted out" : "Reply window closed"}{account && ` · ${account}`}</span>
          </span>
          <Info className="ibx-who-info" size={16} aria-hidden="true" />
        </button> : <span className="ibx-who">{open.state === "loading" ? <span className="skeleton-block skeleton-word" /> : <strong className="ibx-who-name">{name}</strong>}</span>}
        {contact && open.state !== "gone" && <>
          <button className="ibx-options-toggle" type="button" aria-expanded={open.optionsOpen} aria-controls="ibx-conversation-actions" aria-label={open.optionsOpen ? "Hide conversation options" : "Conversation options"} onClick={() => change({ optionsOpen: !open.optionsOpen })}><MoreHorizontal size={20} aria-hidden="true" /></button>
          <ConversationHeaderActions contact={contact} members={members} onOperation={patch} />
        </>}
      </header>

      <div className="ibx-messages" ref={messagesRef} aria-label={`Conversation with ${name}`} onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        atEndRef.current = scrollHeight - scrollTop - clientHeight < 120;
      }}>
        {open.cursor && <button className="ibx-load-earlier" type="button" aria-label="Load earlier messages" disabled={open.olderLoading} onClick={() => void loadEarlier()}>{open.olderLoading ? "Loading…" : "Load earlier messages"}</button>}
        {open.state === "loading" ? <div className="ibx-thread-loading" aria-label="Loading conversation" aria-busy="true">
          <span className="skeleton-block ibx-bubble-skeleton" /><span className="skeleton-block ibx-bubble-skeleton is-out" /><span className="skeleton-block ibx-bubble-skeleton is-short" />
        </div> : <>
          {open.state === "failed" && <div className="ibx-list-empty is-error" role="alert">
            <AlertCircle size={22} aria-hidden="true" />
            <p><strong>This conversation didn’t load.</strong> {open.error}</p>
            <button type="button" className="button button-secondary button-small" onClick={() => void openConversation(open.contactId, { again: true })}>Try again</button>
          </div>}
          {open.state === "ready" && messages.length === 0 && <div className="ibx-thread-empty"><p>No messages with this contact yet.</p></div>}
          {groups.map((group) => <Fragment key={group.key}>
            {group.day && <div className="ibx-day" role="separator"><span>{formatDayLabel(group.day)}</span></div>}
            <div className={`ibx-group is-${group.direction}`}>
              {group.messages.map((message, index) => renderMessage(message, index === group.messages.length - 1))}
            </div>
          </Fragment>)}
        </>}
        <div ref={messageEndRef} />
      </div>

      {pause && <p className="ibx-banner is-paused" role="status">
        <PauseCircle size={15} aria-hidden="true" />
        <PauseNote pause={pause} name={name} members={members} membersLoaded={members.length > 0} />
        <button type="button" disabled={open.resuming} onClick={() => void resumeAutomations(open, contact!)}>{open.resuming ? "Resuming…" : "Resume automations"}</button>
      </p>}
      {contact?.optedOut && contact.canMessage && <p className="ibx-banner is-paused" role="status">
        <BellOff size={15} aria-hidden="true" />
        <span>{name} opted out, so automations stay off. They have written again since, so you can reply by hand.</span>
      </p>}

      {open.error && open.state !== "failed" && <p className="ibx-banner is-error ibx-thread-error" role="alert"><AlertCircle size={15} aria-hidden="true" /><span>{open.error}</span></p>}

      {!contact || open.state === "gone" ? null : contact.canMessage ? <Composer contactId={open.contactId} name={name} focus={open.focus} onSend={(text) => {
        atEndRef.current = true;
        change({ error: "" });
        sendReply(open.contactId, text, name);
      }} /> : <div className="ibx-window-note" role="note">
        {contact.optedOut ? <BellOff size={16} aria-hidden="true" /> : <Clock3 size={16} aria-hidden="true" />}
        {contact.optedOut
          ? <p><strong>{name} opted out of messages.</strong> You can reply here once they write to you again. If they send START, automations can answer them too.</p>
          : <p><strong>The 24-hour Instagram reply window has closed.</strong> You can reply again as soon as {name} sends you a new message.</p>}
      </div>}
    </Fragment>;
  }

  return <>{toolbar}
    <UnsentNotice except={selectedId} onOpen={(contactId) => void openConversation(contactId)} />
    {notice && <p className="ibx-banner ibx-notice is-error" role="alert"><AlertCircle size={16} aria-hidden="true" /><span>{notice}</span><button type="button" onClick={() => setNotice("")}>Dismiss</button></p>}
    <section className={`ibx-desk ${thread ? "has-thread" : ""}`} aria-label="Instagram inbox conversations">
    <aside className="ibx-list" aria-label="Contacts">
      <div className="ibx-list-body">
        <AssignedNotice chats={assignedChats} onOpen={(contactId) => void openConversation(contactId)} />
        {roster.error && contacts.length > 0 && <p className="ibx-banner is-error" role="alert"><AlertCircle size={16} aria-hidden="true" /><span>{roster.error}</span><button type="button" onClick={() => void loadFirstPage()}>Try again</button></p>}
        {roster.error && contacts.length === 0 && !roster.loading ? <div className="ibx-list-empty is-error" role="alert">
          <AlertCircle size={22} aria-hidden="true" />
          <p><strong>Your conversations didn’t load.</strong> {roster.error}</p>
          <button type="button" className="button button-secondary button-small" onClick={() => void loadFirstPage()}>Try again</button>
        </div> : roster.loading ? <div className="ibx-list-loading" aria-label="Loading conversations" aria-busy="true">
          {[0, 1, 2, 3, 4].map((index) => <div className="ibx-row-skeleton" key={index}><span className="skeleton-block skeleton-avatar" /><span className="skeleton-stack skeleton-row-copy"><span className="skeleton-block skeleton-word skeleton-row-title" /><span className="skeleton-block skeleton-word skeleton-row-meta" /></span></div>)}
        </div> : contacts.length === 0 ? <div className={`ibx-list-empty ${inboxEmpty ? "is-account-empty" : ""}`}>
          <Inbox size={22} aria-hidden="true" />
          {filtersActive ? <>
            <p>No conversations match these filters.</p>
            <button type="button" className="button button-secondary button-small" onClick={() => changeFilters(DEFAULT_FILTERS)}>Clear filters</button>
          </> : <>
            <p>No messages yet. When someone DMs your Instagram account, they show up here.</p>
            <Link className="button button-secondary button-small" href="/automations">Set up an automation</Link>
          </>}
        </div> : <>
          {conversationGroups.map((group) => {
            const open = !collapsedGroups.has(group.key);
            const listId = `ibx-group-${group.key}`;
            return <div key={group.key} className={`ibx-group-block is-${group.key}`}>
              <h2 className="ibx-group-head">
                <button type="button" aria-expanded={open} aria-controls={listId} onClick={() => toggleGroup(group.key)}>
                  <span>{group.label}</span>{" "}
                  <span className="ibx-group-count">{group.contacts.length}<span className="sr-only"> {group.contacts.length === 1 ? "conversation" : "conversations"}</span></span>
                  <ChevronDown className="ibx-group-chevron" size={16} aria-hidden="true" />
                </button>
              </h2>
              <Collapse open={open} id={listId}>{open && <ul className="ibx-rows" aria-label={group.label}>{group.contacts.map((contact) => renderRow(contact, group.key))}</ul>}</Collapse>
            </div>;
          })}
          {roster.moreError && <p className="ibx-banner is-error" role="alert"><AlertCircle size={16} aria-hidden="true" /><span>{roster.moreError}</span></p>}
          {nextCursor && <button className="ibx-load-more" type="button" aria-label="Load more conversations" disabled={roster.loadingMore} onClick={() => void loadMore()}>{roster.loadingMore ? "Loading…" : "Load more"}</button>}
        </>}
      </div>
    </aside>

    <div className="ibx-thread">
      {!thread ? <div className="ibx-thread-blank">
        <span className="ibx-blank-mark"><Inbox size={22} aria-hidden="true" /></span>
        {inboxEmpty ? <>
          <h2>No conversations yet</h2>
          <p>Replies your automations send, and every DM people send you, will appear here.</p>
          <Link className="button button-secondary button-small" href="/automations">Set up an automation</Link>
        </> : <>
          <h2>Pick a conversation</h2>
          <p>Choose someone from the list to read the thread and reply.</p>
        </>}
      </div> : renderThread(thread)}
    </div>
    <p className="sr-only ibx-live-announcement" role="status" aria-atomic="true">{thread?.announcement}</p>
    <Presence>{thread?.detailsOpen && <ContactDetailModal contactId={thread.contactId} onClose={() => changeThread(thread.opening, (current) => ({ ...current, detailsOpen: false }))} onUpdated={(update) => applyContactUpdate(thread.contactId, update)} />}</Presence>
  </section>{linked}</>;
}
