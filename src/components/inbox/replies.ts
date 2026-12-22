"use client";

import type { ContactPause } from "@/src/lib/automation/contact-pause";
import { createPrivateMemory } from "@/src/lib/client/private-memory";
import { changeRow } from "./inbox-cache";
import { ask } from "./inbox-request";
import type { InboxMessage } from "./types";

/** Meta may take its time; without an answer after this long, Retry asks what became of it. */
const REPLY_LIMIT_MS = 60_000;

/** Half-typed replies. Each stays with the conversation it was typed in. */
export const drafts = createPrivateMemory("");

/** A reply sent from this tab, until the server's own copy of it takes over. */
export type LocalReply = InboxMessage & {
  clientKey: string;
  /** Who it is for, to name them where their conversation is not open. */
  to: string;
  /** When the last answer about it came. Absent while it is being sent. */
  settledAt?: number;
  /** Whether Retry can still help. The key makes sure it is never sent twice. */
  retry?: boolean;
  /** It was on screen since it failed. */
  seen?: boolean;
};

const NO_REPLIES: readonly LocalReply[] = [];
export const localReplies = createPrivateMemory<readonly LocalReply[]>(
  NO_REPLIES,
  (replies) => replies.some((reply) => reply.status !== "sent"),
);

export function isUnsent(message: InboxMessage): boolean {
  return message.status === "failed" || message.status === "unknown";
}

function changeReplies(contactId: string, change: (replies: readonly LocalReply[]) => readonly LocalReply[]): void {
  localReplies.change(contactId, (current) => {
    const next = change(current);
    if (next.length === 0) return NO_REPLIES;
    return next.length === current.length && next.every((reply, index) => reply === current[index]) ? current : next;
  });
}

function settle(contactId: string, clientKey: string, result: Partial<LocalReply>): void {
  changeReplies(contactId, (replies) => replies.map((reply) =>
    reply.clientKey === clientKey ? { ...reply, ...result, settledAt: Date.now() } : reply));
}

/**
 * Posts one reply. This runs apart from the screen, so the reply is settled in
 * its own conversation whatever is open by then.
 */
async function deliver(contactId: string, reply: LocalReply): Promise<void> {
  const { data, status, error, outcome } = await ask<{ message: InboxMessage; pause?: ContactPause }>(`/api/inbox/${contactId}`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": reply.clientKey },
    body: JSON.stringify({ text: reply.text }),
    limitMs: REPLY_LIMIT_MS,
    fallback: "Could not send message",
  });
  if (data) {
    settle(contactId, reply.clientKey, { ...data.message, clientKey: reply.clientKey, error: undefined, retry: undefined });
    changeRow(contactId, (contact) => ({
      ...contact,
      // They may have answered it already.
      ...(Date.parse(contact.lastMessageAt) > Date.parse(data.message.at) ? {} : { preview: reply.text, lastMessageAt: data.message.at, lastMessageDirection: "outbound" }),
      inboxStatus: "OPEN",
      ...(data.pause ? { pause: data.pause } : {}),
    }));
  } else if (outcome === "unconfirmed") {
    settle(contactId, reply.clientKey, { status: "unknown", error, retry: false });
  } else if (outcome === "refused" || (outcome === undefined && status >= 400 && status < 500)) {
    settle(contactId, reply.clientKey, { status: "failed", error, retry: true });
  } else {
    // No answer, or one that does not say what happened. Asking again with
    // the same key is safe: a reply that went out is reported, not repeated.
    settle(contactId, reply.clientKey, { status: "unknown", error, retry: true });
  }
}

function newClientKey(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function post(contactId: string, clientKey: string, text: string, to: string): void {
  const reply: LocalReply = { id: `local_${clientKey}`, direction: "outbound", text, at: new Date().toISOString(), status: "sending", clientKey, to };
  changeReplies(contactId, (replies) => [...replies.filter((other) => other.clientKey !== clientKey), reply]);
  void deliver(contactId, reply);
}

export function sendReply(contactId: string, text: string, to: string): void {
  post(contactId, newClientKey(), text, to);
}

/** Tries a reply again under the key it already has. */
export function retryReply(contactId: string, message: InboxMessage, to: string): void {
  if (!message.clientKey) return;
  if (localReplies.get(contactId).some((reply) => reply.clientKey === message.clientKey && reply.status === "sending")) return;
  post(contactId, message.clientKey, message.text, to);
}

export function discardReply(contactId: string, clientKey: string): void {
  changeReplies(contactId, (replies) => replies.filter((reply) => reply.clientKey !== clientKey));
}

/** Their conversation is open, so a reply that did not go out needs no notice elsewhere. */
export function markRepliesSeen(contactId: string): void {
  changeReplies(contactId, (replies) => replies.map((reply) => isUnsent(reply) && !reply.seen ? { ...reply, seen: true } : reply));
}

/**
 * Lets go of replies the server knows at least as well. `page` is the newest
 * part of the conversation, asked for at `askedAt`; `opened` says it is the
 * first one since the conversation was opened.
 */
export function yieldToServer(contactId: string, page: InboxMessage[], askedAt: number, opened: boolean): void {
  const stored = new Map(page.map((message) => [message.clientKey, message]));
  changeReplies(contactId, (replies) => replies.filter((reply) => {
    // Still being sent, or the page was read before the answer came.
    if (reply.settledAt === undefined || reply.settledAt >= askedAt) return true;
    const copy = stored.get(reply.clientKey);
    if (!copy) return reply.status !== "sent";
    // Both say "not sent". The reason here may be newer (a retry that was
    // turned away), so it stays for as long as the conversation is open.
    return copy.status === "failed" && reply.status === "failed" && !opened;
  }));
}

/** A conversation as shown: what the server has, with this tab's own copy where that is newer. */
export function withLocalReplies(messages: InboxMessage[], replies: readonly LocalReply[]): InboxMessage[] {
  if (replies.length === 0) return messages;
  const own = new Set(replies.map((reply) => reply.clientKey));
  const settled = [
    ...messages.filter((message) => !message.clientKey || !own.has(message.clientKey)),
    ...replies.filter((reply) => reply.status !== "sending"),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return [...settled, ...replies.filter((reply) => reply.status === "sending")];
}
