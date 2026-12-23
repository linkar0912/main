import { z } from "zod";

import * as automationRoute from "@/app/api/automations/[id]/route";
import type { McpToolResult } from "@/src/lib/admin/mcp/protocol";
import { isNextPostCampaign } from "@/src/lib/automation/next-post";
import { pickedPosts } from "@/src/lib/automation/picked-posts";
import type { MediaSnapshot } from "@/src/lib/automation/types";
import type { AutomationRecord } from "@/src/lib/repository";

import { answer, defineTool, fromRoute, isRecord, refuse, type Fields, type WorkspaceToolSpec } from "../tool";
import { BLANK_CAMPAIGN, changeDefinition } from "./automations-change";
import { copyAutomationToPosts } from "./automations-copy";
import { FIELDS, optional, placesFor, removable } from "./automations-fields";
import { answersOn, cannotChange, checkDefinition, createOnce, inShort, NO_SUCH_AUTOMATION, notSaved, whetherItAnswers, withoutPosts } from "./automations-save";
import { turnFor } from "./automations-turn";
import { chooseAccount, findPosts, listAutomations, onAccount, reachOf, type Account, type Call } from "./posts-lookup";

const STATUS = z.enum(["DRAFT", "ACTIVE"]).optional().describe("DRAFT, also when left out: switched off, so that the user can look at it first. ACTIVE: it answers real people at once.");
const PRIORITY = optional(FIELDS.priority, "Leave it out: then one for certain posts goes before one for every post.");
const ACCOUNT = z.string().optional().describe("The Instagram account, from whoami. Can be left out when only one is connected.");

type New = {
  name: string;
  definition: unknown;
  priority?: number;
  status?: "DRAFT" | "ACTIVE";
  runsOn: { account: Account } | { facebookPageId: string };
  /** The workspace's automations, among which the new one gets its turn. */
  automations: AutomationRecord[];
  notes?: string[];
};

