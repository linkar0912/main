import type { InboxContact, InboxMessage } from "./types";

export type ConversationGroupKey = "waiting" | "open" | "closed";
export type ConversationGroup = { key: ConversationGroupKey; label: string; contacts: InboxContact[] };

const GROUPS: { key: ConversationGroupKey; label: string }[] = [
  { key: "waiting", label: "Waiting on you" },
  { key: "open", label: "Open" },
  { key: "closed", label: "Closed" },
];

/**
 * Who spoke last in a thread, ignoring sends that failed (a reply that never
 * left still leaves the person waiting). Undefined for an empty thread, and
 * after an automatic message: only the server can tell whether that one
 * answered them (answersTheChat).
 */
export function lastSpeaker(messages: InboxMessage[]): InboxMessage["direction"] | undefined {
  const last = messages.findLast((message) => message.status !== "failed");
  return last?.automatic ? undefined : last?.direction;
}

/**
 * Closed conversations are closed. An open one is waiting on you when the
 * person spoke last. "Spoke last" is the open thread's own messages when given
 * (`speaker`, fresher than the list), otherwise the list API's
 * `lastMessageDirection`, which the server keeps for every message in and
 * every answer out, by hand or by an automation. A default reply, a welcome, a
 * broadcast or a sequence is no answer. Unread is a mark of its own: it only
 * decides where no history is left to tell who spoke last.
 */
export function conversationGroupOf(contact: InboxContact, speaker?: InboxMessage["direction"]): ConversationGroupKey {
  if (contact.inboxStatus === "CLOSED") return "closed";
  const last = speaker ?? contact.lastMessageDirection;
  return (last ? last === "inbound" : contact.unread) ? "waiting" : "open";
}

/** Splits the roster into Waiting on you · Open · Closed, keeping list order, dropping empty groups. */
export function groupConversations(
  contacts: InboxContact[],
  speakerOf: (contactId: string) => InboxMessage["direction"] | undefined = () => undefined,
): ConversationGroup[] {
  const buckets = new Map<ConversationGroupKey, InboxContact[]>(GROUPS.map((group) => [group.key, []]));
  for (const contact of contacts) buckets.get(conversationGroupOf(contact, speakerOf(contact.id)))!.push(contact);
  return GROUPS.flatMap((group) => {
    const members = buckets.get(group.key)!;
    return members.length ? [{ ...group, contacts: members }] : [];
  });
}
