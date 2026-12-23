import { z } from "zod";

import * as activityRoute from "@/app/api/automations/[id]/activity/route";
import * as automationRoute from "@/app/api/automations/[id]/route";
import * as restoreRoute from "@/app/api/automations/[id]/versions/[versionId]/restore/route";
import * as automationsRoute from "@/app/api/automations/route";
import * as sequencesRoute from "@/app/api/sequences/route";
import { toReadableApiError } from "@/src/lib/api-error-message";
import { MANAGER_ROLES } from "@/src/lib/auth/require-role";
import { isFacebookAutomation } from "@/src/lib/automation-attention";
import type { ParticipantFunnelSummary } from "@/src/lib/automation/activity-summary";
import { logger } from "@/src/lib/logger";
import type { RouteResult } from "@/src/lib/mcp/call-route";
import type { AutomationRecord, AutomationStatus } from "@/src/lib/repository";

import { answer, askFirst, CONFIRM, defineTool, isRecord, type Fields, type ToolContext, type WorkspaceToolSpec } from "../tool";
import { AUTOMATION_ID, automationRow, accountName, failed, listFrom, loadAccounts, NO_SUCH_AUTOMATION, recordFrom, refused } from "./automation-records-view";

const IN_WORDS: Record<AutomationStatus, string> = { ACTIVE: "switched on", PAUSED: "switched off", DRAFT: "a draft, so switched off" };

/** A request is cut after 100 seconds, and switching one on can wait some seconds for Instagram. */
const START_NONE_AFTER_MS = 60_000;

/** Why the app refused, in its own words, with what helps to put it right. */
function whyNot({ body }: RouteResult): Fields {
  const said = isRecord(body) ? body : {};
  const code = [said.code, said.error].find((one) => typeof one === "string" && /^[a-z_]+$/.test(one));
  const issues = Array.isArray(said.issues) ? said.issues.filter(isRecord).map((issue) => issue.message) : [];
  return {
    because: code,
    message: toReadableApiError(said, "Linkar could not do this. Try again in a moment."),
    ...(issues.length > 0 ? { issues } : {}),
    ...(Array.isArray(said.mediaIds) ? { postIds: said.mediaIds } : {}),
  };
}

async function switchOne(automation: AutomationRecord, status: "ACTIVE" | "PAUSED", { key, call }: ToolContext): Promise<Fields> {
  const on = status === "ACTIVE";
  if ((automation.status === "ACTIVE") === on) return { outcome: on ? "was_on_already" : "was_off_already", status: automation.status };
  try {
    const result = await call(automationRoute.PATCH, { method: "PATCH", route: "/api/automations/[id]", params: { id: automation.id }, body: { status } });
    if (result.ok) return { outcome: on ? "switched_on" : "switched_off", status };
    if (result.status === 404) return { outcome: "not_found" };
    return { outcome: "refused", status: automation.status, ...whyNot(result) };
  } catch (error) {
    // The ones before it are done, and the answer has to say so.
    logger.error("Could not switch an automation for a workspace key", { keyId: key.keyId, workspaceId: key.workspaceId, automationId: automation.id, error: error instanceof Error ? error.message : String(error) });
    return { outcome: "unclear", message: "Something went wrong in Linkar. Look at its status before you try again." };
  }
}

/** "All 2 are switched on now.", "1 of 5 is switched on now.": what became of the call as a whole. */
function inShort(reached: number, asked: number, word: "on" | "off"): string {
  if (reached === 0) return asked === 1 ? `It was not switched ${word}.` : `None of them was switched ${word}. Each one says why.`;
  if (reached < asked) return `${reached} of ${asked} ${reached === 1 ? "is" : "are"} switched ${word} now. The others say why not.`;
  return asked === 1 ? `It is switched ${word} now.` : `All ${asked} are switched ${word} now.`;
}

const setStatus = defineTool({
  name: "set_automation_status",
  title: "Switch automations on or off",
  description: [
    "Switches up to 25 automations on (ACTIVE) or off (PAUSED). Once it is on, an automation answers real people by itself; paused, it keeps everything and can be switched on again.",
    "The answer says for each one what happened. When one could not be switched on, because and message say why, so tell the user that reason:",
    "limit_reached (the plan has no room for another one), account_over_limit (its account is over the plan's limit), posts_on_another_account (postIds are the posts that belong to another account), or activation_blocked (its account is not connected, or its setup is incomplete).",
  ].join(" "),
  access: "write",
  destructive: true,
  openWorld: true,
  input: {
    automationIds: z.array(z.string().min(1).max(200)).min(1).max(25).describe("Which automations: 1 to 25 automationIds from list_automations."),
    status: z.enum(["ACTIVE", "PAUSED"]).describe("ACTIVE switches them on, PAUSED switches them off."),
  },
  async run({ automationIds, status }, context) {
    const listed = await context.call(automationsRoute.GET, { method: "GET", route: "/api/automations" });
    const all = listFrom<AutomationRecord>(listed);
    if (!all) return refused(listed);
    const known = new Map(all.map((one) => [one.id, one]));
    const startedAt = Date.now();
    const rows: Fields[] = [];
    // One after the other: each one that is switched on counts against the plan.
    for (const automationId of new Set(automationIds)) {
      const automation = known.get(automationId);
      const about = { automationId, name: automation?.name };
      if (!automation) rows.push({ ...about, outcome: "not_found" });
      else if (Date.now() - startedAt > START_NONE_AFTER_MS) rows.push({ ...about, outcome: "not_tried" });
      else rows.push({ ...about, ...(await switchOne(automation, status, context)) });
    }
    const word = status === "ACTIVE" ? "on" : "off";
    const reached = rows.filter(({ outcome }) => outcome === `switched_${word}` || outcome === `was_${word}_already`).length;
    const message = inShort(reached, rows.length, word);
    if (reached === 0) return failed({ error: "not_switched", message, automations: rows });
    const next = rows.some(({ outcome }) => outcome === "not_tried") ? "This took long, so some were not tried. Call again with those." : undefined;
    return answer({ message, next, automations: rows });
  },
});

