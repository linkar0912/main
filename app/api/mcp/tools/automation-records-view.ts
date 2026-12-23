import { z } from "zod";

import * as facebookRoute from "@/app/api/facebook/connection/route";
import * as instagramRoute from "@/app/api/meta/connection/route";
import type { McpToolResult } from "@/src/lib/admin/mcp/protocol";
import { toReadableApiError } from "@/src/lib/api-error-message";
import { automationAttention, isFacebookAutomation, pauseNote, type AutomationAttentionInput } from "@/src/lib/automation-attention";
import { isNextPostCampaign } from "@/src/lib/automation/next-post";
import { pickedPosts } from "@/src/lib/automation/picked-posts";
import type { FlowDefinition, MediaSnapshot } from "@/src/lib/automation/types";
import type { RouteResult } from "@/src/lib/mcp/call-route";
import type { AutomationRecord } from "@/src/lib/repository";

import { answer, fromRoute, isRecord, type Fields, type ToolContext } from "../tool";

// How automations read in every answer: the same few fields under the same
// names, so that a long list stays short and an id from one tool fits the next.

export const AUTOMATION_ID = z.string().min(1).max(200).describe("The automation: an automationId from list_automations.");
export const NO_SUCH_AUTOMATION = "This workspace has no automation with that id. list_automations shows the ids.";

/** The list a route answered with; null when it did not. */
export function listFrom<T>(result: RouteResult): T[] | null {
  return result.ok && isRecord(result.body) && Array.isArray(result.body.data) ? (result.body.data as T[]) : null;
}

/** The one record a route answered with; null when it did not. */
export function recordFrom<T>(result: RouteResult): T | null {
  return result.ok && isRecord(result.body) && isRecord(result.body.data) ? (result.body.data as T) : null;
}

/**
 * What a route refused. Some routes say so in plain text, which fromRoute
 * alone would lose; `missing` is said when there is nothing under the id.
 */
export function refused(result: RouteResult, missing?: string): McpToolResult {
  if (missing && result.status === 404) return fromRoute({ ...result, body: { error: "not_found", message: missing } });
  return fromRoute(typeof result.body === "string" && result.body ? { ...result, body: { error: result.body } } : result);
}

/** An answer to a call that changed nothing, although it was meant to. */
export function failed(body: Fields): McpToolResult {
  return { ...answer(body), isError: true };
}

type Listed<Channel extends keyof Accounts> = (NonNullable<AutomationAttentionInput[Channel]>[number] & { planLimited?: boolean })[] | null;
/** The accounts that automations run on; null where the list could not be loaded. */
export type Accounts = { instagram: Listed<"instagram">; facebook: Listed<"facebook"> };

export async function loadAccounts(call: ToolContext["call"]): Promise<Accounts> {
  const [instagram, facebook] = await Promise.all([
    call(instagramRoute.GET, { method: "GET", route: "/api/meta/connection" }),
    call(facebookRoute.GET, { method: "GET", route: "/api/facebook/connection" }),
  ]);
  return { instagram: listFrom(instagram), facebook: listFrom(facebook) };
}

type RunsOn = Pick<AutomationRecord, "instagramAccountId" | "facebookPageId"> & { provider?: string };

function connectionOf(automation: RunsOn, { instagram, facebook }: Accounts) {
  return isFacebookAutomation(automation)
    ? facebook?.find((page) => page.pageId === automation.facebookPageId)
    : instagram?.find((account) => account.igUserId === automation.instagramAccountId);
}

/** "@acme", "Facebook Page Acme", or a word for why there is no name. */
export function accountName(automation: RunsOn, accounts: Accounts): string {
  const onFacebook = isFacebookAutomation(automation);
  if (!onFacebook && !automation.instagramAccountId) return "every_connected_account";
  const connection = connectionOf(automation, accounts);
  if (connection) return "pageName" in connection ? `Facebook Page ${connection.pageName}` : `@${connection.username}`;
  return (onFacebook ? accounts.facebook : accounts.instagram) ? "not_connected" : "could_not_be_loaded";
}

/** What keeps it from answering although nobody here switched it off, in the app's words. */
function problemOf(automation: AutomationRecord, accounts: Accounts): string | undefined {
  const waits = automation.status === "ACTIVE" && connectionOf(automation, accounts)?.planLimited;
  return automationAttention(automation, { ...accounts, failures: null })?.text
    ?? pauseNote(automation)
    ?? (waits ? toReadableApiError("account_over_limit", "") : undefined);
}

/** The words it waits for, also those of the extra check of an ordinary automation. */
export function keywordsOf(definition: FlowDefinition): string[] {
  const { trigger } = definition;
  const checks = definition.version === 1 ? definition.conditions : [];
  return [...new Set([
    ...("keywords" in trigger ? trigger.keywords : []),
    ...checks.flatMap((check) => (check.type === "contains_keyword" ? check.keywords : [])),
  ])];
}

/** What starts it, in one word: comment_with_keyword, any_message, story_mention. */
function startsOn(definition: FlowDefinition): string {
  const { trigger } = definition;
  if (!("match" in trigger)) return trigger.type;
  return trigger.match === "keyword" || keywordsOf(definition).length > 0 ? `${trigger.type}_with_keyword` : `any_${trigger.type}`;
}

