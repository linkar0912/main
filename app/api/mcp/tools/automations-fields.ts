import { z } from "zod";

import { MAX_KEYWORDS, MAX_MEDIA_IDS } from "@/src/lib/automation/definition";
import type { MediaSnapshot } from "@/src/lib/automation/types";

import type { AutomationChange } from "./automations-change";

// The words for the parts of an automation, the same in every tool. How long
// a text may be and what a link may look like is checked by the routes, as for
// the builder; here it is only said, so that it is right the first time.

/** Without a time zone it would be read in the server's. */
const moment = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/, "Give the date, the time and the time zone, such as 2026-12-24T09:00:00+05:30");
const EXAMPLE_MOMENT = "with the time zone, such as 2026-12-24T09:00:00+05:30.";

export const FIELDS = {
  automationId: z.string().min(1).max(200).describe("The automation: an automationId from list_automations or list_posts."),
  name: z.string().min(1).max(120).describe("What it is called in the user's own list. People on Instagram never see it."),
  posts: z.union([z.enum(["every_post", "next_post"]), z.array(z.string().min(1)).min(1).max(MAX_MEDIA_IDS)])
    .describe(`Where it answers comments: a list of 1 to ${MAX_MEDIA_IDS} postIds from list_posts, "every_post" for all posts of the account, also those still to come, or "next_post" for the next one that goes online once it is switched on.`),
  keywords: z.array(z.string()).max(MAX_KEYWORDS)
    .describe("The words that start it. A comment fits when it has one of them as a whole word or phrase; capitals and accents make no difference. An empty list answers every comment."),
  publicReplies: z.array(z.string()).max(5).describe("Answers under the comment, for everybody to see: up to 5, used in turn. An empty list for none."),
  openingMessage: z.string().describe("The first private message. It has a button, and only a tap on that brings the link, so say what they get. Up to 640 characters. {username} becomes their name."),
  openingButtonText: z.string().describe("The button under the first message, up to 20 characters."),
  linkMessage: z.string().describe("The message that brings the link, sent after the tap. Up to 640 characters."),
  link: z.string().describe("The address people get, on a button under that message. It starts with https://. Short links such as bit.ly are refused."),
  linkButtonText: z.string().describe("The button with the link, up to 20 characters."),
  followCheck: z.object({
    message: z.string().describe("What people read who do not follow the account. Up to 640 characters."),
    buttonText: z.string().optional().describe('The button they tap once they follow, up to 20 characters. "I followed" when left out.'),
  }).strict().describe("Gives the link only to people who follow the account. Meta's spam rules do not allow that, and Instagram can limit or ban the account for it: tell the user before you set it. Asking for a follow in linkMessage is safer."),
  onePerPerson: z.boolean().describe("true: each person gets it once. false: every comment that fits is answered."),
  dailyLimit: z.number().int().min(1).max(1_000).describe("The most people it starts with in a day."),
  startsAt: moment.describe(`When it begins to answer, ${EXAMPLE_MOMENT}`),
  endsAt: moment.describe(`When it stops answering, ${EXAMPLE_MOMENT}`),
  priority: z.number().int().min(-100).max(100).describe("Who goes first when several automations fit a comment: only the one with the highest number answers."),
} as const;

/** The same field, for a tool that can do without it; `note` says what happens then. */
export function optional<Field extends z.ZodType>(field: Field, note?: string, describedBy: z.ZodType = field) {
  return field.optional().describe([describedBy.description, note].filter(Boolean).join(" "));
}

/** The same field, where null takes away what is there. */
export function removable<Field extends z.ZodType>(field: Field, note: string) {
  return optional(field.nullable(), note, field);
}

/** Where it answers, as the change takes it: the posts with what Linkar has to know about them. */
export function placesFor(posts: "every_post" | "next_post" | string[], known: ReadonlyMap<string, MediaSnapshot>): AutomationChange["posts"] {
  return typeof posts === "string" ? posts : [...new Set(posts)].map((postId) => known.get(postId)!);
}