const people = (count: number) => `${count} ${count === 1 ? "person" : "people"}`;

/** What goes with an automation, beyond the automation itself. */
async function whatIsLost(automation: AutomationRecord, call: ToolContext["call"]): Promise<string[]> {
  const params = { id: automation.id };
  const [activity, listed] = await Promise.all([
    call(activityRoute.GET, { method: "GET", route: "/api/automations/[id]/activity", params }),
    call(sequencesRoute.GET, { method: "GET", route: "/api/sequences" }),
  ]);
  const numbers = !isFacebookAutomation(automation) && activity.ok && isRecord(activity.body) && isRecord(activity.body.summary)
    ? (activity.body.summary as ParticipantFunnelSummary)
    : null;
  const waiting = numbers ? numbers.openingSent - numbers.optedIn : 0;
  const fed = (listFrom<{ name: string; sourceAutomationId?: string }>(listed) ?? []).filter((one) => one.sourceAutomationId === automation.id);
  return [
    `Its earlier versions and ${numbers?.commented ? `the record of ${people(numbers.commented)}` : "its activity"} go with it, and that cannot be undone.`,
    ...(waiting > 0 ? [`${people(waiting)} got its first message and did not tap the button yet; a tap later on gets no answer.`] : []),
    ...(fed.length > 0 ? [`${fed.map((one) => `“${one.name}”`).join(", ")} ${fed.length === 1 ? "is a sequence" : "are sequences"} that people join through this automation; nobody new does after that.`] : []),
  ];
}

const deleteAutomation = defineTool({
  name: "delete_automation",
  title: "Delete an automation",
  description: "Deletes one automation for good, with its earlier versions and the record of the people it answered. Only owners and admins may. The first call deletes nothing and says what would be lost. To only stop an automation, use set_automation_status with PAUSED: that keeps everything.",
  access: "write",
  destructive: true,
  input: { automationId: AUTOMATION_ID, ...CONFIRM },
  async run({ automationId, confirm }, { key, call }) {
    // The route refuses a member too; said here, nobody is asked for nothing.
    if (!MANAGER_ROLES.includes(key.role)) return refused({ ok: false, status: 403, body: { error: "forbidden" } });
    const one = { route: "/api/automations/[id]", params: { id: automationId } };
    const found = await call(automationRoute.GET, { method: "GET", ...one });
    const automation = recordFrom<AutomationRecord>(found);
    if (!automation) return refused(found, NO_SUCH_AUTOMATION);
    if (confirm) {
      const result = await call(automationRoute.DELETE, { method: "DELETE", ...one });
      return result.ok ? answer({ done: true, message: `“${automation.name}” is deleted.` }) : refused(result, NO_SUCH_AUTOMATION);
    }
    const [accounts, lost] = await Promise.all([loadAccounts(call), whatIsLost(automation, call)]);
    const account = accountName(automation, accounts);
    const where = /^(@|Facebook Page )/.test(account) ? ` on ${account}` : "";
    return askFirst(
      [
        `The automation “${automation.name}”${where}, now ${IN_WORDS[automation.status]}, would be deleted${automation.status === "ACTIVE" ? " and stop answering at once" : ""}.`,
        ...lost,
        "Switching it off instead keeps everything.",
      ].join(" "),
      { automation: automationRow(automation, accounts) },
    );
  },
});

const restoreVersion = defineTool({
  name: "restore_automation_version",
  title: "Bring back an earlier version",
  description: [
    "Puts an automation back to one of its earlier versions: name, messages, links, keywords, posts, account, priority, and also whether it was switched on then. A version that was on answers real people again at once.",
    "How the automation is now becomes the newest version first, so this can be taken back the same way.",
    "Before you do it, look at the version with list_automation_versions and tell the user what changes, its status included.",
  ].join(" "),
  access: "write",
  destructive: true,
  openWorld: true,
  input: {
    automationId: AUTOMATION_ID,
    versionId: z.string().min(1).max(200).describe("The version to bring back: a versionId from list_automation_versions."),
  },
  async run({ automationId, versionId }, { call }) {
    const [result, accounts] = await Promise.all([
      call(restoreRoute.POST, { method: "POST", route: "/api/automations/[id]/versions/[versionId]/restore", params: { id: automationId, versionId } }),
      loadAccounts(call),
    ]);
    const automation = recordFrom<AutomationRecord>(result);
    if (!automation) return refused(result, "There is no such automation in this workspace, or no such version of it. list_automation_versions shows the ids.");
    return answer({
      message: `Done. It is as it was in that version, and ${IN_WORDS[automation.status]}. How it was before is now the newest of its versions.`,
      ...automationRow(automation, accounts),
      revision: automation.version,
    });
  },
});

export const AUTOMATION_CHANGE_TOOLS: readonly WorkspaceToolSpec[] = [setStatus, deleteAutomation, restoreVersion];
