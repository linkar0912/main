import { z } from "zod";

import * as automationRoute from "@/app/api/automations/[id]/route";
import * as versionsRoute from "@/app/api/automations/[id]/versions/route";
import * as automationsRoute from "@/app/api/automations/route";
import type { AutomationRecord, AutomationVersionRecord } from "@/src/lib/repository";

import { answer, defineTool, isRecord, refuse, type Fields, type WorkspaceToolSpec } from "../tool";
import { AUTOMATION_ACTIVITY_TOOLS } from "./automation-records-activity";
import { AUTOMATION_CHANGE_TOOLS } from "./automation-records-changes";
import { AUTOMATION_GUIDE_TOOLS } from "./automation-records-guide";
import {
  accountName,
  AUTOMATION_ID,
  automationInFull,
  automationRow,
  cursorAfter,
  few,
  howItStarts,
  inFull,
  keywordsOf,
  listFrom,
  loadAccounts,
  newestFirst,
  NO_SUCH_AUTOMATION,
  placeOf,
  recordFrom,
  refused,
  thatFit,
  whereItAnswers,
} from "./automation-records-view";

const STATUS = z.enum(["ACTIVE", "PAUSED", "DRAFT"]);
const SHOWN_ON_EVERY_POST = 20;

function countByStatus(automations: AutomationRecord[]): Record<z.infer<typeof STATUS>, number> {
  const counts = { ACTIVE: 0, PAUSED: 0, DRAFT: 0 };
  for (const { status } of automations) counts[status] += 1;
  return counts;
}

/** One without an account of its own runs on every connected Instagram account. */
function runsOnAccount(automation: AutomationRecord, instagramAccountId: string): boolean {
  if (automation.provider === "FACEBOOK" || automation.facebookPageId) return false;
  return !automation.instagramAccountId || automation.instagramAccountId === instagramAccountId;
}

function isForPost({ definition, boundMediaId }: AutomationRecord, postId: string): boolean {
  const where = whereItAnswers(definition);
  return boundMediaId === postId || (Array.isArray(where) && where.includes(postId));
}

function saysWords({ name, definition }: AutomationRecord, words: string): boolean {
  return [name, ...keywordsOf(definition)].some((text) => text.toLowerCase().includes(words));
}

const listAutomations = defineTool({
  name: "list_automations",
  title: "Automations",
  description: [
    "The automations of this workspace, newest first. For each one: automationId, name, status (ACTIVE is switched on, PAUSED is switched off, DRAFT is not in use yet), what starts it, its keywords, the posts it answers on (every_post, next_post, or postIds), its account, and when it last changed.",
    "Can be narrowed down by status, words, post or account. byStatus counts the automations in each state.",
    "The messages and links of one automation are in get_automation. A post's own address and caption are in list_posts.",
  ].join(" "),
  access: "read",
  input: {
    status: STATUS.optional().describe("Only automations in this state. Leave it out for all of them."),
    search: z.string().trim().min(1).max(100).optional().describe("Only automations with this text in their name or in one of their keywords."),
    postId: z.string().trim().min(1).max(200).optional().describe("Only automations set to this post: a postId from list_posts. The ones that answer on every post come separately, as onEveryPost."),
    instagramAccountId: z.string().trim().min(1).max(200).optional().describe("Only automations that run on this Instagram account: an instagramAccountId from whoami."),
    limit: z.number().int().min(1).max(100).optional().describe("How many to return, 1 to 100. Without it 50."),
    cursor: z.string().min(1).max(400).optional().describe("The cursor of the previous answer, to read on. Send the other fields as before."),
  },
  async run({ status, search, postId, instagramAccountId, limit = 50, cursor }, { call }) {
    const after = cursor === undefined ? null : placeOf(cursor);
    if (cursor !== undefined && !after) return refuse("unknown_cursor", "This cursor does not come from list_automations. Leave it out to start from the top.");
    const [listed, accounts] = await Promise.all([
      call(automationsRoute.GET, { method: "GET", route: "/api/automations" }),
      loadAccounts(call),
    ]);
    const all = listFrom<AutomationRecord>(listed);
    if (!all) return refused(listed);

    const words = search?.toLowerCase();
    const wanted = all.filter((one) => (!instagramAccountId || runsOnAccount(one, instagramAccountId)) && (!words || saysWords(one, words)));
    const matching = postId ? wanted.filter((one) => isForPost(one, postId)) : wanted;
    const inState = (one: AutomationRecord) => !status || one.status === status;
    const found = matching.filter(inState).sort(newestFirst);
    const rest = after ? found.filter((one) => newestFirst(after, one) < 0) : found;
    const rows = thatFit(rest.slice(0, limit).map((one) => automationRow(one, accounts)));
    const left = rest.length - rows.length;
    const onEveryPost = postId && !after ? wanted.filter((one) => inState(one) && whereItAnswers(one.definition) === "every_post").sort(newestFirst) : [];
    return answer({
      total: found.length,
      byStatus: countByStatus(matching),
      ...(left > 0 ? { next: `${left} more. Ask again with this cursor and the other fields as before.`, cursor: cursorAfter(rest[rows.length - 1]) } : {}),
      automations: rows,
      ...few("onEveryPost", onEveryPost.map((one) => ({ automationId: one.id, name: one.name, status: one.status, account: accountName(one, accounts) })), SHOWN_ON_EVERY_POST),
    });
  },
});

