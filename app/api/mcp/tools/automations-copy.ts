import { z } from "zod";

import { cutText } from "@/src/lib/automation/cut-text";
import type { FlowDefinition, MediaSnapshot } from "@/src/lib/automation/types";
import { formatDateParts } from "@/src/lib/format-date";
import { logger } from "@/src/lib/logger";
import type { AutomationRecord } from "@/src/lib/repository";

import { answer, defineTool, refuse, type Fields } from "../tool";
import { changeDefinition, linksOf, sameAddress } from "./automations-change";
import { FIELDS, optional } from "./automations-fields";
import { answersOn, checkDefinition, createOnce, isOver, linkIn, NO_SUCH_AUTOMATION, sameContent, whyNot, withoutPosts, type Made } from "./automations-save";
import { turnFor } from "./automations-turn";
import { answeringOn, briefly, captionStart, chooseAccount, findPosts, kindOf, listAutomations, onAccount } from "./posts-lookup";

const MOST_POSTS = 100;
/** One takes 1 to 2 seconds, and a request is cut after 100: the rest is for the next call. */
const PER_CALL = 25;
const START_NONE_AFTER_MS = 60_000;
/** The next post would be refused for the same reason. */
const FOR_ALL = new Set(["limit_reached", "entitlement_required", "account_over_limit", "unauthorized"]);
const GIVE_UP_AFTER = 3;
/** Faults of the moment; any other refusal would come again. */
const PASSING = new Set(["failed", "unclear"]);

const LONGEST_NAME = 120;
const LABEL_CHARACTERS = 40;
const SHOWN_PROBLEMS = 10;
const SHOWN_WARNINGS = 10;
const SHOWN_THERE = 2;
/** What the skipped posts have already is told for so many characters, then only the reason: an answer that is cut off would lose what is left. */
const SKIPPED_CHARACTERS = 20_000;

const count = (number: number, one: string, many: string) => `${number} ${number === 1 ? one : many}`;

/** What tells a post from the others in a list: the start of its caption, or its kind and day. */
function labelOf(post: MediaSnapshot): string {
  return captionStart(post.caption, LABEL_CHARACTERS)
    || `${kindOf(post)} of ${formatDateParts(post.timestamp, { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" })}`;
}

/** The original's name without what names its own post, when it is a copy itself. */
function nameWithoutPost({ name, definition }: AutomationRecord): string {
  for (const post of definition.version === 2 ? definition.trigger.mediaSnapshots : []) {
    const end = `: ${labelOf(post)}`;
    const at = name.lastIndexOf(end);
    if (at > 0 && /^(?: \(\d+\))?$/.test(name.slice(at + end.length))) return name.slice(0, at);
  }
  return name;
}

/** "Winter guide: Five looks for the cold", and "(2)" behind it when there is one like that. */
function nameFor(original: AutomationRecord, post: MediaSnapshot, taken: Set<string>): string {
  const name = nameWithoutPost(original);
  for (let number = 1; ; number += 1) {
    const end = `: ${labelOf(post)}${number > 1 ? ` (${number})` : ""}`;
    const full = `${cutText(name, LONGEST_NAME - end.length).trimEnd()}${end}`;
    if (!taken.has(full)) return full;
  }
}

function whyNotCopied({ provider, definition }: AutomationRecord): string | null {
  if (provider === "FACEBOOK") return "It answers on a Facebook Page, and Linkar has no list of a Page's posts. Make another one with create_automation.";
  return definition.trigger.type === "comment" ? null : "It answers messages, not comments, so there is no post it belongs to. One is enough for the whole account.";
}

/** What became of the new ones, as one sentence. */
function madeInWords(number: number, name: string, status: "DRAFT" | "ACTIVE", startsAt: string | null | undefined): string {
  const one = number === 1;
  const later = startsAt && Date.parse(startsAt) > Date.now();
  return `Made ${count(number, "copy", "copies")} of “${name}”, ${status === "DRAFT"
    ? `${one ? "as a draft" : "as drafts"}, so switched off.`
    : `switched on: ${one ? "it" : "they"} ${later ? `${one ? "begins" : "begin"} to answer real people at ${startsAt}` : `${one ? "answers" : "answer"} real people from now on`}.`}`;
}

