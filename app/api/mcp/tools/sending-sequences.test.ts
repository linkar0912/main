import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RouteCall, RouteResult } from "@/src/lib/mcp/call-route";

import type { ToolContext } from "../tool";
import { SEQUENCE_TOOLS } from "./sending-sequences";

vi.mock("server-only", () => ({}));

const steps = [{ id: "a", delayHours: 0, text: "Welcome" }, { id: "b", delayHours: 4, text: "Did you see it?" }, { id: "c", delayHours: 5, text: "Last call" }];
const row = (change: Record<string, unknown> = {}) => ({
  id: "sequence_1", workspaceId: "workspace_1", name: "New leads", status: "ACTIVE", steps, sourceAutomationId: "automation_1",
  createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", enrolledCount: 5, finishedCount: 2, stoppedCount: 1, ...change,
});
const automation = (change: Record<string, unknown> = {}) => ({ id: "automation_1", name: "Guide", status: "ACTIVE", definition: { version: 1, emailCapture: { promptText: "Your email?" } }, ...change });
const good = (data: unknown, status = 200): RouteResult => ({ ok: true, status, body: { data } });

let sequences: ReturnType<typeof row>[];
let answers: Record<string, RouteResult>;
let calls: Array<RouteCall & { name: string }>;
let role: string;

beforeEach(() => {
  calls = [];
  role = "OWNER";
  sequences = [row()];
  answers = { "GET /api/automations": good([automation()]) };
});

async function run(name: string, input: Record<string, unknown>) {
  const context = {
    key: { role },
    call: async (_handler: unknown, call: RouteCall) => {
      const name = `${call.method} ${call.route}`;
      calls.push({ ...call, name });
      if (answers[name]) return answers[name];
      if (call.method === "GET") return good(sequences);
      if (call.method === "DELETE") return good({ deleted: true });
      const body = JSON.parse(JSON.stringify(call.body)) as Record<string, unknown>;
      if (call.method === "POST") return good({ id: "sequence_2", ...body }, 201);
      const { enrolledCount: _e, finishedCount: _f, stoppedCount: _s, ...stored } = sequences.find(({ id }) => id === call.params!.id)!;
      return good({ ...stored, ...body });
    },
  } as unknown as ToolContext;
  const tool = SEQUENCE_TOOLS.find((one) => one.name === name)!;
  const result = await tool.run(tool.schema.parse(input), context);
  return { isError: result.isError === true, value: JSON.parse(result.content[0].text) as Record<string, any> };
}
const writes = () => calls.filter(({ method }) => method !== "GET");

describe("list_sequences", () => {
  it("shows the steps with their ids, who is in it, and where people join", async () => {
    const { value } = await run("list_sequences", {});
    expect(value.sequences).toEqual([{
      sequenceId: "sequence_1", name: "New leads", status: "ACTIVE", joinFrom: { automationId: "automation_1", name: "Guide" },
      steps: [{ stepId: "a", waitHours: 0, text: "Welcome" }, { stepId: "b", waitHours: 4, text: "Did you see it?" }, { stepId: "c", waitHours: 5, text: "Last call" }],
      people: { inItNow: 3, finished: 2, stoppedEarly: 1 },
    }]);
    expect(value.untrustedText.fields).toEqual(expect.arrayContaining(["sequences[].name", "sequences[].steps[].text"]));
  });

  it("says why nobody joins, and which messages come too late", async () => {
    const lines = async (change: Record<string, unknown>, source = automation()) => {
      sequences = [row(change)];
      answers["GET /api/automations"] = good([source]);
      return (await run("list_sequences", {})).value.sequences[0].lines;
    };
    expect(await lines({ sourceAutomationId: undefined })).toEqual(["Nobody joins, because it has no automation that people join from."]);
    expect(await lines({ sourceAutomationId: "gone" })).toEqual(["Nobody joins, because the automation people joined from was deleted."]);
    expect(await lines({}, automation({ definition: { version: 2 } }))).toEqual(["Nobody joins, because “Guide” does not ask for an email address."]);
    expect(await lines({}, automation({ status: "PAUSED" }))).toEqual(["Nobody joins while “Guide” is switched off."]);
    expect(await lines({ steps: [steps[0], { ...steps[1], delayHours: 20 }, steps[2]] })).toEqual([expect.stringContaining("From step 3 on, only people who write to the business again get the messages")]);
    expect(await lines({ status: "PAUSED", pausedReason: "plan_limit" })).toEqual([expect.stringContaining("Over your plan’s limit")]);
    // What is not known is not claimed.
    answers["GET /api/automations"] = { ok: false, status: 500, body: {} };
    expect((await run("list_sequences", {})).value.sequences[0]).toMatchObject({ joinFrom: { automationId: "automation_1", name: null } });
  });

  it("leaves the texts out of a long list, and gives one with them", async () => {
    sequences = Array.from({ length: 11 }, (_, index) => row({ id: `sequence_${index}` }));
    const { value } = await run("list_sequences", {});
    expect(value.sequences).toHaveLength(11);
    expect(value.sequences[0]).toMatchObject({ stepCount: 3 });
    expect(value.sequences[0]).not.toHaveProperty("steps");
    expect((await run("list_sequences", { sequenceId: "sequence_7" })).value.sequences).toEqual([expect.objectContaining({ sequenceId: "sequence_7", steps: expect.any(Array) })]);
    expect(await run("list_sequences", { sequenceId: "gone" })).toMatchObject({ isError: true, value: { status: 404, message: "Sequence not found" } });
  });
});

