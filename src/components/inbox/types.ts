import type { ContactPause } from "@/src/lib/automation/contact-pause";

export type InboxContact = {
  id: string;
  username?: string;
  avatarUrl: string;
  preview: string;
  lastMessageAt: string;
  canMessage: boolean;
  unread: boolean;
  /** Who spoke last, from the server; absent when no history is left to tell. A message that answers nothing does not count. */
  lastMessageDirection?: "inbound" | "outbound";
  leadStatus: "NEW" | "ENGAGED" | "QUALIFIED" | "CUSTOMER";
  tags: string[];
  inboxStatus: "OPEN" | "CLOSED";
  favorite: boolean;
  reminderAt?: string;
  assigneeUserId?: string;
  /** Which of the workspace's Instagram accounts they write to. */
  accountId?: string;
  /** They asked not to get automated messages. */
  optedOut?: boolean;
  /** Automations are silent for this person: until when, who did it and why. */
  pause?: ContactPause;
};
export type InboxMessage = {
  id: string;
  direction: "inbound" | "outbound";
  text: string;
  at: string;
  status: "received" | "sending" | "sent" | "failed" | "unknown";
  error?: string;
  /** Photo, reel, voice note... the contact sent. `url` is Meta's CDN link and can expire. */
  attachment?: { type: string; label: string; url?: string };
  /** The key of a reply typed in the inbox: its bubble and the stored message are one, and Retry uses it again. */
  clientKey?: string;
  /** Sent by Linkar, not by a teammate. */
  automatic?: true;
};
export type InboxMember = { userId: string; email: string; role: string };
export type InboxAccount = { id: string; username?: string };
export type InboxFiltersValue = {
  query: string;
  status: "all" | "open" | "closed";
  unread: boolean;
  assignment: "all" | "mine" | "unassigned";
  favorite: boolean;
  label: string;
  reminder: "all" | "due" | "scheduled";
  /** One connected Instagram account; "" for all of them. */
  account: string;
  sort: "newest" | "oldest" | "unread";
};
