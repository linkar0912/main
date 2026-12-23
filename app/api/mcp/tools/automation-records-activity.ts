import { z } from "zod";

import * as retryRoute from "@/app/api/automations/[id]/activity/retry/route";
import * as activityRoute from "@/app/api/automations/[id]/activity/route";
import type { FacebookPageActivitySummary } from "@/app/api/automations/[id]/activity/route";
import * as automationRoute from "@/app/api/automations/[id]/route";
import * as deliveriesRoute from "@/app/api/automations/deliveries/route";
import * as automationsRoute from "@/app/api/automations/route";
import * as suggestRoute from "@/app/api/automations/suggest-keywords/route";
import * as exportRoute from "@/app/api/insights/export/route";
import type { ParticipantActivitySummary, ParticipantFunnelSummary } from "@/src/lib/automation/activity-summary";
import type { RetryResult } from "@/src/lib/automation/campaign-retry";
import { humanizeProviderError } from "@/src/lib/format/provider-error";
import { MAX_RESULT_CHARACTERS } from "@/src/lib/mcp/tool-result";
import type { AutomationRecord, ParticipantState } from "@/src/lib/repository";

import { answer, defineTool, fromRoute, isRecord, refuse, type Fields, type WorkspaceToolSpec } from "../tool";
import { AUTOMATION_ID, few, listFrom, NO_SUCH_AUTOMATION, post, recordFrom, refused } from "./automation-records-view";

