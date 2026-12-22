"use client";

import { useAssignedChats, useAssignedChatsRefresh } from "@/src/lib/client/assigned-chats";
import { isUnsent, localReplies } from "./replies";

/** Beside "Inbox" in the sidebar: chats a teammate gave you, and replies of yours that did not go out. */
export function InboxBadge({ pathname }: { pathname: string }) {
  useAssignedChatsRefresh(pathname);
  const assigned = useAssignedChats().length;
  const unsent = [...localReplies.useAll().values()].filter((replies) => replies.some((reply) => isUnsent(reply) && !reply.seen)).length;
  const count = assigned + unsent;
  if (count === 0) return null;
  return <span className="sidebar-count">
    <span className="sr-only">, </span>{count}<span className="sr-only"> {count === 1 ? "chat needs" : "chats need"} you</span>
  </span>;
}
