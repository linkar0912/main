import * as automationsRoute from "@/app/api/automations/route";
import * as instagramRoute from "@/app/api/meta/connection/route";
import * as mediaRoute from "@/app/api/meta/media/route";
import type { McpToolResult } from "@/src/lib/admin/mcp/protocol";
import { cutText } from "@/src/lib/automation/cut-text";
import type { MediaSnapshot } from "@/src/lib/automation/types";
import type { RouteResult } from "@/src/lib/mcp/call-route";
import type { MetaMedia } from "@/src/lib/meta/types";
import type { AutomationRecord } from "@/src/lib/repository";

import { fromRoute, refuse, type Fields, type ToolContext } from "../tool";

/** What the tools about posts and automations share: which account, which posts, and what answers on them. */

export type Call = ToolContext["call"];
export type Account = { instagramAccountId: string; username: string };
type Refused = { refused: McpToolResult };

type ConnectionRow = { igUserId: string; username: string; status: string };

/** The account a call is about. It can be left out only when there is no choice. */
export async function chooseAccount(call: Call, asked?: string): Promise<{ account: Account } | Refused> {
  const result = await call(instagramRoute.GET, { method: "GET", route: "/api/meta/connection" });
  if (!result.ok) return { refused: fromRoute(result) };
  const rows = (result.body as { data: ConnectionRow[] }).data;
  const connected = rows.filter((row) => row.status === "CONNECTED").map(({ igUserId, username }) => ({ instagramAccountId: igUserId, username }));
  if (asked !== undefined) {
    const account = connected.find((one) => one.instagramAccountId === asked);
    if (account) return { account };
    const known = rows.find((row) => row.igUserId === asked);
    return { refused: known
      ? refuse("account_not_connected", `The connection of @${known.username} has ended. The user can connect it again in Linkar: Settings, Connections.`)
      : refuse("unknown_account", "This workspace has no such Instagram account. Use one of these.", { instagramAccounts: connected }) };
  }
  if (connected.length === 1) return { account: connected[0]! };
  return { refused: connected.length === 0
    ? refuse("account_not_connected", "No Instagram account is connected. The user can connect one in Linkar: Settings, Connections.")
    : refuse("choose_account", "Several Instagram accounts are connected. Call again with the instagramAccountId of the one that is meant; ask the user when it is not clear.", { instagramAccounts: connected }) };
}

/** As many as the route gives at a time; Instagram may send fewer. */
const POSTS_PER_PAGE = 50;

/** One page of the account's posts, newest first. `next` is missing behind the last one. */
export async function readPage(call: Call, accountId: string, after?: string): Promise<{ posts: MetaMedia[]; next?: string } | { failed: RouteResult }> {
  const result = await call(mediaRoute.GET, { method: "GET", route: "/api/meta/media", query: { accountId, after, limit: POSTS_PER_PAGE } });
  if (!result.ok) return { failed: result };
  const { data, paging } = result.body as { data: MetaMedia[]; paging?: { after?: string } };
  // Instagram names a next page even when nothing is left, so an empty page is the end too.
  return { posts: data, ...(data.length > 0 && paging?.after && paging.after !== after ? { next: paging.after } : {}) };
}

const LOOKUP_PAGES = 20;
const LOOKUP_MS = 30_000;

/**
 * These posts, from the account's own list: an automation only hears about its
 * own account's posts, and has to know their type, address and date. One post
 * that is not there refuses all of them, before anything is made.
 */
export async function findPosts(call: Call, account: Account, postIds: string[]): Promise<{ posts: Map<string, MediaSnapshot> } | Refused> {
  const posts = new Map<string, MediaSnapshot>();
  const missing = new Set(postIds);
  const started = Date.now();
  let lookedAt = 0;
  let after: string | undefined;
  let sawAll = false;
  for (let page = 0; missing.size > 0 && !sawAll && page < LOOKUP_PAGES && Date.now() - started < LOOKUP_MS; page += 1) {
    const answer = await readPage(call, account.instagramAccountId, after);
    if ("failed" in answer) return { refused: fromRoute(answer.failed) };
    lookedAt += answer.posts.length;
    for (const post of answer.posts) {
      if (missing.delete(post.id)) posts.set(post.id, toSnapshot(post));
    }
    after = answer.next;
    sawAll = after === undefined;
  }
  if (missing.size === 0) return { posts };
  const where = sawAll ? `posts of @${account.username}` : `newest ${lookedAt.toLocaleString("en-US")} posts of @${account.username}, and Linkar looks no further back`;
  return { refused: refuse("unknown_posts", `Nothing was done: ${missing.size === 1 ? "one post is" : `${missing.size} posts are`} not among the ${where}. Take postId from list_posts.`, { postIds: [...missing] }) };
}

