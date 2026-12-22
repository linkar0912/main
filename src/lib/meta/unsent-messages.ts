import type { AutomationRepository, UnsentMessage } from "../repository";

const UNSENT_TEXT = "Message deleted";

/** What a conversation keeps of a message that was taken back. */
export function unsentPayload(message: UnsentMessage) {
  return message.byAccount
    ? { type: "text", text: UNSENT_TEXT, unsent: true }
    : { accountId: message.accountId, recipientId: message.personId, text: UNSENT_TEXT, unsent: true, timestamp: message.timestamp };
}

/**
 * Someone unsent a message, so its text goes: from the conversation, and from
 * the queue. The conversation comes first when a worker still has the message;
 * the error then has this run again.
 */
export async function forgetUnsentMessage(
  message: UnsentMessage,
  repository: AutomationRepository,
  removeQueued: (message: UnsentMessage) => Promise<void>,
): Promise<void> {
  const stillQueued = await removeQueued(message).then(() => null, (error: unknown) => error);
  await repository.forgetMessage(message);
  if (stillQueued) throw stillQueued;
}
