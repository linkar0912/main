import { Prisma } from "@prisma/client";
import type { AutomationRecord, OutboundDeliveryRecord } from "../repository";

/** Sent on a timer or to many people at once, whatever the person wrote last. */
const UNASKED_KINDS = ["BROADCAST_RECIPIENT", "SEQUENCE_STEP", "FLOW_FOLLOWUP"] as const;
/** Triggers that can be set to answer every message. */
const WORDS_TRIGGERS = ["message", "story_reply"] as const;
/** The end of a campaign message's key that answers a comment, not a tap. */
const TO_A_COMMENT = ":action:opening_reply";

/**
 * Whether a message that went out can be the answer to what the person wrote
 * in the chat. A broadcast, a sequence step, a reminder, a welcome, a default
 * reply to everybody and the answer to a comment go out whatever their words
 * were: somebody who asked a question still waits for one.
 */
export function answersTheChat(
  delivery: Pick<OutboundDeliveryRecord, "kind" | "deliveryKey">,
  automation: Pick<AutomationRecord, "definition"> | undefined,
): boolean {
  if (UNASKED_KINDS.some((kind) => kind === delivery.kind)) return false;
  if (delivery.kind === "CAMPAIGN_ACTION") return !delivery.deliveryKey.endsWith(TO_A_COMMENT);
  if (delivery.kind !== "CLASSIC_ACTION" && delivery.kind !== "EMAIL_CAPTURE") return true;
  const definition = automation?.definition;
  if (definition?.version !== 1) return true;
  const { trigger, conditions } = definition;
  if (trigger.type === "first_contact") return false;
  if (trigger.type === "comment") return delivery.kind !== "CLASSIC_ACTION";
  return !(WORDS_TRIGGERS.some((type) => type === trigger.type) && "match" in trigger && trigger.match === "any" && conditions.length === 0);
}

/** `answersTheChat` in SQL, for a row `d` of OutboundDelivery and its Automation `a`, which may be gone. */
export const ANSWERS_THE_CHAT = Prisma.sql`(CASE
  WHEN d."kind" IN (${Prisma.join([...UNASKED_KINDS])}) THEN FALSE
  WHEN d."kind" = 'CAMPAIGN_ACTION' THEN RIGHT(d."deliveryKey", ${TO_A_COMMENT.length}::int) <> ${TO_A_COMMENT}
  WHEN d."kind" NOT IN ('CLASSIC_ACTION', 'EMAIL_CAPTURE') THEN TRUE
  WHEN a."definition"->'trigger'->>'type' = 'first_contact' THEN FALSE
  WHEN a."definition"->'trigger'->>'type' = 'comment' THEN d."kind" <> 'CLASSIC_ACTION'
  WHEN a."definition"->'trigger'->>'type' IN (${Prisma.join([...WORDS_TRIGGERS])})
    AND a."definition"->'trigger'->>'match' = 'any'
    AND COALESCE(jsonb_array_length(a."definition"->'conditions'), 0) = 0 THEN FALSE
  ELSE TRUE
END)`;
