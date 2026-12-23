"use client";

import { useEffect, useSyncExternalStore } from "react";
import { onForget } from "./private-memory";

/** A chat a teammate gave to the signed-in person, until they open it. */
export type AssignedChat = { contactId: string; username?: string; by?: string; reason?: string; createdAt: string };

/** At most one question a minute, however many screens want to know. */
const ASK_EVERY_MS = 60_000;
/** The page somebody opens loads first. */
const AFTER_PAGE_MS = 3_000;

const NONE: AssignedChat[] = [];
let chats = NONE;
let askedAt = 0;
/** Opened on this tab; an answer that was read before the server knew must not bring them back. */
const opened = new Set<string>();
const listeners = new Set<() => void>();

function show(next: AssignedChat[]): void {
  chats = next.length ? next : NONE;
  for (const listener of listeners) listener();
}

onForget(() => {
  askedAt = 0;
  opened.clear();
  show(NONE);
});

/** Asks the server again unless that happened less than a minute ago. A failed answer changes nothing. */
export async function refreshAssignedChats(): Promise<void> {
  if (Date.now() - askedAt < ASK_EVERY_MS) return;
  const asked = askedAt = Date.now();
  const payload = await fetch("/api/inbox/assigned")
    .then(async (response) => response.ok ? await response.json() as { data?: AssignedChat[] } : {})
    .catch(() => ({ data: undefined }));
  if (askedAt === asked && Array.isArray(payload.data)) show(payload.data.filter((chat) => !opened.has(chat.contactId)));
}

/** They opened the chat: it is no news any more, here and on their other devices. */
export function markAssignedChatSeen(contactId: string): void {
  if (!chats.some((chat) => chat.contactId === contactId)) return;
  opened.add(contactId);
  show(chats.filter((chat) => chat.contactId !== contactId));
  void fetch(`/api/inbox/${contactId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "assignment_seen" }),
  }).then((response) => { if (response.ok) opened.delete(contactId); }, () => undefined);
}

export function useAssignedChats(): AssignedChat[] {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, () => chats, () => NONE);
}

/** Keeps the list up to date while the app is in use: after every page they open, and when the tab comes back. */
export function useAssignedChatsRefresh(pathname: string): void {
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === "visible") void refreshAssignedChats(); };
    const timer = window.setTimeout(refresh, AFTER_PAGE_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [pathname]);
}
