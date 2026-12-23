import { z } from "zod";

import * as automationRoute from "@/app/api/automations/[id]/route";
import * as automationsRoute from "@/app/api/automations/route";
import * as testsRoute from "@/app/api/insights/ab-tests/route";
import * as exportRoute from "@/app/api/insights/export/route";
import * as insightsRoute from "@/app/api/insights/route";
import type { McpToolResult } from "@/src/lib/admin/mcp/protocol";
import { ANALYTICS_RANGES, DEFAULT_RANGE, type AnalyticsRange } from "@/src/lib/analytics-range";
import {
  automationFigures,
  campaignFunnel,
  captureFunnel,
  funnelDropSentence,
  isCampaign,
  leftOutSentence,
  normalizeAutomationAnalytics,
  type AutomationAnalyticsPayload,
  type MediaPerformance,
} from "@/src/lib/automation-analytics";
import { cutText } from "@/src/lib/automation/cut-text";
import { getServerEnv } from "@/src/lib/env";
import {
  biggestDrop,
  changeSentence,
  journeySteps,
  periodChange,
  repliesHeadline,
  repliesSupport,
  sumPoints,
  type DayPoint,
  type JourneyCounts,
} from "@/src/lib/insights-summary";
import { MAX_RESULT_CHARACTERS } from "@/src/lib/mcp/tool-result";
import type { ReplyOutcome } from "@/src/lib/reply-counts";
import type { AutomationRecord, VariantPerformance } from "@/src/lib/repository";

import { answer, defineTool, fromRoute, isRecord, refuse, type Fields, type ToolContext } from "../tool";

type Series = { days: number; timeZone?: string; participantsPerDay: DayPoint[]; sentPerDay: DayPoint[] };
/** `/api/insights?days=` for the whole workspace. */
type WorkspaceInsights = {
  journey: JourneyCounts;
  timeseries: Series;
  reached: number;
  clicks: number;
  previous: { sent: number; reached: number; clicks: number };
  automations: ReplyOutcome[];
  mediaPerformance: MediaPerformance[];
  capturedEmails: number;
  optedOut: number;
};

const CAPTION_LENGTH = 120;
const SHOWN_AUTOMATIONS = 100;

/** A number, the same one for as many days before, and the comparison in the app's words. */
function figure(count: number, previous: number, days: number): Fields {
  const message = changeSentence(periodChange(count, previous), days);
  return { count, previous, ...(message ? { message } : {}) };
}

function headline(sent: number, sentBefore: number, reached: number, days: number): string {
  const first = repliesHeadline(periodChange(sent, sentBefore), days);
  return sent > 0 ? `${first} ${repliesSupport({ sent, reached })}` : first;
}

function perDay({ sentPerDay, participantsPerDay }: Series): Fields[] {
  return sentPerDay.map(({ day, count }, index) => ({ day, repliesSent: count, peopleReached: participantsPerDay[index]?.count ?? 0 }));
}

/** The steps by the names they have on the page: "Got the DM" is gotTheDm. */
function stepCounts(steps: readonly { label: string; count: number }[]): Fields {
  return Object.fromEntries(steps.map(({ label, count }) => [label.toLowerCase().replace(/ (\w)/g, (_match, letter: string) => letter.toUpperCase()), count]));
}

/** Captions and addresses of posts, as far as the automations know them. */
function topPosts(posts: MediaPerformance[], automations: readonly AutomationRecord[]): Fields[] {
  const known = new Map(automations.flatMap(({ definition }) =>
    ((definition.trigger as { mediaSnapshots?: { id: string; caption?: string; permalink?: string }[] }).mediaSnapshots ?? []).map((post) => [post.id, post] as const)));
  return posts.map(({ mediaId, matched, delivered, clicked }) => {
    const { caption, permalink } = known.get(mediaId) ?? {};
    return {
      postId: mediaId, postLink: permalink, caption: caption && cutText(caption, CAPTION_LENGTH),
      commentsMatched: matched, linksSent: delivered, clicks: clicked,
    };
  });
}

function outcome(sent: number, failed: number): Fields {
  return { repliesSent: sent, failed, deliveredPercent: sent + failed > 0 ? Math.round((sent / (sent + failed)) * 100) : null };
}