type Plan = { post: MediaSnapshot; name: string; priority: number; definition: FlowDefinition; sameLink: boolean };

const EXAMPLE = {
  automationId: "automation_5f0c1c2e-3b1f-4f3c-9d57-0a4f5f8b6a11",
  posts: [
    { postId: "17900000000000002", link: "https://example.com/blue" },
    { postId: "17900000000000003", link: "https://example.com/red", keywords: ["red"], linkMessage: "Here is the red one." },
  ],
};

export const copyAutomationToPosts = defineTool({
  name: "copy_automation_to_posts",
  title: "Same automation for other posts",
  description: [
    "Gives other posts and reels the automation that one of them has. Each post gets a new automation of its own, like the original except for what you name for that post, such as its link.",
    "How to do it: list_posts with onlyReels and onlyWithoutAutomation shows the reels that have none yet. Ask the user which link belongs to which one, then send all of them in one call. When all posts send the same link, one automation is enough: add the posts to it with update_automation.",
    "The copies are drafts, so switched off, unless status is ACTIVE: show them to the user, and switch them on with set_automation_status when they agree.",
    `Nothing is made twice: a post that has an automation of its own is skipped, and \`skipped\` names it. One call makes at most ${PER_CALL}; the posts in \`left\` get theirs when you send the same call again. Do that too after a call that broke off.`,
    "When a post is not one of the account's or a text cannot be saved, nothing is made and the answer says which.",
    `Example: ${JSON.stringify(EXAMPLE)}`,
  ].join("\n"),
  access: "write",
  destructive: true,
  openWorld: true,
  input: {
    automationId: z.string().min(1).max(200).describe("The original: an automationId from list_posts or list_automations. It has to answer comments on Instagram; it stays as it is."),
    posts: z.array(z.object({
      postId: z.string().min(1).describe("The post or reel, from list_posts."),
      link: optional(FIELDS.link, "The original's when left out."),
      keywords: optional(FIELDS.keywords, "The original's when left out."),
      name: optional(FIELDS.name, "Made from the original's name and the caption when left out."),
      openingMessage: optional(FIELDS.openingMessage, "The original's when left out."),
      openingButtonText: optional(FIELDS.openingButtonText, "The original's when left out."),
      linkMessage: optional(FIELDS.linkMessage, "The original's when left out."),
      linkButtonText: optional(FIELDS.linkButtonText, "The original's when left out."),
      publicReplies: optional(FIELDS.publicReplies, "The original's when left out."),
    }).strict()).min(1).max(MOST_POSTS).describe(`The posts that get one, 1 to ${MOST_POSTS}, each with what is different there.`),
    status: z.enum(["DRAFT", "ACTIVE"]).optional().describe("DRAFT, also when left out: switched off, so that the user can look at them first. ACTIVE: they answer real people at once."),
    startsAt: optional(FIELDS.startsAt.nullable(), "For all copies. The original's when left out, null for at once.", FIELDS.startsAt),
    endsAt: optional(FIELDS.endsAt.nullable(), "For all copies. The original's when left out, null for no end.", FIELDS.endsAt),
    evenIfPostHasOne: z.boolean().optional().describe("true: also for posts that have another automation of their own already. Of two that fit a comment only one answers, as a rule the copy. Ask the user first."),
    instagramAccountId: z.string().optional().describe("The Instagram account the posts are on, from whoami. The original's when left out."),
  },
  async run({ automationId, posts, status = "DRAFT", startsAt, endsAt, evenIfPostHasOne = false, instagramAccountId }, { key, call }) {
    const startedAt = Date.now();
    const asked = posts.map(({ postId }) => postId);
    const twice = [...new Set(asked.filter((postId, index) => asked.indexOf(postId) !== index))];
    if (twice.length > 0) return refuse("same_post_twice", "Nothing was made: some posts are in the list more than once. Name each one once.", { postIds: twice });

    const saved = await listAutomations(call);
    if ("refused" in saved) return saved.refused;
    const original = saved.automations.find(({ id }) => id === automationId);
    if (!original) return refuse("not_found", NO_SUCH_AUTOMATION);
    const cannot = whyNotCopied(original);
    if (cannot) return refuse("cannot_copy", `Nothing was made. ${cannot}`);
    const end = endsAt === undefined ? original.definition.schedule?.endsAt : endsAt;
    if (isOver(end)) return refuse("time_is_over", `Nothing was made: the copies would answer nobody, because ${endsAt ? "this endsAt" : "the original's end"}, ${end}, is over. Give another endsAt, or null for no end.`);

    const chosen = await chooseAccount(call, instagramAccountId ?? original.instagramAccountId);
    if ("refused" in chosen) return chosen.refused;
    const { account } = chosen;
    const found = await findPosts(call, account, asked);
    if ("refused" in found) return found.refused;

    // First every copy is thought through, so that a mistake in the last one does not leave the others half done.
    const others = onAccount(account, saved.automations);
    const { byPost } = answeringOn(account, others);
    const names = new Set(saved.automations.map(({ name }) => name));
    const originalLinks = linksOf(original.definition);
    const warnings = new Set<string>();
    const plans: Plan[] = [];
    const skipped: Fields[] = [];
    let skippedCharacters = 0;
    const wrong: Fields[] = [];
    for (const { postId, name, ...own } of posts) {
      const post = found.posts.get(postId)!;
      const changed = changeDefinition(original.definition, { startsAt, endsAt, ...own, posts: [post] });
      const checked = "problems" in changed
        ? { problem: changed.problems.map(({ field, message }) => `${field}: ${message}`).join(" ") }
        : checkDefinition(changed.definition);
      const there = byPost.get(postId) ?? [];
      const same = "valid" in checked && there.some(({ definition }) => sameContent(definition, checked.valid));
      if (there.length > 0 && (same || !evenIfPostHasOne)) {
        const link = linkIn(there[0]!.definition);
        const because = there.some(({ id }) => id === original.id) ? "is_the_original" : same ? "has_this_already" : "has_another";
        const inFull = { postId, because, automations: there.slice(0, SHOWN_THERE).map(briefly), ...(link ? { link } : {}) };
        skippedCharacters += JSON.stringify(inFull).length;
        skipped.push(skippedCharacters <= SKIPPED_CHARACTERS ? inFull : { postId, because });
      } else if ("problem" in checked) {
        wrong.push({ postId, message: checked.problem });
      } else {
        const turn = turnFor({ definition: checked.valid, priority: original.priority }, others);
        const called = name ?? nameFor(original, post, names);
        names.add(called);
        if (turn.note) warnings.add(turn.note);
        if ("notes" in changed) changed.notes.forEach((note) => warnings.add(note));
        plans.push({
          post, name: called, priority: turn.priority, definition: checked.valid,
          sameLink: own.link === undefined && linksOf(checked.valid).some((link) => originalLinks.some((one) => sameAddress(one, link))),
        });
      }
    }
    if (wrong.length > 0) {
      return refuse("cannot_copy", `Nothing was made: ${count(wrong.length, "copy", "copies")} could not be saved like this. Correct that and send the call again.`, {
        posts: wrong.slice(0, SHOWN_PROBLEMS), ...(wrong.length > SHOWN_PROBLEMS ? { morePosts: wrong.length - SHOWN_PROBLEMS } : {}),
      });
    }

    const made: Fields[] = [];
    const failed: { postId: string; because: string; message: string }[] = [];
    let stopped: { because: string; message: string } | undefined;
    let next = 0;
    // One after the other: each one counts against the plan.
    for (let inARow = 0; next < plans.length; next += 1) {
      if (next === PER_CALL || Date.now() - startedAt > START_NONE_AFTER_MS) {
        stopped = { because: "call_again", message: "That is as much as one call does." };
        break;
      }
      const { post, name, priority, definition, sameLink } = plans[next]!;
      const said = await createOnce(call, {
        // Without the texts: a second try in other words must not make a second one either.
        what: ["copy", original.id, post.id, ...(evenIfPostHasOne ? [withoutPosts(definition)] : [])],
        body: { provider: "INSTAGRAM", instagramAccountId: account.instagramAccountId, name, status, priority, definition },
        fits: (record) => record.instagramAccountId === account.instagramAccountId && answersOn(record, [post.id]),
      }).then((result): Made | ReturnType<typeof whyNot> => ("failed" in result ? whyNot(result.failed) : result), (error: unknown) => {
        // The ones before it are made, and the answer has to say so.
        logger.error("Could not copy an automation for a workspace key", { keyId: key.keyId, workspaceId: key.workspaceId, automationId, error: error instanceof Error ? error.message : String(error) });
        return { because: "unclear", message: "Something went wrong in Linkar. The same call again makes it if it was not made." };
      });
      if ("record" in said) {
        const link = linkIn(said.record.definition);
        made.push({ postId: post.id, postLink: post.permalink, ...briefly(said.record), ...(link ? { link } : {}), ...(sameLink && !said.earlier ? { sameLinkAsOriginal: true } : {}), ...(said.earlier ? { madeEarlier: true } : {}) });
        inARow = 0;
        continue;
      }
      if (FOR_ALL.has(said.because)) {
        stopped = said;
        break;
      }
      failed.push({ postId: post.id, ...said });
      inARow += 1;
      if (inARow === GIVE_UP_AFTER) {
        next += 1;
        stopped = { because: "too_many_failed", message: `Stopped after ${GIVE_UP_AFTER} failures in a row.` };
        break;
      }
    }

    const left = plans.slice(next).map(({ post }) => post.id);
    const earlier = made.filter(({ madeEarlier }) => madeEarlier).length;
    const fresh = made.length - earlier;
    const off = made.some((one) => one.status !== "ACTIVE");
    const withSameLink = made.filter(({ sameLinkAsOriginal }) => sameLinkAsOriginal).length;
    if (withSameLink > 0) warnings.add(`${count(withSameLink, "copy sends", "copies send")} the same link as the original, because the call named no other one for ${withSameLink === 1 ? "that post" : "those posts"}: sameLinkAsOriginal in \`made\`. Tell the user.`);
    const again = left.length > 0 || failed.some(({ because }) => PASSING.has(because));
    const whatNow = [
      off && "Show the copies to the user and, when they agree, switch them on with set_automation_status.",
      again && (stopped && FOR_ALL.has(stopped.because)
        ? "Tell the user what is in the way. Once it is solved, the same call goes on with the posts that are left."
        : "Send the same call again for the rest: what is done is skipped."),
      skipped.some(({ because }) => because === "has_another") && "To change what is there already, use update_automation. A second automation next to it needs evenIfPostHasOne, and only if the user wants that.",
    ].filter(Boolean).join(" ");
    const body = {
      message: [
        fresh > 0 ? madeInWords(fresh, original.name, status, startsAt === undefined ? original.definition.schedule?.startsAt : startsAt) : "No copy was made.",
        earlier > 0 && `${count(earlier, "was", "were")} there already, made by the same call before.`,
        skipped.length > 0 && `${count(skipped.length, "post was", "posts were")} skipped, because an automation answers there already.`,
        failed.length > 0 && `${count(failed.length, "post", "posts")} got none; \`failed\` says why.`,
        stopped?.message,
        left.length > 0 && `${count(left.length, "post is", "posts are")} left.`,
      ].filter(Boolean).join(" "),
      ...(whatNow ? { next: whatNow } : {}),
      account,
      made,
      ...(skipped.length > 0 ? { skipped } : {}),
      ...(failed.length > 0 ? { failed } : {}),
      ...(left.length > 0 ? { left } : {}),
      ...(warnings.size > 0 ? { warnings: [...warnings].slice(-SHOWN_WARNINGS) } : {}),
    };
    if (made.length > 0 || (failed.length === 0 && !stopped)) return answer(body);
    return { ...answer({ error: stopped?.because ?? "not_made", ...body }), isError: true };
  },
});
