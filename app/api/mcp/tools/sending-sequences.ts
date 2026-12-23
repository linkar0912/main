import { z } from "zod";

import * as automationsRoute from "@/app/api/automations/route";
import * as sequenceRoute from "@/app/api/sequences/[id]/route";
import * as sequencesRoute from "@/app/api/sequences/route";
import { countPeople } from "@/src/components/broadcast-check";
import { pauseNote } from "@/src/lib/automation-attention";
import { firstLateStep } from "@/src/lib/automation/sequence-timing";
import { createId } from "@/src/lib/id";
import type { AutomationSequenceRecord, SequenceStep } from "@/src/lib/repository";

import { answer, askFirst, CONFIRM, defineTool, fromRoute, refuse, type Fields, type ToolContext } from "../tool";
import { dataOf, refuseWith, rowsOf } from "./sending-shared";

type Sequence = AutomationSequenceRecord & {
  /** Still in it or finished. */
  enrolledCount: number;
  finishedCount: number;
  stoppedCount: number;
};
type Automation = { id: string; name: string; status: string; definition?: { version?: number; emailCapture?: unknown } };

/** Beyond this many, the list leaves the messages out. */
const LISTED_WITH_TEXTS = 10;

const nameField = z.string().trim().min(1).max(120).describe("The sequence's name in Linkar. The people in it do not see it.");
const automationIdField = z.string().trim().min(1).max(128);
const sequenceIdField = z.string().trim().min(1).max(128).describe("The sequence's id, from list_sequences.");
const waitHoursField = z.number().int().min(0).max(23).describe("Hours to wait before this message: after they joined for the first step (0 sends it right away), after the message before it for every other step.");
const textField = z.string().trim().min(1).describe("The message. {username} becomes the person's Instagram name.");

/** Every sequence, and the automations people join from; null when those could not be loaded. */
async function load(call: ToolContext["call"]) {
  const [listed, automations] = await Promise.all([
    call(sequencesRoute.GET, { method: "GET", route: "/api/sequences" }),
    call(automationsRoute.GET, { method: "GET", route: "/api/automations" }),
  ]);
  return { listed, sequences: rowsOf(listed) as Sequence[], automations: automations.ok ? rowsOf(automations) as Automation[] : null };
}

const notFound = () => fromRoute({ ok: false, status: 404, body: { error: "Sequence not found" } });

/** Why nobody joins it, as on the Sequences screen; null when people do, or when it is not known. */
function nobodyJoins({ sourceAutomationId }: Sequence, automations: Automation[] | null): string | null {
  if (!sourceAutomationId) return "Nobody joins, because it has no automation that people join from.";
  if (!automations) return null;
  const source = automations.find(({ id }) => id === sourceAutomationId);
  if (!source) return "Nobody joins, because the automation people joined from was deleted.";
  // Only classic automations can ask for an email address, and that is how people join.
  if (source.definition?.version !== 1 || !source.definition.emailCapture) return `Nobody joins, because “${source.name}” does not ask for an email address.`;
  return source.status === "ACTIVE" ? null : `Nobody joins while “${source.name}” is switched off.`;
}

const stepRow = ({ id, delayHours, text }: SequenceStep): Fields => ({ stepId: id, waitHours: delayHours, text });
const inIt = (row: Pick<Sequence, "enrolledCount" | "finishedCount">) => Math.max(0, row.enrolledCount - row.finishedCount);

function sequenceRow(row: Sequence, automations: Automation[] | null, { texts = true } = {}): Fields {
  const late = firstLateStep(row.steps);
  const lines = [
    nobodyJoins(row, automations),
    late && `From step ${late} on, only people who write to the business again get the messages: Instagram allows them for 24 hours after a person's last one.`,
    pauseNote(row),
  ].filter(Boolean);
  return {
    sequenceId: row.id,
    name: row.name,
    status: row.status,
    joinFrom: row.sourceAutomationId ? { automationId: row.sourceAutomationId, name: automations?.find(({ id }) => id === row.sourceAutomationId)?.name ?? null } : null,
    ...(texts ? { steps: row.steps.map(stepRow) } : { stepCount: row.steps.length }),
    people: { inItNow: inIt(row), finished: row.finishedCount, stoppedEarly: row.stoppedCount },
    ...(lines.length > 0 ? { lines } : {}),
  };
}