/** The table on the Insights page: drafts that never ran are left out, and deleted automations are added up. */
function automationResults(outcomes: ReplyOutcome[], automations: readonly AutomationRecord[]): Fields {
  const results = new Map(outcomes.map((one) => [one.automationId, one]));
  const rows = automations
    .map((automation) => ({ automation, sent: results.get(automation.id)?.sent ?? 0, failed: results.get(automation.id)?.failed ?? 0 }))
    .filter(({ automation, sent, failed }) => sent > 0 || failed > 0 || automation.status === "ACTIVE")
    .sort((left, right) => right.sent - left.sent);
  const known = new Set(automations.map(({ id }) => id));
  const gone = outcomes.filter(({ automationId }) => !known.has(automationId));
  const [goneSent, goneFailed] = [gone.reduce((sum, { sent }) => sum + sent, 0), gone.reduce((sum, { failed }) => sum + failed, 0)];
  return {
    automations: rows.slice(0, SHOWN_AUTOMATIONS).map(({ automation: { id, name, status }, sent, failed }) => ({ automationId: id, name, status, ...outcome(sent, failed) })),
    ...(rows.length > SHOWN_AUTOMATIONS ? { moreAutomations: rows.length - SHOWN_AUTOMATIONS } : {}),
    ...(goneSent + goneFailed > 0 ? { deletedAutomations: outcome(goneSent, goneFailed) } : {}),
  };
}

async function workspaceInsights(days: AnalyticsRange, call: ToolContext["call"]): Promise<McpToolResult> {
  const [insights, list] = await Promise.all([
    call(insightsRoute.GET, { method: "GET", route: "/api/insights", query: { days } }),
    call(automationsRoute.GET, { method: "GET", route: "/api/automations" }),
  ]);
  if (!insights.ok) return fromRoute(insights);
  const { timeseries, reached, clicks, previous, journey, mediaPerformance, automations: outcomes, capturedEmails, optedOut } = insights.body as WorkspaceInsights;
  const automations = list.ok ? (list.body as { data: AutomationRecord[] }).data : null;
  const sent = sumPoints(timeseries.sentPerDay);
  const steps = journeySteps(journey);
  const drop = biggestDrop(steps);
  return answer({
    days: timeseries.days,
    timeZone: timeseries.timeZone,
    message: headline(sent, previous.sent, reached, timeseries.days),
    repliesSent: figure(sent, previous.sent, days),
    peopleReached: figure(reached, previous.reached, days),
    linkClicks: figure(clicks, previous.clicks, days),
    perDay: perDay(timeseries),
    ...(automations ? automationResults(outcomes, automations) : { automations: "Could not be loaded just now." }),
    fromCommentToLink: { period: "last_90_days", ...stepCounts(steps), ...(drop ? { message: drop.sentence } : {}) },
    topPosts: { period: "last_90_days", posts: topPosts(mediaPerformance, automations ?? []) },
    contacts: { period: "all_time", emailsCollected: capturedEmails, optedOutOfMessages: optedOut },
  });
}

async function automationInsights(automationId: string, days: AnalyticsRange, call: ToolContext["call"]): Promise<McpToolResult> {
  const [insights, found] = await Promise.all([
    call(insightsRoute.GET, { method: "GET", route: "/api/insights", query: { include: "automation", automationId, days } }),
    call(automationRoute.GET, { method: "GET", route: "/api/automations/[id]", params: { id: automationId } }),
  ]);
  if (!found.ok || !insights.ok) return fromRoute(found.ok ? insights : found);
  const automation = (found.body as { data: AutomationRecord }).data;
  const data = normalizeAutomationAnalytics(insights.body as AutomationAnalyticsPayload, days);
  const { sent, reached, failed, clicks, captured, previous } = automationFigures(data, isCampaign(automation));
  const funnel = campaignFunnel(automation, data.journey, data.clicks);
  const drop = funnel && funnelDropSentence(funnel);
  const capture = captureFunnel(data.capture);
  return answer({
    automation: { automationId: automation.id, name: automation.name, status: automation.status },
    days,
    timeZone: data.timeseries.timeZone,
    message: [headline(sent, previous.sent, reached, days), leftOutSentence(data.outcome, days)].filter(Boolean).join(" "),
    repliesSent: figure(sent, previous.sent, days),
    peopleReached: figure(reached, previous.reached, days),
    ...(clicks === null ? {} : { linkClicks: figure(clicks, previous.clicks, days) }),
    ...(captured === null ? {} : { emailsCollected: figure(captured, previous.captured, days) }),
    failed: figure(failed, previous.failed, days),
    perDay: perDay(data.timeseries),
    ...(funnel ? { fromCommentToLink: { ...stepCounts(funnel), ...(drop ? { message: drop } : {}) }, topPosts: { posts: topPosts(data.mediaPerformance, [automation]) } } : {}),
    ...(capture ? { fromMessageToEmail: stepCounts(capture) } : {}),
  });
}

const getInsights = defineTool({
  name: "get_insights",
  title: "Insights",
  description: "What the automations did, with the numbers of the Insights page: replies sent, people reached (each counted once) and link clicks (people who opened the link a comment-to-link automation sent them), each next to the same number of days before, and per day. For the workspace also: each automation's replies, failures and share delivered; how far people get from comment to link and the top posts, both for the last 90 days; and emails collected and opt-outs, all time. With automationId everything is about that automation and the chosen days. Broadcasts, sequences and messages a teammate typed are not counted. Numbers can be half a minute old. Why messages failed is in list_failed_messages.",
  access: "read",
  input: {
    days: z.literal(ANALYTICS_RANGES).optional().describe("The last 7, 14 or 30 days, today included. 14 when left out."),
    automationId: z.string().min(1).optional().describe("Only this automation."),
  },
  run({ days = DEFAULT_RANGE, automationId }, { call }) {
    return automationId ? automationInsights(automationId, days, call) : workspaceInsights(days, call);
  },
});