/** Where a comment automation answers: every_post, next_post, or the posts' ids. The others have no post. */
export function whereItAnswers(definition: FlowDefinition): "every_post" | "next_post" | string[] | undefined {
  if (definition.trigger.type !== "comment") return undefined;
  const picked = pickedPosts(definition);
  if (picked.length > 0) return picked;
  return isNextPostCampaign(definition) ? "next_post" : "every_post";
}

/** The first few, and under a second name how many there are besides. */
export function few(name: string, items: unknown[], most: number): Fields {
  if (items.length === 0) return {};
  const besides = `more${name.charAt(0).toUpperCase()}${name.slice(1)}`;
  return { [name]: items.slice(0, most), ...(items.length > most ? { [besides]: items.length - most } : {}) };
}

const SHOWN_KEYWORDS = 8;
const SHOWN_POSTS = 5;

type Started = Pick<AutomationRecord, "definition" | "boundMediaId">;

/** What starts it and where, short enough for a list. */
export function howItStarts({ definition, boundMediaId }: Started): Fields {
  const where = whereItAnswers(definition);
  return {
    startsOn: startsOn(definition),
    ...few("keywords", keywordsOf(definition), SHOWN_KEYWORDS),
    ...(Array.isArray(where) ? few("posts", where, SHOWN_POSTS) : { posts: where }),
    ...(where === "next_post" && boundMediaId ? { attachedTo: boundMediaId } : {}),
  };
}

/** Why it is off when nobody here paused it. */
function pausedBecause({ status, pausedReason }: AutomationRecord): string | undefined {
  return status === "PAUSED" && pausedReason !== "customer" ? pausedReason : undefined;
}

/** One line of a list. */
export function automationRow(automation: AutomationRecord, accounts: Accounts): Fields {
  return {
    automationId: automation.id,
    name: automation.name,
    status: automation.status,
    pausedBecause: pausedBecause(automation),
    ...howItStarts(automation),
    account: accountName(automation, accounts),
    changedAt: automation.updatedAt,
  };
}

const CAPTION_CHARACTERS = 80;

function shortened(text: string | undefined): string | undefined {
  const characters = [...(text ?? "").replace(/\s+/g, " ").trim()];
  if (characters.length === 0) return undefined;
  return characters.length > CAPTION_CHARACTERS ? `${characters.slice(0, CAPTION_CHARACTERS - 1).join("")}…` : characters.join("");
}

/** A post: its id, its address and the start of its caption. */
export function post(postId: string, known?: Partial<Pick<MediaSnapshot, "permalink" | "caption">>): Fields {
  return { postId, postLink: known?.permalink || undefined, caption: shortened(known?.caption) };
}

/** Its posts with their addresses, as far as they are known. */
function postsInFull(definition: FlowDefinition): string | Fields[] | undefined {
  const where = whereItAnswers(definition);
  if (!Array.isArray(where)) return where;
  const known = new Map(definition.version === 2 ? definition.trigger.mediaSnapshots.map((one) => [one.id, one]) : []);
  return where.map((postId) => post(postId, known.get(postId)));
}

/** The definition as create_automation and update_automation take it: they look the posts up themselves. */
function withoutPostDetails(definition: FlowDefinition): Fields {
  if (definition.version !== 2) return definition;
  const { mediaSnapshots: _details, ...trigger } = definition.trigger;
  return { ...definition, trigger };
}

/** Its posts and all it says and does, for one automation or one version of it. */
export function inFull({ definition, boundMediaId }: Started): Fields {
  return {
    startsOn: startsOn(definition),
    posts: postsInFull(definition),
    attachedTo: whereItAnswers(definition) === "next_post" ? boundMediaId : undefined,
    definition: withoutPostDetails(definition),
  };
}

export function automationInFull(automation: AutomationRecord, accounts: Accounts): Fields {
  return {
    automationId: automation.id,
    name: automation.name,
    status: automation.status,
    pausedBecause: pausedBecause(automation),
    problem: problemOf(automation, accounts),
    revision: automation.version,
    account: accountName(automation, accounts),
    instagramAccountId: automation.instagramAccountId,
    facebookPageId: automation.facebookPageId,
    priority: automation.priority,
    onSince: automation.status === "ACTIVE" ? automation.activatedAt : undefined,
    createdAt: automation.createdAt,
    changedAt: automation.updatedAt,
    ...inFull(automation),
  };
}

/** Well under what an answer holds, so that none is cut in the middle of a line. */
const PAGE_CHARACTERS = 45_000;

/** The rows from the top that fit into one answer: at least one. */
export function thatFit(rows: Fields[]): Fields[] {
  let room = PAGE_CHARACTERS;
  const end = rows.findIndex((row) => (room -= JSON.stringify(row).length) < 0);
  return end === -1 ? rows : rows.slice(0, Math.max(1, end));
}

type Place = Pick<AutomationRecord, "createdAt" | "id">;

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** By the day they were made: that never changes, so nothing is left out or comes twice while automations are being changed. */
export const newestFirst = (a: Place, b: Place) => compare(b.createdAt, a.createdAt) || compare(a.id, b.id);

/** Where the next page starts: after this automation. */
export function cursorAfter({ createdAt, id }: Place): string {
  return Buffer.from(`${createdAt} ${id}`).toString("base64url");
}

export function placeOf(cursor: string): Place | null {
  const [createdAt, id, ...rest] = Buffer.from(cursor, "base64url").toString("utf8").split(" ");
  return id && rest.length === 0 && !Number.isNaN(Date.parse(createdAt)) ? { createdAt, id } : null;
}