// ----------------------------------------------------- which step is which

type WantedStep = { stepId?: string; waitHours: number; text: string };
type Matched = { steps: SequenceStep[]; added: SequenceStep[]; removed: SequenceStep[]; reworded: SequenceStep[] };

/**
 * The new list, each step under the id by which Linkar knows who already got
 * it (`sentStepIds` in src/lib/automation/sequence-runner.ts). Where the list
 * leaves open which step is which it is a refusal, because a wrong guess would
 * message people twice. Not while nobody is in it and nobody can join: then
 * nobody has got anything, and a draft can be rewritten freely.
 */
function matchSteps({ steps: current, status, ...row }: Sequence, wanted: WantedStep[]): Matched | { error: string; message: string } {
  const given = wanted.flatMap(({ stepId }) => stepId ?? []);
  if (new Set(given).size < given.length) return { error: "same_step_twice", message: "Two steps have the same stepId, so nothing was changed. Every step has its own; a new step has none." };

  const free = current.filter(({ id }) => !given.includes(id));
  const steps = wanted.map(({ stepId, waitHours, text }) => {
    // Without an id, the same text is the same step.
    const index = stepId ? -1 : free.findIndex((step) => step.text === text);
    return { id: stepId ?? (index < 0 ? createId("step") : free.splice(index, 1)[0].id), delayHours: waitHours, text };
  });
  const textNow = new Map(current.map(({ id, text }) => [id, text]));
  const added = steps.filter(({ id }) => !textNow.has(id));
  const removed = current.filter(({ id }) => !steps.some((step) => step.id === id));
  const matched = { steps, added, removed, reworded: steps.filter(({ id, text }) => textNow.has(id) && textNow.get(id) !== text) };
  if (status !== "ACTIVE" && inIt(row) === 0) return matched;

  const moved = steps.findIndex(({ id, text }) => textNow.get(id) !== text && current.some((step) => step.text === text));
  if (moved >= 0) {
    return { error: "text_under_another_step", message: `Step ${moved + 1} has a text that the sequence already sends as another step, so nothing was changed: people who got it would get it again. Give each text the stepId it has now. To change the order, move the steps together with their stepIds.` };
  }
  // With every step of today in the list, an id the sequence does not have is one that was taken out before.
  if (added.length > 0 && removed.length > 0) {
    return { error: "which_step", message: `Nothing was changed, because it is not clear what happens to a step: ${removed.length} of the present ones ${removed.length === 1 ? "is" : "are"} not in the list, and ${added.length} in the list ${added.length === 1 ? "is" : "are"} new. If a step only gets another text, give its stepId, so that people who already got it do not get it again. If one goes and another comes, use two calls: one that adds the new step, and one that leaves the old one out.` };
  }
  return matched;
}

// --------------------------------------------------------------- the tools

const listSequences = defineTool({
  name: "list_sequences",
  title: "Sequences",
  description: `The workspace's sequences: messages that go out one after another to everyone whose email address an automation got. For each its status (DRAFT, ACTIVE or PAUSED), the automation people join from, its steps with their stepId, how many people are in it now, finished it or stopped early (STOP, 24 hours without a message from them, or a message Instagram refused), and why nobody joins, if so. With more than ${LISTED_WITH_TEXTS} sequences the steps are left out: give a sequenceId to read them.`,
  access: "read",
  input: { sequenceId: sequenceIdField.optional().describe("Only this one, with its steps. Leave it out for all of them.") },
  async run({ sequenceId }, { call }) {
    const { listed, sequences, automations } = await load(call);
    if (!listed.ok) return fromRoute(listed);
    const rows = sequenceId ? sequences.filter(({ id }) => id === sequenceId) : sequences;
    if (sequenceId && rows.length === 0) return notFound();
    return answer({ sequences: rows.map((row) => sequenceRow(row, automations, { texts: rows.length <= LISTED_WITH_TEXTS })) });
  },
});