describe("create_sequence", () => {
  const input = { name: "Follow-up", steps: [{ waitHours: 0, text: " Hi {username} " }, { waitHours: 3, text: "Still there?" }], automationId: "automation_1" };

  it("saves a draft, and the same call again makes no second one", async () => {
    const { value } = await run("create_sequence", input);
    expect(value).toMatchObject({ done: true, message: "Saved as a draft: it sends nothing yet.", sequence: { sequenceId: "sequence_2", status: "DRAFT", people: { inItNow: 0, finished: 0, stoppedEarly: 0 } } });
    const body = writes()[0].body as { steps: { id: string }[] };
    expect(body).toEqual({
      name: "Follow-up", status: "DRAFT", sourceAutomationId: "automation_1",
      steps: [{ id: expect.stringMatching(/^step_/), delayHours: 0, text: "Hi {username}" }, { id: expect.stringMatching(/^step_/), delayHours: 3, text: "Still there?" }],
    });
    expect(body.steps[0].id).not.toBe(body.steps[1].id);

    sequences.push(row({ id: "sequence_2", ...body }));
    expect((await run("create_sequence", input)).value).toMatchObject({ message: expect.stringContaining("no second one was made"), sequence: { sequenceId: "sequence_2" } });
    expect(writes()).toHaveLength(1);
    for (const other of [{ ...input, name: "Another" }, { ...input, automationId: undefined }, { ...input, steps: input.steps.slice(1) }]) await run("create_sequence", other);
    expect(writes()).toHaveLength(4);
    expect(writes()[2].body).not.toHaveProperty("sourceAutomationId");
  });

  it("passes on what the app refuses", async () => {
    answers["POST /api/sequences"] = { ok: false, status: 403, body: { error: "entitlement_required", capability: "sequences" } };
    expect(await run("create_sequence", input)).toMatchObject({ isError: true, value: { message: expect.stringContaining("Sequences come with the Creator plan") } });
    answers["POST /api/sequences"] = { ok: false, status: 400, body: { error: "Source automation not found" } };
    expect((await run("create_sequence", input)).value.message).toBe("Source automation not found");
    await expect(run("create_sequence", { ...input, steps: [{ waitHours: 24, text: "Too late" }] })).rejects.toThrow();
  });
});