function toSnapshot({ id, caption, mediaType, mediaProductType, permalink, timestamp }: MetaMedia): MediaSnapshot {
  return {
    id,
    ...(caption === undefined ? {} : { caption }),
    mediaType,
    ...(mediaProductType === undefined ? {} : { mediaProductType }),
    permalink,
    timestamp,
  };
}

type PostKind = "reel" | "story" | "ad" | "carousel" | "video" | "post";

export function kindOf({ mediaProductType, mediaType }: Pick<MediaSnapshot, "mediaProductType" | "mediaType">): PostKind {
  if (mediaProductType === "REELS") return "reel";
  if (mediaProductType === "STORY") return "story";
  if (mediaProductType === "AD") return "ad";
  return mediaType === "CAROUSEL_ALBUM" ? "carousel" : mediaType === "VIDEO" ? "video" : "post";
}

/** The start of a caption, on one line. */
export function captionStart(caption: string | undefined, length: number): string {
  const text = caption?.replace(/\s+/g, " ").trim() ?? "";
  return text.length <= length ? text : `${cutText(text, length - 1).trimEnd()}…`;
}

/** A post in a few words. */
export function describePost(post: MediaSnapshot): Fields {
  const caption = captionStart(post.caption, 100);
  const published = new Date(post.timestamp);
  return {
    postId: post.id,
    kind: kindOf(post),
    ...(caption ? { caption } : {}),
    postLink: post.permalink,
    ...(Number.isNaN(published.getTime()) ? {} : { publishedAt: published.toISOString() }),
  };
}

export async function listAutomations(call: Call): Promise<{ automations: AutomationRecord[] } | Refused> {
  const result = await call(automationsRoute.GET, { method: "GET", route: "/api/automations" });
  return result.ok ? { automations: (result.body as { data: AutomationRecord[] }).data } : { refused: fromRoute(result) };
}

/** Where an automation answers comments: on every post, on the next one that goes online, or on these. */
export type Reach = "every_post" | "next_post" | string[];

/** Null when it answers no comments. */
export function reachOf({ definition, boundMediaId }: Pick<AutomationRecord, "definition" | "boundMediaId">): Reach | null {
  if (definition.trigger.type !== "comment") return null;
  if (definition.version === 2) {
    if (definition.trigger.source === "all_media") return "every_post";
    if (definition.trigger.source === "next_media") return boundMediaId ? [boundMediaId] : "next_post";
    return definition.trigger.mediaIds;
  }
  // An extra check narrows the posts of the trigger down further.
  let posts = definition.trigger.mediaIds.length > 0 ? definition.trigger.mediaIds : null;
  for (const condition of definition.conditions) {
    if (condition.type === "media_is") posts = posts ? posts.filter((id) => condition.mediaIds.includes(id)) : condition.mediaIds;
  }
  return posts ?? "every_post";
}

/** The automations that hear the comments on this account's posts. */
export function onAccount({ instagramAccountId }: Pick<Account, "instagramAccountId">, automations: AutomationRecord[]): AutomationRecord[] {
  // One without an account was saved before accounts were chosen, and answers on all of them.
  return automations.filter((one) => one.provider === "INSTAGRAM" && reachOf(one) !== null && (one.instagramAccountId ?? instagramAccountId) === instagramAccountId);
}

export type Answering = { byPost: Map<string, AutomationRecord[]>; everyPost: AutomationRecord[]; nextPost: AutomationRecord[] };

/** What answers comments on this account's posts, switched on or not. */
export function answeringOn(account: Pick<Account, "instagramAccountId">, automations: AutomationRecord[]): Answering {
  const answering: Answering = { byPost: new Map(), everyPost: [], nextPost: [] };
  for (const automation of onAccount(account, automations)) {
    const reach = reachOf(automation);
    if (reach === "every_post") answering.everyPost.push(automation);
    else if (reach === "next_post") answering.nextPost.push(automation);
    else for (const postId of reach ?? []) answering.byPost.set(postId, [...(answering.byPost.get(postId) ?? []), automation]);
  }
  return answering;
}

/** An automation in a list: enough to name it and to act on it. */
export function briefly({ id, name, status }: Pick<AutomationRecord, "id" | "name" | "status">): Fields {
  return { automationId: id, name, status };
}
