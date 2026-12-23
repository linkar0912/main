import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

import { createTestAutomation, createTestInstagramAccount, TEST_DEFINITION } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";
import { workspaceKeyBench } from "@/src/test/workspace-key";

// Sequences from a key to the messages people get: the real address, routes,
// store and runner. Only Meta is a stand-in.

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/meta/profile-picture", () => ({
  loadProfilePictureUrl: async () => null,
  peekProfilePictureUrl: () => null,
  clearProfilePictureCache: () => undefined,
}));

const url = testDatabaseUrl();
const TOKEN_KEY = "c".repeat(64);
const A = "Welcome";
const B = "Did you see it?";
const C = "Last call";

describe.skipIf(!url)("sequences from a key to the message, on Postgres", async () => {
  if (!url) return;
  const { sealSecret } = await import("@/src/lib/security/secrets");
  const { createPrismaRepository } = await import("@/src/lib/prisma");
  const { processDueSequences } = await import("@/src/lib/automation/sequence-runner");
  const { withoutLinkarLine } = await import("@/src/lib/automation/linkar-line");
  const { prisma, ownerKey, memberKey, call, cleanUp } = await workspaceKeyBench();
  const repository = createPrismaRepository(prisma);
  afterAll(cleanUp);

  /** A workspace with a connected account, an automation that asks for an email, and keys. */
  async function shop(planId = "plan_growth") {
    const { id, token } = await ownerKey({ planId });
    const account = (await createTestInstagramAccount(prisma, id, { username: "acme.shop", accessTokenEncrypted: sealSecret("token", TOKEN_KEY) })).igUserId;
    const definition = { ...TEST_DEFINITION, emailCapture: { enabled: true, promptText: "Your email?", confirmationText: "Thanks!" } };
    const source = (await createTestAutomation(prisma, id, { definition, instagramAccountId: account })).id;
    return { id, token, account, source };
  }
  /** Somebody who wrote just now joins, as after giving their email. */
  async function join(shopId: string, account: string, sequenceId: string, person: string) {
    const at = new Date().toISOString();
    await repository.touchContact(shopId, account, person, at);
    await repository.recordWebhookEvent(shopId, {
      providerEventId: randomUUID(), eventType: "message.received", receivedAt: at, payload: { accountId: account, recipientId: person, text: "me@example.test" },
    });
    const contact = (await repository.getContact(shopId, account, person))!;
    expect(await repository.enrollContactInSequence(shopId, sequenceId, contact.id, 0, at)).toEqual({ created: true });
  }
  const got = new Map<string, string[]>();
  /** One round of the worker: everybody gets the step that is due, here without any waiting. */
  async function sweep(rounds = 1) {
    const client = {
      sendDirectMessage: async (_connection: unknown, person: string, message: { text: string }) => {
        got.set(person, [...(got.get(person) ?? []), withoutLinkarLine(message.text)]);
        return { message_id: randomUUID() };
      },
    };
    for (let round = 0; round < rounds; round += 1) await processDueSequences(repository, { client, tokenEncryptionKey: TOKEN_KEY, batchSize: 500 });
  }
  const now = (texts: string[]) => texts.map((text) => ({ waitHours: 0, text }));
  type Step = { stepId: string; waitHours: number; text: string };

  /** A sequence that is on, with one person who has got its first two messages. */
  async function halfway() {
    const place = await shop();
    const made = await call(place.token, "create_sequence", { name: "New leads", steps: now([A, B, C]), automationId: place.source });
    const { sequenceId } = made.value.sequence;
    expect((await call(place.token, "update_sequence", { sequenceId, status: "ACTIVE" })).value).toMatchObject({ message: "Saved, and the sequence is on.", sequence: { status: "ACTIVE" } });
    const person = `person_${randomUUID()}`;
    await join(place.id, place.account, sequenceId, person);
    await sweep(2);
    expect(got.get(person)).toEqual([A, B]);
    const change = (steps: Partial<Step>[]) => call(place.token, "update_sequence", { sequenceId, steps: steps.map((step) => ({ waitHours: 0, ...step })) });
    return { ...place, sequenceId, person, steps: made.value.sequence.steps as Step[], change };
  }

  it("never sends a step again, however the sequence is changed", async () => {
    const edits: Array<[string, (steps: Step[]) => Partial<Step>[], string[]]> = [
      ["the same texts without ids", () => now([A, B, C]), [C]],
      ["another order", ([a, b, c]) => [c, b, a], [C]],
      ["other texts under the same ids", ([a, b, c]) => [{ ...a, text: "Hello" }, { ...b, text: "Seen it?" }, { ...c, text: "Goodbye" }], ["Goodbye"]],
      ["a new step in front", () => now(["First of all", A, B, C]), ["First of all", C]],
      ["a new step at the end", ([a, b, c]) => [a, b, c, { text: "One more" }], [C, "One more"]],
      ["a step less", ([a, , c]) => [a, c], [C]],
      ["only what they got", ([a, b]) => [a, b], []],
    ];
    for (const [what, edit, rest] of edits) {
      const { person, steps, change } = await halfway();
      expect((await change(edit(steps))).value.done, what).toBe(true);
      await sweep(5);
      expect(got.get(person), what).toEqual([A, B, ...rest]);
    }
  });

  it("puts a step back that was taken out, without sending it again", async () => {
    const { person, steps: [a, b, c], change } = await halfway();
    const { value } = await change([a, c]);
    expect(value.stepsTakenOut).toEqual([b]);
    await change([a, ...value.stepsTakenOut, c]);
    await sweep(5);
    expect(got.get(person)).toEqual([A, B, C]);
  });

  it("changes nothing when it is not clear which step is which", async () => {
    const { id, person, steps: [a, b, c], change } = await halfway();
    for (const list of [now([A, "Have you seen it?", C]), [{ ...a, text: B }, { ...b, text: A }, c], [a, b, c, { text: A }]]) {
      expect(await change(list)).toMatchObject({ isError: true, value: { stepsNow: [a, b, c] } });
    }
    expect((await repository.listSequences(id))[0].steps.map((step) => step.id)).toEqual([a, b, c].map((step) => step.stepId));
    await sweep(5);
    expect(got.get(person)).toEqual([A, B, C]);
  });

  it("makes one draft however often it is asked, and shows who is in it", async () => {
    const { id, token, account, source } = await shop();
    const input = { name: "New leads", steps: [{ waitHours: 0, text: A }, { waitHours: 20, text: B }, { waitHours: 5, text: C }], automationId: source };
    const first = (await call(token, "create_sequence", input)).value.sequence;
    expect((await call(token, "create_sequence", input)).value.sequence.sequenceId).toBe(first.sequenceId);
    expect(first).toMatchObject({ status: "DRAFT", joinFrom: { automationId: source, name: "Guide" }, lines: [expect.stringContaining("From step 3 on")] });

    await join(id, account, first.sequenceId, `person_${randomUUID()}`);
    const { value } = await call(token, "list_sequences", { sequenceId: first.sequenceId });
    expect(value.sequences).toEqual([{ ...first, people: { inItNow: 1, finished: 0, stoppedEarly: 0 } }]);
    // A draft sends nothing.
    const before = [...got.values()].flat().length;
    await sweep();
    expect([...got.values()].flat()).toHaveLength(before);
  });

  it("lets a member make and change one, and only an owner or admin delete it", async () => {
    const { id, token, source } = await shop();
    const member = (await memberKey(id)).token;
    const { sequenceId } = (await call(member, "create_sequence", { name: "Theirs", steps: now([A]), automationId: source })).value.sequence;
    expect((await call(member, "update_sequence", { sequenceId, name: "Renamed", automationId: null })).value.sequence).toMatchObject({ name: "Renamed", joinFrom: null });
    for (const confirm of [undefined, true]) {
      expect(await call(member, "delete_sequence", { sequenceId, confirm })).toMatchObject({ isError: true, value: { status: 403, message: expect.stringContaining("Only an owner or admin") } });
    }
    expect((await call(token, "delete_sequence", { sequenceId })).value).toMatchObject({ done: false, message: expect.stringContaining("“Renamed” with its 1 message. Nobody is in it now.") });
    expect(await repository.listSequences(id)).toHaveLength(1);
    expect((await call(token, "delete_sequence", { sequenceId, confirm: true })).value.done).toBe(true);
    expect(await repository.listSequences(id)).toEqual([]);
  });

  it("keeps to its own workspace and its plan", async () => {
    const mine = await shop();
    const theirs = await halfway();
    const missing = { isError: true, value: { status: 404 } };
    const { sequenceId } = theirs;
    expect(await call(mine.token, "list_sequences", { sequenceId })).toMatchObject(missing);
    expect(await call(mine.token, "update_sequence", { sequenceId, status: "PAUSED" })).toMatchObject(missing);
    for (const confirm of [undefined, true]) expect(await call(mine.token, "delete_sequence", { sequenceId, confirm })).toMatchObject(missing);
    expect(await repository.listSequences(theirs.id)).toMatchObject([{ status: "ACTIVE" }]);
    // Their automation is no source for mine either.
    expect((await call(mine.token, "create_sequence", { name: "Mine", steps: now([A]), automationId: theirs.source })).value).toMatchObject({ status: 400, message: "Source automation not found" });
    expect((await call(mine.token, "list_sequences")).value).toEqual({ sequences: [] });

    const free = await shop("plan_free");
    expect(await call(free.token, "create_sequence", { name: "Mine", steps: now([A]) })).toMatchObject({ isError: true, value: { message: expect.stringContaining("Sequences come with the Creator plan") } });
  });
});