/** Makes a new one, and shows it as it was saved. */
async function make(call: Call, { name, definition, priority, status = "DRAFT", runsOn, automations, notes = [] }: New): Promise<McpToolResult> {
  const account = "account" in runsOn ? runsOn.account : undefined;
  const pageId = "facebookPageId" in runsOn ? runsOn.facebookPageId : undefined;
  const checked = checkDefinition(definition, account ? "INSTAGRAM" : "FACEBOOK");
  if ("problem" in checked) return refuse("invalid_definition", `Nothing was made. ${checked.problem}`);
  const { valid } = checked;
  const reach = reachOf({ definition: valid });
  const turn = account && priority === undefined
    ? turnFor({ definition: valid, priority: 0 }, onAccount(account, automations))
    : { priority: priority ?? 0 };

  const made = await createOnce(call, {
    // Without what may differ when the same is asked for again: name, status, priority, captions.
    what: ["create", account?.instagramAccountId ?? pageId, Array.isArray(reach) ? [...reach].sort() : reach, withoutPosts(valid)],
    body: {
      name, status, priority: turn.priority, definition: valid,
      ...(account ? { provider: "INSTAGRAM", instagramAccountId: account.instagramAccountId } : { provider: "FACEBOOK", facebookPageId: pageId }),
    },
    fits: (record) => record.instagramAccountId === account?.instagramAccountId && record.facebookPageId === pageId && answersOn(record, reach),
  });
  if ("failed" in made) return notSaved(made.failed);
  const { record, earlier } = made;
  const warnings = [...notes, ...("note" in turn && turn.note && !earlier ? [turn.note] : [])];
  return answer({
    message: `${earlier ? "This automation exists already: the same call made it before, so no second one was made. Below is how it is now." : "Made."} ${whetherItAnswers(record)}`,
    ...(account ? { account } : { facebookPageId: pageId }),
    automation: inShort(record),
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}

const COMMENT_EXAMPLE = {
  name: "Winter guide", posts: ["17900000000000001"], keywords: ["guide"], publicReplies: ["Sent it to your messages!"],
  openingMessage: "Hi {username}, thanks for asking! Tap the button and the guide comes right here.", openingButtonText: "Send the guide",
  linkMessage: "Here is your guide.", link: "https://example.com/guide", linkButtonText: "Open the guide",
};

const createCommentAutomation = defineTool({
  name: "create_comment_automation",
  title: "New automation for comments",
  description: [
    "Makes an automation for comments on Instagram: somebody comments a word on a post or reel, gets a private message with a button, and after a tap on it the message with the link. An answer under the comment is optional.",
    "It is made as a draft, so switched off: show the user what it says and where, and switch it on with set_automation_status when they agree. With status ACTIVE it answers real people from the next comment on.",
    "postIds come from list_posts. Posts that send the same link can share one automation. When each post has a link of its own, make the first one here and give it to the others with copy_automation_to_posts.",
    "The answer shows the automation as it was saved, with its automationId. The same call again makes no second one. For direct messages, stories and Facebook Pages there is create_automation.",
    `Example: ${JSON.stringify(COMMENT_EXAMPLE)}`,
  ].join("\n"),
  access: "write",
  destructive: true,
  openWorld: true,
  input: {
    name: FIELDS.name,
    posts: FIELDS.posts,
    keywords: FIELDS.keywords,
    publicReplies: optional(FIELDS.publicReplies, "None when left out."),
    openingMessage: FIELDS.openingMessage,
    openingButtonText: optional(FIELDS.openingButtonText, '"Get it" when left out.'),
    linkMessage: FIELDS.linkMessage,
    link: FIELDS.link,
    linkButtonText: optional(FIELDS.linkButtonText, '"Open link" when left out.'),
    followCheck: optional(FIELDS.followCheck),
    onePerPerson: optional(FIELDS.onePerPerson, "true when left out."),
    dailyLimit: optional(FIELDS.dailyLimit, "No limit when left out."),
    startsAt: optional(FIELDS.startsAt, "At once when left out."),
    endsAt: optional(FIELDS.endsAt, "No end when left out."),
    priority: PRIORITY,
    status: STATUS,
    instagramAccountId: ACCOUNT,
  },
  async run({ instagramAccountId, name, status, priority, posts, ...fields }, { call }) {
    const chosen = await chooseAccount(call, instagramAccountId);
    if ("refused" in chosen) return chosen.refused;
    const { account } = chosen;
    const [found, saved] = await Promise.all([
      Array.isArray(posts) ? findPosts(call, account, posts) : { posts: new Map<string, MediaSnapshot>() },
      listAutomations(call),
    ]);
    if ("refused" in found) return found.refused;
    if ("refused" in saved) return saved.refused;
    const result = changeDefinition(BLANK_CAMPAIGN, { ...fields, posts: placesFor(posts, found.posts) });
    if ("problems" in result) return cannotChange(result.problems);
    return make(call, { name, status, priority, definition: result.definition, notes: result.notes, runsOn: { account }, automations: saved.automations });
  },
});

const strings = (value: unknown) => (Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : []);

/** The posts a definition names, in its trigger and in its checks. */
function postIdsIn({ trigger, conditions }: Fields): string[] {
  return [...new Set([
    ...(isRecord(trigger) && trigger.type === "comment" ? strings(trigger.mediaIds) : []),
    ...(Array.isArray(conditions) ? conditions.flatMap((one) => (isRecord(one) && one.type === "media_is" ? strings(one.mediaIds) : [])) : []),
  ])];
}

/**
 * A definition written by hand: lists that say "none" may be left out, and
 * what Linkar has to know about each post is added. What is left out is only
 * ever read as nothing; everything else that is missing is refused.
 */
function completed(definition: Fields, posts: ReadonlyMap<string, MediaSnapshot>): Fields {
  const { trigger } = definition;
  if (!isRecord(trigger)) return definition;
  const lists = { ...("match" in trigger ? { keywords: [] } : {}), ...(trigger.type === "comment" ? { mediaIds: [] } : {}) };
  if (definition.version !== 2) return { conditions: [], ...definition, trigger: { ...lists, ...trigger } };
  const mediaSnapshots = [...new Set(strings(trigger.mediaIds))].flatMap((postId) => posts.get(postId) ?? []);
  return { publicReplies: [], followGate: { required: false }, ...definition, trigger: { ...lists, ...trigger, mediaSnapshots } };
}

const DEFINITION_EXAMPLE = {
  version: 1,
  trigger: { type: "message", match: "keyword", keywords: ["price", "cost"] },
  conditions: [],
  actions: [{ type: "send_button", text: "Here are our prices, {username}.", buttonLabel: "See prices", url: "https://example.com/prices" }],
};
const DEFINITION = z.record(z.string(), z.unknown());

const createAutomation = defineTool({
  name: "create_automation",
  title: "New automation from a definition",
  description: [
    "Makes an automation from a complete definition, for what create_comment_automation cannot do: answering direct messages, story replies, story mentions or somebody's first message, sending reminders, asking for an email address, and comments on a Facebook Page.",
    "Read get_automation_format first: it explains every field with its limits and has complete examples. This is one for a direct message with a keyword:",
    `Example: ${JSON.stringify(DEFINITION_EXAMPLE)}`,
    "Of posts, only the postIds from list_posts are needed. It is made as a draft, so switched off: show it to the user, and switch it on with set_automation_status when they agree. With status ACTIVE it answers real people at once.",
    "The answer shows the automation as it was saved, with its automationId. The same call again makes no second one.",
  ].join("\n"),
  access: "write",
  destructive: true,
  openWorld: true,
  input: {
    name: FIELDS.name,
    definition: DEFINITION.describe("What starts it and what it sends, in the format of get_automation_format."),
    priority: PRIORITY,
    status: STATUS,
    instagramAccountId: ACCOUNT,
    facebookPageId: z.string().optional().describe("Only for comments on a Facebook Page: the Page, from whoami."),
  },
  async run({ name, definition, priority, status, instagramAccountId, facebookPageId }, { call }) {
    const rest = { name, priority, status };
    if (facebookPageId !== undefined) {
      if (instagramAccountId !== undefined) return refuse("either_or", "Nothing was made. An automation runs on one of the two: give the instagramAccountId or the facebookPageId.");
      return make(call, { ...rest, definition: completed(definition, new Map()), runsOn: { facebookPageId }, automations: [] });
    }
    const chosen = await chooseAccount(call, instagramAccountId);
    if ("refused" in chosen) return chosen.refused;
    const { account } = chosen;
    const [found, saved] = await Promise.all([findPosts(call, account, postIdsIn(definition)), listAutomations(call)]);
    if ("refused" in found) return found.refused;
    if ("refused" in saved) return saved.refused;
    return make(call, { ...rest, definition: completed(definition, found.posts), runsOn: { account }, automations: saved.automations });
  },
});

/** Several calls at once, each with its own change, all find room to be saved one after the other. */
const MAX_TRIES = 8;

/** The posts an automation already has with their details, and these besides. */
async function postsFor(call: Call, automation: AutomationRecord, postIds: string[]): Promise<Awaited<ReturnType<typeof findPosts>>> {
  const { definition } = automation;
  const known = new Map(definition.version === 2 ? definition.trigger.mediaSnapshots.map((post) => [post.id, post]) : []);
  const others = postIds.filter((postId) => !known.has(postId));
  if (others.length === 0) return { posts: known };
  if (automation.provider === "FACEBOOK") {
    return { refused: refuse("unknown_posts", "Nothing was saved. Linkar has no list of a Facebook Page's posts. Read the automation with get_automation and send the whole definition, with the ids in trigger.mediaIds.") };
  }
  const chosen = await chooseAccount(call, automation.instagramAccountId);
  if ("refused" in chosen) {
    // Saved before accounts were chosen, it answers on all of them: nobody can say whose posts are meant.
    return automation.instagramAccountId ? chosen : { refused: refuse("no_account", "Nothing was saved: this automation has no Instagram account of its own yet. The user can choose one in Linkar, where the automation is edited.") };
  }
  const found = await findPosts(call, chosen.account, others);
  return "refused" in found ? found : { posts: new Map([...known, ...found.posts]) };
}

function changedMeanwhile(automation: AutomationRecord): McpToolResult {
  return { ...answer({
    error: "changed_meanwhile",
    message: "Nothing was saved: the automation was changed since you read it. Look at it with get_automation, and make the change in what is there now.",
    automation: inShort(automation),
  }), isError: true };
}

const updateAutomation = defineTool({
  name: "update_automation",
  title: "Change an automation",
  description: [
    "Changes an automation. Name only what should be different: everything else stays as it is, also what somebody else is changing at the same moment. null takes away linkButtonText, followCheck, dailyLimit, startsAt or endsAt.",
    "While it is switched on, a change answers real people at once: tell the user first what will be different. How it was before is kept, see list_automation_versions and restore_automation_version.",
    "The single fields are those of create_comment_automation. Most of them fit older and other automations too; one that does not is refused with the reason, and nothing is saved.",
    "For everything else, such as reminders, questions or several messages: read the automation with get_automation, change its `definition`, and send all of it together with the `revision` you read.",
    "To give other posts an automation of their own, use copy_automation_to_posts; to switch several on or off, set_automation_status.",
  ].join("\n"),
  access: "write",
  destructive: true,
  openWorld: true,
  input: {
    automationId: FIELDS.automationId,
    name: optional(FIELDS.name),
    posts: optional(FIELDS.posts, "The list replaces the present one, so name all posts that should have it. Given again, \"next_post\" lets go of the post it has found and waits for a new one."),
    keywords: optional(FIELDS.keywords, "The list replaces the present one."),
    publicReplies: optional(FIELDS.publicReplies, "The list replaces the present one."),
    openingMessage: optional(FIELDS.openingMessage),
    openingButtonText: optional(FIELDS.openingButtonText),
    linkMessage: optional(FIELDS.linkMessage),
    link: optional(FIELDS.link, "Where the old one stands in the texts, it is replaced too."),
    linkButtonText: removable(FIELDS.linkButtonText, 'null: "Open link".'),
    followCheck: removable(FIELDS.followCheck, "null switches it off."),
    onePerPerson: optional(FIELDS.onePerPerson),
    dailyLimit: removable(FIELDS.dailyLimit, "null: no limit."),
    startsAt: removable(FIELDS.startsAt, "null: at once."),
    endsAt: removable(FIELDS.endsAt, "null: no end."),
    priority: optional(FIELDS.priority),
    status: z.enum(["ACTIVE", "PAUSED"]).optional().describe("ACTIVE switches it on together with the change, PAUSED switches it off. Left out: it stays as it is."),
    definition: DEFINITION.optional().describe("The whole definition as get_automation shows it, with your changes. It replaces everything that starts it and that it sends. Needs `revision`; not together with single fields."),
    revision: z.number().int().min(1).optional().describe("The `revision` that get_automation showed. With it nothing is saved when the automation was changed since."),
  },
  async run({ automationId, name, priority, status, definition, revision, posts, ...single }, { call }) {
    const parts = posts !== undefined || Object.values(single).some((value) => value !== undefined);
    if (definition && parts) return refuse("either_or", "Nothing was saved. Give either single fields or the whole definition.");
    if (definition && revision === undefined) return refuse("revision_needed", "Nothing was saved. A whole definition replaces everything, so send the revision that get_automation showed with it.");
    if (!definition && !parts && name === undefined && priority === undefined && status === undefined) return refuse("nothing_to_change", "The call does not say what should be different.");

    const read = await call(automationRoute.GET, { method: "GET", route: "/api/automations/[id]", params: { id: automationId } });
    if (!read.ok) return read.status === 404 ? refuse("not_found", NO_SUCH_AUTOMATION) : fromRoute(read);
    let automation = (read.body as { data: AutomationRecord }).data;
    if (revision !== undefined && revision !== automation.version) return changedMeanwhile(automation);

    const onInstagram = automation.provider !== "FACEBOOK";
    // A post that is there already may be gone from Instagram by now; only version 2 has to know more of it than its id.
    const there = definition?.version === 1 ? pickedPosts(automation.definition) : [];
    const inDefinition = definition && onInstagram ? postIdsIn(definition).filter((postId) => !there.includes(postId)) : [];
    const asked = Array.isArray(posts) && reachOf(automation) ? posts : inDefinition;
    // Where it answers decides whose turn it is, unless the user did.
    const newPlace = posts !== undefined && priority === undefined && onInstagram && automation.instagramAccountId;
    const [found, saved] = await Promise.all([postsFor(call, automation, asked), newPlace ? listAutomations(call) : { automations: [] }]);
    if ("refused" in found) return found.refused;
    if ("refused" in saved) return saved.refused;

    for (let tries = 1; ; tries += 1) {
      const present = automation;
      const changed = definition ? { definition: completed(definition, found.posts), notes: [] }
        : parts ? changeDefinition(present.definition, { ...single, ...(posts === undefined ? {} : { posts: reachOf(present) ? placesFor(posts, found.posts) : [] }) }, present.provider)
          : undefined;
      if (changed && "problems" in changed) return cannotChange(changed.problems);
      const checked = changed && checkDefinition(changed.definition, present.provider);
      if (checked && "problem" in checked) return refuse("invalid_definition", `Nothing was saved. ${checked.problem}`);
      const turn = newPlace && checked
        ? turnFor({ definition: checked.valid, priority: present.priority }, onAccount({ instagramAccountId: newPlace }, saved.automations.filter(({ id }) => id !== present.id)))
        : { priority };
      const switched = status !== undefined && (present.status === "ACTIVE") !== (status === "ACTIVE");
      const patch = {
        ...(checked ? { definition: checked.valid } : {}),
        ...(name === undefined ? {} : { name }),
        ...(turn.priority === undefined || turn.priority === present.priority ? {} : { priority: turn.priority }),
        ...(switched ? { status } : {}),
        ...(posts === "next_post" && isNextPostCampaign(present.definition) && present.boundMediaId ? { waitForNextPost: true } : {}),
      };
      if (Object.keys(patch).length === 0) return answer({ message: `Nothing was changed: it is like that already. ${whetherItAnswers(present)}`, automation: inShort(present) });

      const result = await call(automationRoute.PATCH, {
        method: "PATCH", route: "/api/automations/[id]", params: { id: automationId }, body: { ...patch, expectedVersion: present.version },
      });
      if (result.ok) {
        const { data } = result.body as { data: AutomationRecord };
        const warnings = [...(changed?.notes ?? []), ...("note" in turn && turn.note ? [turn.note] : [])];
        return answer({ message: `Saved. ${whetherItAnswers(data)}`, automation: inShort(data), ...(warnings.length > 0 ? { warnings } : {}) });
      }
      if (result.status === 404) return refuse("not_found", NO_SUCH_AUTOMATION);
      if (!isRecord(result.body) || result.body.code !== "changed_meanwhile") return notSaved(result);
      // Somebody else saved in between: the same change once more, on top of theirs.
      automation = result.body.data as AutomationRecord;
      if (revision !== undefined || tries === MAX_TRIES) return changedMeanwhile(automation);
    }
  },
});

export const AUTOMATION_TOOLS: readonly WorkspaceToolSpec[] = [createCommentAutomation, copyAutomationToPosts, createAutomation, updateAutomation];
