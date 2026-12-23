import { evaluateTrigger, type TriggerEvaluationContext } from "./match";
import type { EvaluationResult, ExecutionAction, FlowDefinitionV1, NormalizedEvent } from "./types";
import { withinSchedule } from "./types";

/**
 * Skip reason for a regex automation saved before the matcher's rules whose
 * keywords include a pattern that cannot compile: it keeps running but never
 * matches until the pattern is fixed, which reads differently in the activity
 * log from an ordinary comment that did not match.
 */
export const UNSUPPORTED_REGEX_REASON = "regex pattern not supported";
/** The event is simply not for this automation. Never written to the run history: it is true of nearly every event. */
export const NO_MATCH_REASON = "trigger did not match";
/** The event is for this automation, but it had ended or not started yet. */
export const OUTSIDE_SCHEDULE_REASON = "outside scheduled window";

export function evaluateFlow(
  flow: FlowDefinitionV1,
  event: NormalizedEvent,
  context: TriggerEvaluationContext = {},
): EvaluationResult {
  if (!withinSchedule(flow.schedule, new Date(event.timestamp))) {
    // Checked only to tell the owner "this would have replied". It has its own
    // keyword budget, so an ended automation never uses up the running ones'.
    const wouldMatch = evaluateTrigger(flow, { ...event, id: `${event.id}:outside-schedule` }, context).matched;
    return { status: "skipped", reason: wouldMatch ? OUTSIDE_SCHEDULE_REASON : NO_MATCH_REASON, actions: [] };
  }

  const triggerMatch = evaluateTrigger(flow, event, context);
  if (!triggerMatch.matched) {
    const reason = triggerMatch.unsupportedPattern ? UNSUPPORTED_REGEX_REASON : NO_MATCH_REASON;
    return { status: "skipped", reason, actions: [] };
  }

  if (flow.trigger.type === "comment" && flow.actions.some((action) => action.type !== "private_reply")) {
    return { status: "skipped", reason: "comment triggers support only a private reply", actions: [] };
  }

  // Set only for keyword triggers: the keyword the trigger check already found.
  const matchedKeyword = triggerMatch.keyword;

  const actions: ExecutionAction[] = [];
  let privateReplyAdded = false;

  for (const action of flow.actions) {
    if (action.type === "private_reply") {
      if (!event.commentId) {
        return { status: "skipped", reason: "private reply action requires a comment ID", actions: [] };
      }
      if (!privateReplyAdded) {
        const variants = [action.text, ...(action.textVariants ?? [])]
          .filter((text) => text.trim().length > 0);
        const chosen = variants.length > 0
          ? variants[Math.floor(Math.random() * variants.length)]
          : action.text;
        actions.push({ type: "private_reply", commentId: event.commentId, text: chosen });
        privateReplyAdded = true;
      }
      continue;
    }

    if (!event.recipientId) {
      return { status: "skipped", reason: "message action requires a recipient ID", actions: [] };
    }

    if (action.type === "send_text") {
      actions.push({ type: "send_text", recipientId: event.recipientId, text: action.text });
    } else if (action.type === "send_link") {
      actions.push({ type: "send_link", recipientId: event.recipientId, text: action.text, url: action.url });
    } else if (action.type === "send_image") {
      // Meta's image attachment carries no caption field, so an optional caption
      // expands into its own text message right after the image.
      actions.push({ type: "send_image", recipientId: event.recipientId, imageUrl: action.imageUrl });
      if (action.caption) {
        actions.push({ type: "send_text", recipientId: event.recipientId, text: action.caption });
      }
    } else if (action.type === "quick_replies") {
      const replies = action.replies.map((reply) => reply.trim()).filter(Boolean).slice(0, 4);
      if (replies.length > 0) {
        actions.push({ type: "quick_replies", recipientId: event.recipientId, text: action.text, replies });
      }
    } else {
      actions.push({
        type: "send_button",
        recipientId: event.recipientId,
        text: action.text,
        buttonLabel: action.buttonLabel,
        url: action.url,
      });
    }
  }

  return { status: "matched", actions, ...(matchedKeyword ? { matchedKeyword } : {}) };
}
