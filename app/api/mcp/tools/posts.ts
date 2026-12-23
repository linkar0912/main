import { z } from "zod";

import { answer, defineTool, fromRoute, isRecord, refuse, type Fields, type WorkspaceToolSpec } from "../tool";
import { answeringOn, briefly, chooseAccount, describePost, kindOf, listAutomations, readPage } from "./posts-lookup";

// A page takes Instagram about a second, and a request has to be over well
// before the 100 seconds after which it is cut.
const MAX_PAGES = 10;
const MAX_MS = 40_000;
/** Well below what a tool may answer (tool-result.ts): a list that is cut off would lose posts and the cursor. */
const MAX_CHARACTERS = 40_000;
/** So many of the automations that are not about one post. */
const MAX_NAMED = 20;

/** Where a list goes on: Instagram's own mark for the page, and the last post of it that was looked at. */
type Place = { account?: string; after?: string; last?: string };

function writeCursor({ account = "", after = "", last = "" }: Place): string {
  return Buffer.from(JSON.stringify([account, after, last])).toString("base64url");
}

function readCursor(cursor: string): Place | null {
  try {
    const place: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (!Array.isArray(place) || place.length !== 3 || !place.every((part) => typeof part === "string") || !place[0]) return null;
    const [account, after, last] = place as string[];
    return { account, ...(after ? { after } : {}), ...(last ? { last } : {}) };
  } catch {
    return null;
  }
}

const listPosts = defineTool({
  name: "list_posts",
  title: "Posts and their automations",
  description: [
    "The posts and reels of a connected Instagram account, newest first, and which automations answer the comments on each. Use it to find the postId that create_comment_automation, update_automation and copy_automation_to_posts ask for, and to see which posts have no automation yet.",
    "Each post comes with postId, kind (reel, video, carousel, post), the start of its caption, postLink, publishedAt and `automations`: the ones that were set up for this post, switched on or not. `onEveryPost` lists automations that answer on all posts of the account, `waitingForNextPost` those that will take the next post that is published.",
    "To give each other reel the automation that one reel has: call this with onlyReels and onlyWithoutAutomation, then copy_automation_to_posts.",
    "`more` says that there may be older posts: call again with the `cursor` and otherwise the same input. A call can end before it has found as many as `limit`; `lookedAt` is how many posts it went through.",
  ].join("\n"),
  access: "read",
  openWorld: true,
  input: {
    instagramAccountId: z.string().optional().describe("The Instagram account, from whoami. Can be left out when only one is connected."),
    onlyReels: z.boolean().optional().describe("true: reels only. Left out: every kind of post."),
    onlyWithoutAutomation: z.boolean().optional().describe("true: only posts that have no automation of their own, neither switched on nor off. Automations that answer on every post do not count."),
    limit: z.number().int().min(1).max(100).optional().describe("How many posts to return, 1 to 100. 25 when left out."),
    cursor: z.string().max(2_000).optional().describe("The `cursor` of the answer before, to go on with older posts. Leave out to start with the newest."),
  },
  async run({ instagramAccountId, onlyReels, onlyWithoutAutomation, limit = 25, cursor }, { call }) {
    const from: Place | null = cursor === undefined ? {} : readCursor(cursor);
    if (!from || (from.account && instagramAccountId && from.account !== instagramAccountId)) {
      return refuse("invalid_cursor", "This cursor does not belong to this list. Call again without it to start with the newest posts.");
    }
    const [chosen, saved] = await Promise.all([chooseAccount(call, from.account ?? instagramAccountId), listAutomations(call)]);
    if ("refused" in chosen) return chosen.refused;
    if ("refused" in saved) return saved.refused;
    const { account } = chosen;
    const answering = answeringOn(account, saved.automations);

    const posts: Fields[] = [];
    let lookedAt = 0;
    let characters = 0;
    let stopped: string | undefined;
    let place: Place | undefined = from;
    const started = Date.now();
    for (let pages = 0; place && posts.length < limit && characters < MAX_CHARACTERS; pages += 1) {
      if (pages === MAX_PAGES || Date.now() - started > MAX_MS) {
        stopped = `Stopped after ${lookedAt} posts: one call looks at no more. Call again with the cursor for older ones.`;
        break;
      }
      const page = await readPage(call, account.instagramAccountId, place.after);
      if ("failed" in page) {
        if (pages === 0) return fromRoute(page.failed);
        const said = isRecord(page.failed.body) && typeof page.failed.body.error === "string" ? page.failed.body.error : "Instagram did not send more posts.";
        stopped = `Stopped after ${lookedAt} posts: ${said}`;
        break;
      }
      // Posts published since the last call push the others down, some onto
      // the next page. When the mark is gone the page is shown again: a post
      // seen twice is better than one that is missed.
      const last: string | undefined = place.last;
      let index: number = page.posts.findIndex((post) => post.id === last) + 1;
      for (; index < page.posts.length && posts.length < limit && characters < MAX_CHARACTERS; index += 1) {
        const post = page.posts[index]!;
        const own = answering.byPost.get(post.id) ?? [];
        lookedAt += 1;
        if ((onlyReels && kindOf(post) !== "reel") || (onlyWithoutAutomation && own.length > 0)) continue;
        const row = { ...describePost(post), automations: own.map(briefly) };
        characters += JSON.stringify(row).length;
        posts.push(row);
      }
      place = index < page.posts.length
        ? { ...(place.after ? { after: place.after } : {}), last: page.posts[index - 1]!.id }
        : page.next ? { after: page.next } : undefined;
    }

    const message = stopped ?? (posts.length === 0 && !place ? (cursor ? "There are no older ones." : "There are no such posts.") : undefined);
    return answer({
      account,
      ...(message ? { message } : {}),
      lookedAt,
      more: Boolean(place),
      ...(place ? { cursor: writeCursor({ ...place, account: account.instagramAccountId }) } : {}),
      posts,
      onEveryPost: answering.everyPost.slice(0, MAX_NAMED).map(briefly),
      waitingForNextPost: answering.nextPost.slice(0, MAX_NAMED).map(briefly),
    });
  },
});

export const POST_TOOLS: readonly WorkspaceToolSpec[] = [listPosts];
