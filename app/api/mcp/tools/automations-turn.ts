import type { FlowDefinition } from "@/src/lib/automation/types";
import type { AutomationRecord } from "@/src/lib/repository";

import { reachOf } from "./posts-lookup";

type Answers = Pick<AutomationRecord, "definition" | "boundMediaId">;

const LOWEST = -100;
const HIGHEST = 100;

/** The words a comment needs for it; none when it answers every comment. */
export function wordsOf(definition: FlowDefinition): string[] {
  const { trigger } = definition;
  const checks = definition.version === 1 ? definition.conditions : [];
  return [
    ...("match" in trigger && trigger.match === "keyword" ? trigger.keywords : []),
    ...checks.flatMap((check) => (check.type === "contains_keyword" ? check.keywords : [])),
  ];
}

/** Certain posts count more than certain words, and both together most. */
function narrowness(one: Answers): number {
  return (reachOf(one) === "every_post" ? 0 : 2) + (wordsOf(one.definition).length > 0 ? 1 : 0);
}

function sharePosts(one: Answers, other: Answers): boolean {
  const [here, there] = [reachOf(one), reachOf(other)];
  if (!here || !there) return false;
  if (here === "every_post" || there === "every_post") return true;
  if (here === "next_post" || there === "next_post") return here === there;
  return here.some((postId) => there.includes(postId));
}

function shareWords(one: Answers, other: Answers): boolean {
  const [here, there] = [one, other].map(({ definition }) => wordsOf(definition).map((word) => word.toLowerCase()));
  return here!.length === 0 || there!.length === 0 || here!.some((word) => there!.includes(word));
}

const ONLY_ONE = "Only one automation answers a comment: of those that fit, the one with the highest priority.";

/**
 * The priority that gives an automation its turn without taking that of
 * others. Of those that fit a comment only the first one answers, by priority
 * and then by name. So one for certain posts goes before one for every post,
 * and one with words before one for every comment. Of two for the same
 * comments, the one that was asked for last goes first.
 */
export function turnFor(mine: Answers & Pick<AutomationRecord, "priority">, others: AutomationRecord[]): { priority: number; note?: string } {
  const near = others.filter((other) => sharePosts(mine, other));
  const own = narrowness(mine);
  const [after] = near
    .filter((other) => narrowness(other) < own || (narrowness(other) === own && shareWords(mine, other)))
    .sort((a, b) => b.priority - a.priority);
  const [before] = near.filter((other) => narrowness(other) > own).sort((a, b) => a.priority - b.priority);

  let priority = Math.max(mine.priority, after ? after.priority + 1 : LOWEST);
  if (before) priority = Math.min(priority, before.priority - 1);
  priority = Math.min(HIGHEST, Math.max(LOWEST, priority));

  if (after && after.priority >= priority) {
    return { priority, note: `“${after.name}” may answer instead, on the same posts: its priority is ${after.priority}, and this one has ${priority}. ${ONLY_ONE} Change one of the two with update_automation.` };
  }
  if (before && before.priority <= priority) {
    return { priority, note: `This one may answer instead of “${before.name}”: that has the priority ${before.priority}, and this one ${priority}. ${ONLY_ONE} Change one of the two with update_automation.` };
  }
  if (priority > mine.priority) return { priority, note: `Its priority is ${priority}, so that it goes before “${after!.name}”. ${ONLY_ONE}` };
  if (priority < mine.priority) return { priority, note: `Its priority is ${priority}, so that “${before!.name}” still goes first. ${ONLY_ONE}` };
  return { priority };
}
