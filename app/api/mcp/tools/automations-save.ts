import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import * as automationsRoute from "@/app/api/automations/route";
import type { McpToolResult } from "@/src/lib/admin/mcp/protocol";
import { toReadableApiError } from "@/src/lib/api-error-message";
import { deriveAutomationSurface, validateDefinitionForTarget } from "@/src/lib/automation/channels/registry";
import { cutText } from "@/src/lib/automation/cut-text";
import { validateFlowDefinition } from "@/src/lib/automation/definition";
import type { FlowDefinition } from "@/src/lib/automation/types";
import type { RouteResult } from "@/src/lib/mcp/call-route";
import { lengthIssues } from "@/src/lib/meta/message-limits";
import type { AutomationProvider, AutomationRecord } from "@/src/lib/repository";
import { toReadableValidationError } from "@/src/lib/validation-error";

import { fromRoute, isRecord, refuse, type Fields } from "../tool";
import { linksOf, type ChangeProblem } from "./automations-change";
import { wordsOf } from "./automations-turn";
import { briefly, describePost, reachOf, type Call, type Reach } from "./posts-lookup";

/** What create, update and copy share: saving through the app's routes, and saying what became of it. */

export const NO_SUCH_AUTOMATION = "This workspace has no automation with that id. list_automations shows the ids.";

export type CreateBody = Pick<AutomationRecord, "provider" | "instagramAccountId" | "facebookPageId" | "name" | "priority"> & { status: "DRAFT" | "ACTIVE"; definition: unknown };
export type Made = { record: AutomationRecord; earlier: boolean };

/** Nobody has made the same one for their next post so often; it only keeps this from going on for ever. */
const MAX_EARLIER = 30;

/**
 * Makes an automation once, however often the same call is sent: a call that
 * was cut off, or is still running, may have made it already. `what` says what
 * is being made; `fits` whether the one made before still is that. One that
 * has since been moved to other posts, or has found its next post, is not,
 * and another one is made.
 */
export async function createOnce(call: Call, { what, body, fits }: { what: unknown; body: CreateBody; fits(record: AutomationRecord): boolean }): Promise<Made | { failed: RouteResult }> {
  let before = "";
  for (let earlier = 0; ; earlier += 1) {
    const result = await call(automationsRoute.POST, {
      method: "POST",
      route: "/api/automations",
      headers: { "idempotency-key": createHash("sha256").update(JSON.stringify([what, before])).digest("hex") },
      body,
    });
    if (!result.ok) return { failed: result };
    const { data: record, replayed = false } = result.body as { data: AutomationRecord; replayed?: boolean };
    if (!replayed || fits(record) || earlier === MAX_EARLIER) return { record, earlier: replayed };
    before = record.id;
  }
}

/** Whether an automation answers at least where it is asked to. */
export function answersOn(record: AutomationRecord, asked: Reach | null): boolean {
  const reach = reachOf(record);
  return Array.isArray(asked) ? Array.isArray(reach) && asked.every((postId) => reach.includes(postId)) : reach === asked;
}

/** All it says and does, without where. */
export function withoutPosts(definition: FlowDefinition): Fields {
  if (definition.version === 2) {
    const { source: _source, mediaIds: _ids, mediaSnapshots: _posts, ...trigger } = definition.trigger;
    return { ...definition, trigger };
  }
  if (definition.trigger.type !== "comment") return definition;
  const { mediaIds: _ids, replyPerMedia: _replies, ...trigger } = definition.trigger;
  return { ...definition, trigger, conditions: definition.conditions.filter(({ type }) => type !== "media_is") };
}

/** Whether two automations say and do the same, wherever they answer. */
export function sameContent(one: FlowDefinition, other: FlowDefinition): boolean {
  return isDeepStrictEqual(withoutPosts(one), withoutPosts(other));
}

/** The builder's names for its fields, as the tools call them. */
const LENGTH_FIELDS: Record<string, string> = {
  opening: "openingMessage", openingVariants: "openingMessage textVariants", optIn: "openingButtonText",
  notFollowing: "followCheck message", recheck: "followCheck buttonText",
  deliveryText: "linkMessage", deliveryVariants: "delivery textVariants", deliveryButton: "linkButtonText", email: "emailCapture",
};
const MAX_PROBLEMS = 3;

/**
 * What the routes say to a definition, by the same checks, before anything is
 * saved: they stop at the first text that is too long and do not name it.
 */
