/** Ledger keys of what a lead form sends. No imports: both stores read them. */
export type LeadChannel = "email" | "webhook";

export function leadDeliveryKey(contactId: string, automationId: string, channel: LeadChannel, stage: string): string {
  return `lead:${contactId}:automation:${automationId}:${channel}:${stage}`;
}

/** Every key under which one automation may have passed one person on as a lead. */
export function leadFormKeys(automationId: string, contactId: string, igScopedUserId: string): string[] {
  // An address that came along with the keyword used to be filed under the sender instead of the contact.
  return [contactId, `${automationId}:${igScopedUserId}`].flatMap((id) => [
    leadDeliveryKey(id, automationId, "email", "captured"),
    leadDeliveryKey(id, automationId, "webhook", "captured"),
  ]);
}

/** How the ledger keys of a form's last message to a person end. */
export const LEAD_FORM_CLOSINGS = [":confirmation", ":exit"];
