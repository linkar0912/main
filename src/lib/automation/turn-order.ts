import type { AutomationRecord } from "../repository";
import type { NormalizedEvent } from "./types";

/** A DM flow with no keyword: the account's default reply / fallback. */
export function isDefaultReplyFlow(automation: AutomationRecord): boolean {
  const definition = automation.definition;
  return definition.version === 1
    && definition.trigger.type === "message"
    && definition.trigger.match === "any"
    && definition.conditions.length === 0;
}

/** Greets a person's first ever message; it welcomes the person, it does not answer the message. */
export function isWelcomeFlow(automation: AutomationRecord): boolean {
  return automation.definition.version === 1 && automation.definition.trigger.type === "first_contact";
}

const FIRST_CONTACT = "first-contact:";

/**
 * What a reply is filed under: the message it answers. A welcome is filed under
 * the person, who gets it once: of two first messages that arrive in the wrong
 * order, each looks like the first.
 */
export function replyId(automation: AutomationRecord, event: NormalizedEvent, contactId: string | undefined): string {
  return isWelcomeFlow(automation) ? `${FIRST_CONTACT}${contactId ?? event.recipientId}` : event.id;
}

/** The same, read back from an execution's key; null when it stands for something other than a reply. */
export function replyIdOf(execution: { automationId: string; externalEventId: string; dedupeKey: string }): string | null {
  const id = execution.dedupeKey.slice(execution.automationId.length + 1);
  return id === execution.externalEventId || id.startsWith(FIRST_CONTACT) ? id : null;
}

/**
 * How much an ordinary automation answers: 0 waits for certain words, 1 takes
 * everything of its kind, 2 greets whoever comes from an ad, whatever they say.
 */
function breadth({ definition }: AutomationRecord): 0 | 1 | 2 {
  if (definition.version !== 1) return 0;
  const { trigger } = definition;
  if (trigger.type === "referral") return 2;
  return "match" in trigger && trigger.match === "any" && definition.conditions.length === 0 ? 1 : 0;
}

/**
 * The order in which automations get their turn at a comment or message. The
 * list comes in by priority, then name. With the same priority a campaign goes
 * before an ordinary automation, as campaigns always ran first, and the one
 * that was asked for by its words before one that answers everything. A "reply
 * to any message" automation answers only what nobody else did, so it comes
 * last whatever its number.
 */
export function inTurnOrder(automations: AutomationRecord[]): AutomationRecord[] {
  return [...automations].sort((a, b) =>
    Number(isDefaultReplyFlow(a)) - Number(isDefaultReplyFlow(b))
    || b.priority - a.priority
    || b.definition.version - a.definition.version
    || breadth(a) - breadth(b));
}