export function checkDefinition(definition: unknown, provider: AutomationProvider = "INSTAGRAM"): { valid: FlowDefinition } | { problem: string } {
  try {
    const valid = validateFlowDefinition(definition);
    const onPage = provider === "FACEBOOK";
    const problems = [
      ...validateDefinitionForTarget(valid, { provider, surface: onPage ? "COMMENT" : deriveAutomationSurface(valid) }).map(({ message }) => message),
      ...(onPage ? [] : lengthIssues(valid).map(({ field, message }) => `${LENGTH_FIELDS[field] ?? field}: ${message}`)),
    ];
    return problems.length > 0 ? { problem: problems.slice(0, MAX_PROBLEMS).join(" ") } : { valid };
  } catch (error) {
    return { problem: `${toReadableValidationError(error, "Linkar cannot save this definition")}.` };
  }
}

/** Why a route refused one of several, in its own words. */
export function whyNot({ status, body }: RouteResult): { because: string; message: string } {
  if (status === 401) return { because: "unauthorized", message: "This key no longer opens the workspace." };
  const said = isRecord(body) ? body : {};
  const code = [said.code, said.error].find((one): one is string => typeof one === "string" && /^[a-z_]+$/.test(one));
  return { because: code ?? (status >= 500 ? "failed" : "refused"), message: toReadableApiError(said, "Linkar could not do this. Try again in a moment.") };
}

/** A refusal of the whole call. Some routes' words would leave open whether a part was saved. */
export function notSaved(result: RouteResult): McpToolResult {
  if (result.status < 400 || result.status >= 500 || result.status === 401 || !isRecord(result.body)) return fromRoute(result);
  // The present record can come along with a refusal; nobody needs all of it.
  const { data: _present, ...said } = result.body;
  return fromRoute({ ...result, body: { ...said, message: `Nothing was saved. ${whyNot(result).message}` } });
}

export function cannotChange(problems: ChangeProblem[]): McpToolResult {
  return refuse("cannot_change", `Nothing was saved. ${problems.length === 1 ? "This part does not fit the automation." : "These parts do not fit the automation."} Each one says why.`, { problems });
}

const SHOWN_POSTS = 10;
const SHOWN_WORDS = 8;
const SHOWN_LINK = 300;

/** The link people get, if it sends one. */
export function linkIn(definition: FlowDefinition): string | undefined {
  const [link] = linksOf(definition);
  return link && link.length > SHOWN_LINK ? `${cutText(link, SHOWN_LINK)}…` : link;
}

function postsOf(record: AutomationRecord): Fields {
  const { definition, boundMediaId } = record;
  if (definition.version === 2 && definition.trigger.source === "next_media") return { posts: "next_post", ...(boundMediaId ? { attachedTo: boundMediaId } : {}) };
  const reach = reachOf(record);
  if (!Array.isArray(reach)) return reach ? { posts: reach } : {};
  const known = new Map(definition.version === 2 ? definition.trigger.mediaSnapshots.map((post) => [post.id, post]) : []);
  return {
    posts: reach.slice(0, SHOWN_POSTS).map((postId) => { const post = known.get(postId); return post ? describePost(post) : { postId }; }),
    ...(reach.length > SHOWN_POSTS ? { morePosts: reach.length - SHOWN_POSTS } : {}),
  };
}

/** An automation as it is now, with what the user will want to check. */
export function inShort(record: AutomationRecord): Fields {
  const words = wordsOf(record.definition);
  const link = linkIn(record.definition);
  return {
    ...briefly(record),
    revision: record.version,
    priority: record.priority,
    ...postsOf(record),
    ...(words.length > 0 ? { keywords: words.slice(0, SHOWN_WORDS) } : {}),
    ...(words.length > SHOWN_WORDS ? { moreKeywords: words.length - SHOWN_WORDS } : {}),
    ...(link ? { link } : {}),
  };
}

const SWITCH_ON = "Show it to the user and, when they agree, switch it on with set_automation_status.";

export function isOver(endsAt: string | null | undefined): endsAt is string {
  return Boolean(endsAt) && Date.parse(endsAt!) <= Date.now();
}

/** Whether anybody gets an answer from it now, in a sentence or two. */
export function whetherItAnswers({ status, definition }: Pick<AutomationRecord, "status" | "definition">): string {
  const { startsAt, endsAt } = definition.schedule ?? {};
  if (isOver(endsAt)) return `Its time is over since ${endsAt}, so it answers nobody. Change endsAt with update_automation.`;
  if (status !== "ACTIVE") return `It is ${status === "DRAFT" ? "a draft, so switched off" : "switched off"}, and answers nobody. ${SWITCH_ON}`;
  return startsAt && Date.parse(startsAt) > Date.now()
    ? `It is switched on and begins to answer real people at ${startsAt}.`
    : "It is switched on, so it answers real people from now on.";
}