const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : null);

/** Version A is the text itself, B the first of its other texts, and so on; see pickVariant in campaign-runner.ts. */
function textOf(version: string, message: { text: string; textVariants?: string[] }): string | undefined {
  return [message.text, ...(message.textVariants ?? [])].filter((text) => text.trim())[version.charCodeAt(0) - 65];
}

/** As on the automation's page: the best of at least two, once anybody did what the message is for. */
function versions(rows: VariantPerformance[], message: { text: string; textVariants?: string[] }, share: (row: VariantPerformance) => number, counts: (row: VariantPerformance) => Fields): Fields {
  const best = rows.length > 1 ? [...rows].sort((left, right) => share(right) - share(left))[0] : null;
  return {
    versions: rows.map((row) => {
      const text = textOf(row.variant, message);
      return { version: row.variant, ...counts(row), ...(row === best && share(row) > 0 ? { bestSoFar: true } : {}), ...(text ? { text } : { noLongerInUse: true }) };
    }),
    ...(rows.length > 1 ? {} : { message: rows.length === 1 ? "Only one version went out, so there is nothing to compare." : "Nobody got this message yet." }),
  };
}

const getMessageTestResults = defineTool({
  name: "get_message_test_results",
  title: "Results of a message test",
  description: "How the versions of a comment-to-link automation's messages compare, over the last 90 days. The first message: how many people it reached and how many of them went on to get the link (delivered). The message with the link: how many got it and how many opened the link. Version A is the message's own text, B and later its other texts. The texts are today's; if they were changed, people counted earlier may have got another one.",
  access: "read",
  input: { automationId: z.string().min(1).describe("The comment-to-link automation.") },
  async run({ automationId }, { call }) {
    const [results, found] = await Promise.all([
      call(testsRoute.GET, { method: "GET", route: "/api/insights/ab-tests", query: { automationId } }),
      call(automationRoute.GET, { method: "GET", route: "/api/automations/[id]", params: { id: automationId } }),
    ]);
    if (!found.ok || !results.ok) return fromRoute(found.ok ? results : found);
    const { id, name, definition } = (found.body as { data: AutomationRecord }).data;
    if (definition.version !== 2) return refuse("no_message_test", "Only comment-to-link automations compare versions of a message. This automation is of another kind.");
    const { data, delivery } = results.body as { data: VariantPerformance[]; delivery: VariantPerformance[] };
    return answer({
      automation: { automationId: id, name },
      firstMessage: versions(data, definition.openingMessage, (row) => row.delivered / Math.max(row.participants, 1),
        ({ participants, delivered, clicked }) => ({ reached: participants, delivered, deliveredPercent: percent(delivered, participants), clicks: clicked })),
      linkMessage: versions(delivery, definition.delivery, (row) => row.clicked / Math.max(row.delivered, 1),
        ({ delivered, clicked }) => ({ delivered, clicks: clicked, clickedPercent: percent(clicked, delivered) })),
    });
  },
});

const exportInsights = defineTool({
  name: "export_insights",
  title: "Export results as CSV",
  description: "The file behind Export CSV on the Insights page: one line per comment that started a comment-to-link automation and per other reply, newest first, with the automation, the person, the keyword, the post and the times. An answer holds the first 60,000 characters, some hundreds of lines; the whole file is on the Insights page. For totals use get_insights. For owners and admins, on a plan with exports.",
  access: "read",
  input: { automationId: z.string().min(1).optional().describe("Only this automation.") },
  async run({ automationId }, { call }) {
    const result = await call(exportRoute.GET, { method: "GET", route: "/api/insights/export", query: { automationId } });
    if (!result.ok && !isRecord(result.body)) {
      // These two answers are a plain sentence, not JSON.
      const said = (result.status === 429 || result.status === 404) && typeof result.body === "string" ? result.body : "Could not export this. Try again in a moment.";
      return refuse(result.status === 429 ? "too_many_exports" : result.status === 404 ? "not_found" : "request_failed", said, { status: result.status });
    }
    const file = fromRoute(result);
    if (typeof result.body !== "string" || (!result.cut && result.body.length <= MAX_RESULT_CHARACTERS)) return file;
    return { ...file, content: [...file.content, { type: "text", text: `[The whole file: Export CSV on ${getServerEnv().appUrl}/insights]` }] };
  },
});

export const INSIGHT_TOOLS = [getInsights, getMessageTestResults, exportInsights];