const createSequence = defineTool({
  name: "create_sequence",
  title: "Make a sequence",
  description: "Makes a sequence of 1 to 10 messages that go out one after another to each person who joins it. People join when the automation in automationId gets their email address, so it has to be one that asks for it. It is saved as a draft and sends nothing until update_sequence switches it on. Instagram allows messages only for 24 hours after a person's last one, so keep the waits under 24 hours in total. Every message ends with the line \"Need automation like this? Visit https://linkar.in\", unless the plan leaves it out.",
  access: "write",
  input: {
    name: nameField,
    steps: z.array(z.object({ waitHours: waitHoursField, text: textField }).strict()).min(1).max(10).describe("The messages, in the order in which they go out."),
    automationId: automationIdField.optional().describe("The automation people join from: an automationId from list_automations. Without one nobody joins."),
  },
  async run({ name, steps, automationId }, { call }) {
    const { listed, sequences, automations } = await load(call);
    if (!listed.ok) return fromRoute(listed);
    const content = (list: { delayHours: number; text: string }[]) => JSON.stringify(list.map(({ delayHours, text }) => [delayHours, text]));
    const wanted = steps.map(({ waitHours, text }) => ({ id: createId("step"), delayHours: waitHours, text }));
    const same = sequences.find((row) => row.name === name && row.sourceAutomationId === automationId && content(row.steps) === content(wanted));
    if (same) return answer({ done: true, message: "There is already a sequence with this name, these messages and this automation, so no second one was made.", sequence: sequenceRow(same, automations) });

    const result = await call(sequencesRoute.POST, {
      method: "POST", route: "/api/sequences", body: { name, status: "DRAFT", steps: wanted, ...(automationId ? { sourceAutomationId: automationId } : {}) },
    });
    if (!result.ok) return fromRoute(result);
    const made = { ...dataOf(result), enrolledCount: 0, finishedCount: 0, stoppedCount: 0 } as Sequence;
    return answer({
      done: true,
      message: "Saved as a draft: it sends nothing yet.",
      next: "To switch it on, call update_sequence with status ACTIVE, once the user wants that.",
      sequence: sequenceRow(made, automations),
    });
  },
});