const getAutomation = defineTool({
  name: "get_automation",
  title: "One automation",
  description: [
    "Everything about one automation: its complete definition with every message, button and link, its posts (postId, postLink, start of the caption), account, priority and state, and what keeps it from answering if something does.",
    "revision counts its changes: send it along when you give update_automation a complete definition, so that nobody else's change is lost.",
    "What the fields of the definition mean is in get_automation_format.",
  ].join(" "),
  access: "read",
  input: { automationId: AUTOMATION_ID },
  async run({ automationId }, { call }) {
    const [result, accounts] = await Promise.all([
      call(automationRoute.GET, { method: "GET", route: "/api/automations/[id]", params: { id: automationId } }),
      loadAccounts(call),
    ]);
    const automation = recordFrom<AutomationRecord>(result);
    return automation ? answer(automationInFull(automation, accounts)) : refused(result, NO_SUCH_AUTOMATION);
  },
});

const listVersions = defineTool({
  name: "list_automation_versions",
  title: "Earlier versions of an automation",
  description: [
    "How an automation was before each change of its name or of what it says and does, newest first: versionId, number (3 is v3 in the app), when that state was replaced and by whom, and the name, status, keywords and posts it had.",
    "With number, one version completely, with its messages and links: compare it with get_automation to see what changed.",
    "restore_automation_version brings one back. Only switching it on or off, or changing only its priority or account, makes no version.",
  ].join(" "),
  access: "read",
  input: {
    automationId: AUTOMATION_ID,
    number: z.number().int().min(1).max(1_000_000_000).optional().describe("Show only the version with this number, completely. The numbers are in the list."),
    limit: z.number().int().min(1).max(50).optional().describe("How many to return, 1 to 50. Without it 10."),
    cursor: z.string().regex(/^\d{1,10}$/).optional().describe("The cursor of the previous answer, for older versions."),
  },
  async run({ automationId, number, limit = 10, cursor }, { key, call }) {
    const [result, accounts] = await Promise.all([
      // The route lists what came before a number, so one version is the first before the next number.
      call(versionsRoute.GET, { method: "GET", route: "/api/automations/[id]/versions", params: { id: automationId }, query: { before: number === undefined ? cursor : number + 1 } }),
      loadAccounts(call),
    ]);
    const versions = listFrom<AutomationVersionRecord>(result);
    if (!versions) return refused(result, NO_SUCH_AUTOMATION);
    const about = (version: AutomationVersionRecord): Fields => ({
      versionId: version.id,
      number: version.version,
      replacedAt: version.snapshotAt,
      // "you" would be Claude here; everybody else is an email address as well.
      replacedBy: version.snapshotBy === "you" ? key.email : version.snapshotBy,
      name: version.name,
      status: version.status,
      account: accountName(version, accounts),
    });
    if (number !== undefined) {
      const version = versions.find((one) => one.version === number);
      if (!version) return refuse("not_found", "This automation has no version with that number. Leave number out to see which there are.");
      return answer({ ...about(version), priority: version.priority, ...inFull(version) });
    }
    const rows = thatFit(versions.slice(0, limit).map((version) => ({ ...about(version), ...howItStarts(version) })));
    if (rows.length === 0) return answer({ message: cursor ? "There are no older versions." : "There is no earlier version: its name and what it says and does were not changed since it was made.", versions: [] });
    const more = rows.length < versions.length || (isRecord(result.body) && result.body.hasMore === true);
    return answer({
      ...(more ? { next: "There are older ones. Ask again with this cursor.", cursor: String(versions[rows.length - 1].version) } : {}),
      versions: rows,
    });
  },
});

/** Looking at automations and at what they did, and every change that is not about what they say. */
export const AUTOMATION_RECORD_TOOLS: readonly WorkspaceToolSpec[] = [
  listAutomations,
  getAutomation,
  ...AUTOMATION_GUIDE_TOOLS,
  ...AUTOMATION_CHANGE_TOOLS,
  listVersions,
  ...AUTOMATION_ACTIVITY_TOOLS,
];