/** What went wrong, in the app's words; without the number Meta puts in front. */
function inWords(raw: string): string {
  return humanizeProviderError(raw).text.replace(/^\(#\d+\)\s*/, "");
}

/** How far a person got, in the words of the automation's own page. */
const PERSON_STATES: Record<ParticipantState, string> = {
  COMMENT_MATCHED: "commented",
  OPENING_SENT: "got_first_message",
  OPTED_IN: "tapped_button",
  FOLLOW_REQUIRED: "needs_to_follow",
  FOLLOW_VERIFIED: "follows",
  LINK_SENT: "got_link",
  EXPIRED: "expired",
  FAILED: "failed",
};

function whyStopped(person: ParticipantActivitySummary): string | undefined {
  const raw = person.openingStatus === "SENT" ? person.finalDeliveryError : person.openingError ?? person.finalDeliveryError;
  if (raw) return inWords(raw);
  return person.followCheckFailed ? "Instagram did not say whether they follow this account." : undefined;
}

function personRow(person: ParticipantActivitySummary): Fields {
  return {
    participantId: person.id,
    username: person.instagramUsername,
    state: PERSON_STATES[person.state],
    why: whyStopped(person),
    publicReplyProblem: person.publicReplyError ? inWords(person.publicReplyError) : undefined,
    keyword: person.matchedKeyword,
    postId: person.sourceMediaSnapshot?.id,
    commentedAt: person.createdAt,
    gotLinkAt: person.finalDeliveredAt,
    openedLinkAt: person.deliveryClickedAt,
  };
}

/** The posts these people commented on, each one once. */
function postsOf(people: ParticipantActivitySummary[]): Fields[] {
  const posts = new Map(people.flatMap(({ sourceMediaSnapshot: snapshot }) => (snapshot?.id ? [[snapshot.id, snapshot] as const] : [])));
  return [...posts].map(([postId, snapshot]) => post(postId, snapshot));
}

function pageRow(comment: FacebookPageActivitySummary): Fields {
  return {
    outcome: comment.result.toLowerCase(),
    why: comment.safeErrorCode,
    name: comment.authorName,
    text: comment.commentPreview,
    reply: comment.replyPreview,
    commentedAt: comment.createdAt,
  };
}

const listActivity = defineTool({
  name: "list_automation_activity",
  title: "What an automation did",
  description: [
    "Who an automation answered, newest first, and how far each person got: commented, got_first_message, tapped_button, needs_to_follow, follows, got_link, expired (nothing from them for 24 hours; a later tap on the button still brings the link while the automation is on) or failed, with why.",
    "It looks at the latest 100. numbers counts everybody of the last 90 days, each person once.",
    "For somebody who failed, retry_failed_delivery sends the message again: it needs their participantId.",
    "For a Facebook Page these are the latest comments and what became of each.",
  ].join(" "),
  access: "read",
  openWorld: true,
  input: {
    automationId: AUTOMATION_ID,
    onlyFailed: z.boolean().optional().describe("true shows only the ones that failed, out of the latest 100."),
    limit: z.number().int().min(1).max(100).optional().describe("How many to return, 1 to 100. Without it 25."),
  },
  async run({ automationId, onlyFailed = false, limit = 25 }, { call }) {
    const params = { id: automationId };
    const [found, result] = await Promise.all([
      call(automationRoute.GET, { method: "GET", route: "/api/automations/[id]", params }),
      // `enrich` asks Instagram for names Linkar does not have yet, as the automation's own page does.
      call(activityRoute.GET, { method: "GET", route: "/api/automations/[id]/activity", params, query: { enrich: 1 } }),
    ]);
    const automation = recordFrom<AutomationRecord>(found);
    if (!automation) return refused(found, NO_SUCH_AUTOMATION);
    const listed = listFrom<unknown>(result);
    if (!listed || !isRecord(result.body)) return refused(result, NO_SUCH_AUTOMATION);
    const about = { automationId, name: automation.name };

    if (isRecord(result.body.channel)) {
      const comments = (listed as FacebookPageActivitySummary[]).filter((one) => !onlyFailed || one.result === "FAILED");
      return answer({ ...about, numbersOfTheLatest100: result.body.summary, comments: comments.slice(0, limit).map(pageRow) });
    }
    if (automation.definition.version === 1) {
      return answer({ ...about, message: "Linkar keeps a list of people only for comment automations with a button and a link. For this kind there are numbers in get_insights, and list_failed_messages shows what could not be sent." });
    }
    const everybody = listed as ParticipantActivitySummary[];
    const people = everybody.filter(({ state }) => !onlyFailed || state === "FAILED");
    const shown = people.slice(0, limit);
    const reached = result.body.summary as ParticipantFunnelSummary;
    return answer({
      ...about,
      numbers: {
        comments: reached.comments,
        people: reached.commented,
        gotFirstMessage: reached.openingSent,
        tappedButton: reached.optedIn,
        ...(automation.definition.followGate.required ? { follow: reached.followed } : {}),
        gotLink: reached.linkSent,
        openedLink: reached.clicked,
      },
      message: shown.length < people.length ? `The newest ${shown.length} of ${people.length}. A higher limit shows more.`
        : onlyFailed && people.length === 0 ? `Nobody failed among the latest ${everybody.length}.` : undefined,
      people: shown.map(personRow),
      posts: postsOf(shown),
    });
  },
});

type Problem = {
  kind: string;
  state: "FAILED" | "UNKNOWN";
  retrying?: boolean;
  attemptCount: number;
  automationId?: string;
  broadcastId?: string;
  lastError?: string;
  updatedAt: string;
};

/** What kind of message, as the app calls them (src/components/delivery-issue-row.tsx). */
const KINDS: Record<string, string> = {
  CLASSIC_ACTION: "reply",
  EMAIL_CAPTURE: "email_capture",
  CAMPAIGN_ACTION: "campaign",
  SEQUENCE_STEP: "sequence",
  BROADCAST_RECIPIENT: "broadcast",
  LEAD_EMAIL: "lead_email",
  LEAD_WEBHOOK: "lead_forwarding",
  FLOW_FOLLOWUP: "follow_up",
  MANUAL_INBOX: "written_by_the_team",
};

function whatNow({ state, retrying }: Problem): string {
  if (state === "UNKNOWN") return "may_have_arrived";
  return retrying ? "will_be_tried_again" : "not_sent";
}

const SHOWN_COUNTS = 25;

const listFailedMessages = defineTool({
  name: "list_failed_messages",
  title: "Messages that could not be sent",
  description: [
    "The newest messages that did not go out, of the whole workspace or of one automation, with the reason. state is not_sent, will_be_tried_again (Linkar tries it again by itself) or may_have_arrived (Instagram gave no answer, so Linkar does not send it a second time).",
    "failedLast7Days counts the messages of automations, byAutomation says whose they are.",
    "To send one again: list_automation_activity with onlyFailed shows the people of a comment automation, and retry_failed_delivery sends it.",
  ].join(" "),
  access: "read",
  input: {
    automationId: AUTOMATION_ID.optional().describe("Only the messages of this automation: an automationId from list_automations. Leave it out for the whole workspace, broadcasts and sequences included."),
    limit: z.number().int().min(1).max(100).optional().describe("How many to return, 1 to 100. Without it 25."),
  },
  async run({ automationId, limit = 25 }, { call }) {
    const [listed, result] = await Promise.all([
      call(automationsRoute.GET, { method: "GET", route: "/api/automations" }),
      call(deliveriesRoute.GET, { method: "GET", route: "/api/automations/deliveries", query: { limit, automationId } }),
    ]);
    const automations = listFrom<AutomationRecord>(listed);
    if (!automations) return refused(listed);
    const names = new Map(automations.map(({ id, name }) => [id, name]));
    // The route has an empty list for an id it does not know, which would read as "all is well".
    if (automationId && !names.has(automationId)) return refuse("not_found", NO_SUCH_AUTOMATION);
    const problems = listFrom<Problem>(result);
    if (!problems || !isRecord(result.body)) return refused(result);
    const whose = (id: string | undefined): Fields => (id ? { automationId: id, name: names.get(id), ...(names.has(id) ? {} : { deleted: true }) } : {});
    const counts = Object.entries((result.body.failedLastWeek ?? {}) as Record<string, number>).sort(([, a], [, b]) => b - a);
    const failedLast7Days = counts.reduce((sum, [id, count]) => (automationId && id !== automationId ? sum : sum + count), 0);
    return answer({
      ...(automationId ? whose(automationId) : {}),
      failedLast7Days,
      ...(automationId ? {} : few("byAutomation", counts.map(([id, count]) => ({ ...whose(id), failed: count })), SHOWN_COUNTS)),
      messages: problems.map((problem) => ({
        ...(automationId ? {} : whose(problem.automationId)),
        broadcastId: problem.broadcastId,
        kind: KINDS[problem.kind] ?? problem.kind.toLowerCase(),
        state: whatNow(problem),
        why: problem.lastError ? inWords(problem.lastError) : undefined,
        tries: problem.attemptCount,
        at: problem.updatedAt,
      })),
    });
  },
});

const retryDelivery = defineTool({
  name: "retry_failed_delivery",
  title: "Send a failed message again",
  description: [
    "Sends one person the message on which a comment automation failed for them, once more and now. For somebody whose state is failed in list_automation_activity. If the public answer under their comment failed too, it is posted as well.",
    "Linkar refuses, and says why, when the message may have arrived after all, when Instagram's time for it is over (7 days after the comment, for the link 24 hours after their last tap or message), when they asked for no more messages, or when the automation is switched off.",
    "If it fails again, tell the user the reason instead of repeating it.",
  ].join(" "),
  access: "write",
  destructive: true,
  openWorld: true,
  input: {
    automationId: AUTOMATION_ID,
    participantId: z.string().min(1).max(200).describe("The person: a participantId from list_automation_activity of the same automation."),
  },
  async run({ automationId, participantId }, { call }) {
    const result = await call(retryRoute.POST, { method: "POST", route: "/api/automations/[id]/activity/retry", params: { id: automationId }, body: { participantId } });
    const retried = recordFrom<RetryResult>(result);
    if (!retried) return refused(result, "There is no such automation in this workspace, or no such person in it. list_automation_activity shows the ids.");
    const { outcome, message } = retried;
    // "sent" and "pending" are on their way; the other two reached nobody.
    return outcome === "sent" || outcome === "pending" ? answer({ outcome, message }) : refuse(outcome === "failed" ? "failed_again" : "not_sent", message);
  },
});

const suggestKeywords = defineTool({
  name: "suggest_keywords",
  title: "Ideas for keywords",
  description: "Up to ten keywords for a new automation: first the ones this workspace's other automations use most, then words that people often write, such as price or link.",
  access: "read",
  input: {},
  async run(_input, { call }) {
    const result = await call(suggestRoute.GET, { method: "GET", route: "/api/automations/suggest-keywords" });
    return result.ok ? fromRoute(result, ({ data }) => ({ keywords: data })) : refused(result);
  },
});

const exportPeople = defineTool({
  name: "export_automation_people",
  title: "Export an automation's people",
  description: [
    "Everything one automation did as a table (CSV): a line per comment or reply with how far the person got, their username, the keyword, the post, the times and the number of messages.",
    "For owners and admins, on plans with CSV exports, up to 20 exports in 10 minutes. For a look at the latest people use list_automation_activity.",
    "A long table is cut to what fits into one answer, and the answer says so.",
  ].join(" "),
  access: "read",
  input: { automationId: AUTOMATION_ID },
  async run({ automationId }, { call }) {
    const result = await call(exportRoute.GET, { method: "GET", route: "/api/insights/export", query: { automationId } });
    if (!result.ok || typeof result.body !== "string") return refused(result, NO_SUCH_AUTOMATION);
    if (!result.cut && result.body.length <= MAX_RESULT_CHARACTERS) return fromRoute(result);
    // Whole lines only, and where the rest is.
    const start = result.body.slice(0, result.body.lastIndexOf("\n", MAX_RESULT_CHARACTERS));
    const table = fromRoute({ ...result, body: start, cut: true });
    return { ...table, content: [...table.content, { type: "text", text: "[The whole table is in Linkar: open this automation and press Export CSV.]" }] };
  },
});

export const AUTOMATION_ACTIVITY_TOOLS: readonly WorkspaceToolSpec[] = [listActivity, listFailedMessages, retryDelivery, suggestKeywords, exportPeople];