const updateSequence = defineTool({
  name: "update_sequence",
  title: "Change a sequence",
  description: "Changes a sequence's name, its messages, the automation people join from, or whether it runs (status). Only what you give changes. steps is the whole new list, in order: read the sequence with list_sequences first and keep the stepId of every step that stays, also when its text or its place changes, because Linkar knows by it who already got the step. A step left out of the list goes away, one without a stepId is new. People in the sequence get the steps they have not got yet, new ones too, and never one they got before.",
  access: "write",
  destructive: true,
  // Switched on, it messages people.
  openWorld: true,
  input: {
    sequenceId: sequenceIdField,
    name: nameField.optional(),
    steps: z.array(z.object({
      stepId: z.string().trim().min(1).max(128).optional().describe("The step's stepId from list_sequences. Leave it out only for a new step."),
      waitHours: waitHoursField,
      text: textField,
    }).strict()).min(1).max(10).optional().describe("All the messages the sequence has from now on, in the order in which they go out."),
    automationId: automationIdField.nullable().optional().describe("The automation people join from: an automationId from list_automations, one that asks for an email address. null: nobody joins any more."),
    status: z.enum(["ACTIVE", "PAUSED"]).optional().describe("ACTIVE switches it on: from then on it sends by itself to everyone who joins. PAUSED stops it until it is switched on again."),
  },
  async run({ sequenceId, name, steps, automationId, status }, { call }) {
    if (name === undefined && !steps && automationId === undefined && !status) return refuse("nothing_to_change", "Say what should change: name, steps, automationId or status.");
    const { listed, sequences, automations } = await load(call);
    if (!listed.ok) return fromRoute(listed);
    const before = sequences.find(({ id }) => id === sequenceId);
    if (!before) return notFound();
    const matched = steps ? matchSteps(before, steps) : null;
    if (matched && "error" in matched) return refuseWith(matched.error, matched.message, { stepsNow: before.steps.map(stepRow) });

    const result = await call(sequenceRoute.PATCH, {
      method: "PATCH", route: "/api/sequences/[id]", params: { id: sequenceId },
      body: { name, steps: matched?.steps, sourceAutomationId: automationId, status },
    });
    if (!result.ok) return fromRoute(result);
    const { enrolledCount, finishedCount, stoppedCount } = before;
    const after = { ...dataOf(result), enrolledCount, finishedCount, stoppedCount } as Sequence;
    const waiting = inIt(before);
    const message = [
      status === "ACTIVE" ? "Saved, and the sequence is on." : status === "PAUSED" ? "Saved, and the sequence is paused: nobody gets its messages, and nobody joins." : "Saved.",
      status === "ACTIVE" && before.status !== "ACTIVE" && waiting > 0 && `${countPeople(waiting)} still in it ${waiting === 1 ? "goes" : "go"} on from where they were.`,
      waiting > 0 && matched && matched.added.length > 0 && `${countPeople(waiting)} in it now ${waiting === 1 ? "gets" : "get"} every step they have not got yet, a new one too.`,
      waiting > 0 && matched && matched.reworded.length > 0 && "Whoever already got a step does not get its new text.",
      waiting > 0 && matched && matched.removed.length > 0 && "To put a step back that was taken out, give its stepId again: then nobody gets it a second time.",
    ].filter(Boolean).join(" ");
    return answer({
      done: true,
      message,
      ...(matched && matched.removed.length > 0 ? { stepsTakenOut: matched.removed.map(stepRow) } : {}),
      sequence: sequenceRow(after, automations),
    });
  },
});

const deleteSequence = defineTool({
  name: "delete_sequence",
  title: "Delete a sequence",
  description: "Deletes a sequence with its messages. Everyone still in it stops getting them, and it cannot be undone; update_sequence can pause it instead. The first call deletes nothing and says what would go. For owners and admins.",
  access: "write",
  destructive: true,
  input: { sequenceId: sequenceIdField, ...CONFIRM },
  async run({ sequenceId, confirm }, { key, call }) {
    // The route's own answer to a member, given before the user is asked anything.
    if (key.role === "MEMBER") return fromRoute({ ok: false, status: 403, body: { error: "forbidden" } });
    if (confirm) {
      const result = await call(sequenceRoute.DELETE, { method: "DELETE", route: "/api/sequences/[id]", params: { id: sequenceId } });
      return result.ok ? answer({ done: true, message: "The sequence is deleted. Nobody gets its messages any more.", sequenceId }) : fromRoute(result);
    }
    const { listed, sequences, automations } = await load(call);
    if (!listed.ok) return fromRoute(listed);
    const row = sequences.find(({ id }) => id === sequenceId);
    if (!row) return notFound();
    const people = inIt(row);
    return askFirst([
      `This would delete the sequence “${row.name}” with its ${row.steps.length} ${row.steps.length === 1 ? "message" : "messages"}.`,
      people > 0 ? `${countPeople(people)} ${people === 1 ? "is" : "are"} in it now and would get nothing more from it.` : "Nobody is in it now.",
      "It cannot be undone.",
    ].join(" "), { sequence: sequenceRow(row, automations) });
  },
});

export const SEQUENCE_TOOLS = [listSequences, createSequence, updateSequence, deleteSequence];