describe("update_sequence", () => {
  const change = (input: Record<string, unknown>) => run("update_sequence", { sequenceId: "sequence_1", ...input });
  const sent = () => JSON.parse(JSON.stringify(writes().at(-1)!.body));

  it("changes only what is given", async () => {
    expect((await change({ name: "Leads" })).value).toMatchObject({ done: true, message: "Saved.", sequence: { name: "Leads", people: { inItNow: 3 } } });
    expect(sent()).toEqual({ name: "Leads" });
    expect((await change({ status: "PAUSED" })).value.message).toBe("Saved, and the sequence is paused: nobody gets its messages, and nobody joins.");
    expect(sent()).toEqual({ status: "PAUSED" });
    expect((await change({ automationId: null })).value.sequence).toMatchObject({ joinFrom: null, lines: [expect.stringContaining("no automation that people join from")] });
    expect(sent()).toEqual({ sourceAutomationId: null });
    sequences = [row({ status: "PAUSED" })];
    expect((await change({ status: "ACTIVE" })).value.message).toBe("Saved, and the sequence is on. 3 people still in it go on from where they were.");
    expect(writes()[0]).toMatchObject({ name: "PATCH /api/sequences/[id]", params: { id: "sequence_1" } });

    calls = [];
    expect((await change({})).value.error).toBe("nothing_to_change");
    expect((await run("update_sequence", { sequenceId: "gone", name: "Leads" })).value).toMatchObject({ status: 404 });
    expect(writes()).toEqual([]);
  });

  it("keeps every step under its own id", async () => {
    // No ids: the same text is the same step, in any order and with another wait.
    await change({ steps: [{ waitHours: 1, text: "Last call" }, { waitHours: 0, text: "Welcome" }, { waitHours: 4, text: "Did you see it?" }] });
    expect(sent().steps).toEqual([{ id: "c", delayHours: 1, text: "Last call" }, { id: "a", delayHours: 0, text: "Welcome" }, { id: "b", delayHours: 4, text: "Did you see it?" }]);

    const reworded = await change({ steps: [{ stepId: "a", waitHours: 0, text: "Hello" }, { waitHours: 4, text: "Did you see it?" }, { stepId: "c", waitHours: 5, text: "Last call" }] });
    expect(sent().steps.map((step: { id: string }) => step.id)).toEqual(["a", "b", "c"]);
    expect(reworded.value.message).toBe("Saved. Whoever already got a step does not get its new text.");

    const added = await change({ steps: [{ waitHours: 0, text: "Before all" }, ...steps.map(({ text, delayHours }) => ({ waitHours: delayHours, text }))] });
    expect(sent().steps.map((step: { id: string }) => step.id)).toEqual([expect.stringMatching(/^step_/), "a", "b", "c"]);
    expect(added.value.message).toBe("Saved. 3 people in it now get every step they have not got yet, a new one too.");

    const removed = await change({ steps: [{ waitHours: 0, text: "Welcome" }, { waitHours: 5, text: "Last call" }] });
    expect(removed.value).toMatchObject({ message: "Saved. To put a step back that was taken out, give its stepId again: then nobody gets it a second time.", stepsTakenOut: [{ stepId: "b", waitHours: 4, text: "Did you see it?" }] });
    sequences = [row({ steps: [steps[0], steps[2]] })];
    await change({ steps: steps.map(({ id, delayHours, text }) => ({ stepId: id, waitHours: delayHours, text })) });
    expect(sent().steps).toEqual(steps);
  });

  it("changes nothing when somebody could get a step again", async () => {
    const cases: Array<[string, Array<{ stepId?: string; text: string }>]> = [
      ["same_step_twice", [{ stepId: "a", text: "Welcome" }, { stepId: "a", text: "Did you see it?" }, { text: "Last call" }]],
      // A changed text without its id could as well be a new step.
      ["which_step", [{ text: "Welcome" }, { text: "Have you seen it?" }, { text: "Last call" }]],
      ["which_step", [{ stepId: "a", text: "Welcome" }, { stepId: "x", text: "Have you seen it?" }, { stepId: "c", text: "Last call" }]],
      // A text under another id would go out again.
      ["text_under_another_step", [{ stepId: "b", text: "Welcome" }, { stepId: "a", text: "Did you see it?" }, { stepId: "c", text: "Last call" }]],
      ["text_under_another_step", [{ stepId: "x", text: "Welcome" }, { text: "Did you see it?" }, { text: "Last call" }]],
      ["text_under_another_step", [{ stepId: "a", text: "Hello" }, { text: "Welcome" }, { text: "Did you see it?" }, { text: "Last call" }]],
      ["text_under_another_step", [{ text: "Welcome" }, { text: "Welcome" }, { text: "Did you see it?" }, { text: "Last call" }]],
    ];
    for (const [error, list] of cases) {
      const input = { steps: list.map((step) => ({ waitHours: 1, ...step })) };
      expect(await change(input)).toMatchObject({ isError: true, value: { error, stepsNow: [{ stepId: "a", text: "Welcome" }, { stepId: "b" }, { stepId: "c" }] } });
      // Paused, the people in it still wait for the rest.
      sequences = [row({ status: "PAUSED" })];
      expect((await change(input)).value.error).toBe(error);
      sequences = [row()];
    }
    expect(writes()).toEqual([]);
  });

  it("lets a draft be rewritten while nobody is in it", async () => {
    sequences = [row({ status: "DRAFT", enrolledCount: 2, finishedCount: 2 })];
    expect((await change({ steps: [{ waitHours: 0, text: "Did you see it?" }, { waitHours: 2, text: "Something new" }] })).value).toMatchObject({ done: true, message: "Saved." });
    expect(sent().steps).toEqual([{ id: "b", delayHours: 0, text: "Did you see it?" }, { id: expect.stringMatching(/^step_/), delayHours: 2, text: "Something new" }]);
    // Switched on, people can join at any moment.
    sequences = [row({ enrolledCount: 0, finishedCount: 0 })];
    expect((await change({ steps: [{ waitHours: 0, text: "Something new" }] })).value.error).toBe("which_step");
  });
});

describe("delete_sequence", () => {
  it("asks first and names what goes", async () => {
    const { value } = await run("delete_sequence", { sequenceId: "sequence_1" });
    expect(value).toMatchObject({ done: false, sequence: { sequenceId: "sequence_1" } });
    expect(value.message).toContain("This would delete the sequence “New leads” with its 3 messages. 3 people are in it now and would get nothing more from it. It cannot be undone.");
    expect(writes()).toEqual([]);
    expect((await run("delete_sequence", { sequenceId: "sequence_1", confirm: true })).value).toMatchObject({ done: true, sequenceId: "sequence_1" });
    expect(writes()).toEqual([expect.objectContaining({ name: "DELETE /api/sequences/[id]", params: { id: "sequence_1" } })]);
    expect((await run("delete_sequence", { sequenceId: "gone" })).value).toMatchObject({ status: 404 });
  });

  it("tells a member at once that this is not theirs to do", async () => {
    role = "MEMBER";
    for (const confirm of [undefined, true]) {
      expect(await run("delete_sequence", { sequenceId: "sequence_1", confirm })).toMatchObject({ isError: true, value: { status: 403, message: expect.stringContaining("Only an owner or admin") } });
    }
    expect(calls).toEqual([]);
  });
});
