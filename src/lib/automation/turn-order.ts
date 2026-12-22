import type { AutomationRecord } from "../repository";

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

/**
 * The order in which automations get their turn at a comment or message. The
 * list comes in by priority, then name; with the same priority a campaign
 * goes before an ordinary automation, as campaigns always ran first. A "reply
 * to any message" automation answers only what nobody else did, so it comes
 * last whatever its number.
 */
export function inTurnOrder(automations: AutomationRecord[]): AutomationRecord[] {
  return [...automations].sort((a, b) =>
    Number(isDefaultReplyFlow(a)) - Number(isDefaultReplyFlow(b))
    || b.priority - a.priority
    || b.definition.version - a.definition.version);
}
