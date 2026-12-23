import { beforeEach, describe, expect, it, vi } from "vitest";

// --- conformance preamble: only Meta, Redis and BullMQ are faked -----------
vi.mock("server-only", () => ({}));
// Lead webhooks resolve their host before posting; answer without real DNS.
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));
vi.mock("bullmq", async () => (await import("./fakes")).bullmqModule);
vi.mock("ioredis", async () => (await import("./fakes")).ioredisModule);
vi.mock("@/src/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/src/lib/env")>();
  const { conformanceEnv } = await import("./fakes");
  return { ...actual, getServerEnv: () => conformanceEnv(actual.getServerEnv()) };
});
// The real module, minus what has side effects: no health server, and no
// liveness watchdog (a scenario's fake clock could otherwise trip it into
// process.exit).
vi.mock("@/src/lib/worker-health", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/worker-health")>()),
  createWorkerHealthServer: () => ({ listen() {}, unref() {}, close() {} }),
  workerHealthPort: () => 0,
  startLivenessWatchdog: () => () => undefined,
}));
vi.mock("@/src/lib/automation/background-tasks", async () => (await import("./fakes")).backgroundTasksModule);
vi.mock("@/src/lib/entitlements/memory-repository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/src/lib/entitlements/memory-repository")>();
  const { planStore } = await import("./fakes");
  return {
    ...actual,
    // The plan's monthly allowance is whatever the scenario set (null = unlimited).
    createMemoryEntitlementRepository: (seed?: Parameters<typeof actual.createMemoryEntitlementRepository>[0]) => {
      const inner = actual.createMemoryEntitlementRepository(seed);
      return {
        ...inner,
        async getWorkspaceEntitlement(workspaceId: string) {
          const config = await inner.getWorkspaceEntitlement(workspaceId);
          return config && { ...config, plan: { ...config.plan, monthlyDeliveryLimit: planStore.monthlyDeliveryLimit } };
        },
      };
    },
  };
});
vi.mock("@/src/lib/auth/session", async () => ({
  getValidatedSession: async () => (await import("./fakes")).sessionStore.session,
}));
// ---------------------------------------------------------------------------

import { envOverrides, fakeMeta, queueStore } from "./fakes";
import {
  addAutomation,
  deliverInstagram,
  drain,
  IG_ACCOUNT,
  messagePayload,
  person,
  postInstagramWebhook,
  queuedJobs,
  resetWorld,
  runSweep,
  seedWorkspace,
  settle,
  WORKSPACE_ID,
} from "./harness";
import type { AutomationRecord, AutomationRepository } from "../../repository";
import type { FlowDefinitionV1, FlowEmailCapture, EmailCaptureField } from "../types";

/**
 * Lead forms: the promised email and the owner's lead follow the address, not
 * the last answer, and a question somebody left open never eats a later message.
 */
let repository: AutomationRepository;

beforeEach(async () => {
  repository = await resetWorld();
  await seedWorkspace(repository);
});

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NAME: EmailCaptureField = { id: "name", question: "Your name?" };
const PHONE: EmailCaptureField = { id: "phone", question: "Your phone number?", kind: "phone" };

function form(keyword: string, fields: EmailCaptureField[] = [], overrides: Partial<FlowEmailCapture> = {}): FlowDefinitionV1 {
  return {
    version: 1,
    trigger: { type: "message", match: "keyword", keywords: [keyword] },
    conditions: [],
    actions: [{ type: "send_text", text: `About the ${keyword}` }],
    emailCapture: {
      promptText: "What's your email?",
      retryText: "That doesn't look like an email",
      confirmationText: `The ${keyword} is on its way`,
      delivery: { subject: `Your ${keyword}`, message: "Thanks!", linkUrl: `https://example.com/${keyword}` },
      notifyUrl: "https://hooks.example.com/lead",
      ...(fields.length ? { fields } : {}),
      ...overrides,
    },
  };
}
const keywordReply = (keyword: string, text: string): FlowDefinitionV1 => ({
  version: 1, trigger: { type: "message", match: "keyword", keywords: [keyword] }, conditions: [], actions: [{ type: "send_text", text }],
});

const texts = () => fakeMeta.sends().map((call) => call.text);
const hooks = () => fakeMeta.calls.filter((call) => call.host === "hooks.example.com").map((call) => call.body as Record<string, unknown>);
const emails = () => fakeMeta.calls.filter((call) => call.host === "api.resend.com").map((call) => call.body as { to: string[]; subject: string; text: string; reply_to?: string });
const guides = () => emails().filter((email) => email.subject.startsWith("Your "));
const alerts = () => emails().filter((email) => !email.subject.startsWith("Your "));
const contactOf = (sender: string) => repository.getContact(WORKSPACE_ID, IG_ACCOUNT, sender);
const say = (from: string, text: string, at?: number) => deliverInstagram(messagePayload({ from, text, ...(at ? { at } : {}) }));

function turnEmailOn() {
  envOverrides.emailApiKey = "test-key";
  envOverrides.emailFrom = "Linkar <hello@linkar.test>";
}

async function enrolledIn(automation: AutomationRecord) {
  const sequence = await repository.createSequence(WORKSPACE_ID, {
    name: "After the guide",
    sourceAutomationId: automation.id,
    status: "ACTIVE",
    steps: [{ id: "step_1", delayHours: 24, text: "How was it?" }],
  });
  return async () => (await repository.countEnrollmentsBySequence(WORKSPACE_ID)).find((row) => row.sequenceId === sequence.id)?.count ?? 0;
}

describe("someone who leaves their address and then stops", () => {
  beforeEach(turnEmailOn);

  it("gets the promised email at once, and the owner gets the lead", async () => {
    const automation = await addAutomation(repository, "Guide", form("guide", [NAME, PHONE]));
    const enrolled = await enrolledIn(automation);
    const sender = person();
    await say(sender, "guide");
    await say(sender, "asha@example.com");
    await settle();

    expect(texts()).toEqual(["About the guide", "What's your email?", "Your name?"]);
    expect(guides()).toEqual([expect.objectContaining({ to: ["asha@example.com"], subject: "Your guide" })]);
    expect(hooks()).toEqual([expect.objectContaining({ event: "lead.captured", email: "asha@example.com", automationId: automation.id })]);
    expect(hooks()[0]).not.toHaveProperty("fields");
    expect(alerts()).toHaveLength(1);
    expect(await enrolled()).toBe(1);
  });

  it("starts the sequence again with the keyword when it ended early, but lets nobody in who had finished before it existed", async () => {
    const automation = await addAutomation(repository, "Guide", form("guide"));
    const [asha, ravi] = [person(), person()];
    await say(ravi, "guide ravi@example.com");
    const enrolled = await enrolledIn(automation);
    await say(asha, "guide asha@example.com");
    expect(await enrolled()).toBe(1);
    const inIt = async () => (await repository.listDueSequenceSends(new Date(Date.now() + 2 * DAY).toISOString(), 10)).map((row) => row.contact.igScopedUserId);
    expect(await inIt()).toEqual([asha]);

    await repository.cancelEnrollmentsForContact((await contactOf(asha))!.id);
    expect(await inIt()).toEqual([]);
    await say(asha, "guide");
    await say(ravi, "guide");

    expect(await inIt()).toEqual([asha]);
    expect(guides()).toHaveLength(2);
  });

  it("reaches the business by answering that email, when the automation has an address for it", async () => {
    const delivery = { subject: "Your guide", message: "Thanks!" };
    await addAutomation(repository, "Guide", form("guide", [], { delivery: { ...delivery, replyTo: "hello@acme.test" } }));
    await addAutomation(repository, "Menu", form("menu", [], { delivery }));
    for (const text of ["guide asha@example.com", "menu ravi@example.com"]) await say(person(), text);
    await settle();

    // Nobody's own address is given away without being asked: no address, no reply-to.
    expect(guides().map((email) => [email.to[0], email.reply_to])).toEqual([["asha@example.com", "hello@acme.test"], ["ravi@example.com", undefined]]);
  });

  it("counts as a captured address everywhere, while the question is still open", async () => {
    await addAutomation(repository, "Guide", form("guide", [NAME]));
    const sender = person();
    await say(sender, "guide me@example.com");
    expect((await contactOf(sender))?.state).toBe("AWAITING_FIELD");
    expect(await repository.countCapturedContacts(WORKSPACE_ID)).toBe(1);
    expect((await repository.listCapturedContacts(WORKSPACE_ID, 10)).map((lead) => lead.email)).toEqual(["me@example.com"]);
    await settle();
    expect((await repository.listBroadcastRecipients(WORKSPACE_ID, "captured_email", 10)).recipients).toHaveLength(1);
  });

  it("gives the owner the answers so far when the form gives up on a question", async () => {
    await addAutomation(repository, "Guide", form("guide", [NAME, PHONE]));
    const sender = person();
    for (const text of ["guide", "asha@example.com", "Asha", "later", "not now", "nope"]) await say(sender, text);
    expect(texts().slice(3)).toEqual(["Your phone number?", "Your phone number?", "Your phone number?"]);
    expect(hooks()).toEqual([
      expect.objectContaining({ event: "lead.captured" }),
      expect.objectContaining({ event: "lead.updated", email: "asha@example.com", fields: { name: "Asha" } }),
    ]);
    expect(guides()).toHaveLength(1);
    expect((await contactOf(sender))?.state).toBe("CAPTURED");
  });

  it("sends the answers as an update when the form is finished, and nothing twice", async () => {
    const automation = await addAutomation(repository, "Guide", form("guide", [NAME, PHONE]));
    const sender = person();
    for (const text of ["guide", "asha@example.com", "Asha", "98765 43210"]) await say(sender, text);
    await settle();
    expect(texts().at(-1)).toBe("The guide is on its way");
    expect(guides()).toHaveLength(1);
    expect(alerts()).toHaveLength(1);
    const [captured, updated] = hooks();
    expect(hooks()).toHaveLength(2);
    expect(updated).toEqual({
      event: "lead.updated",
      email: "asha@example.com",
      automationId: automation.id,
      automationName: "Guide",
      capturedAt: captured.capturedAt,
      fields: { name: "Asha", phone: "9876543210" },
    });
  });

  it("does the same when the address came with the keyword", async () => {
    await addAutomation(repository, "Guide", form("guide", [NAME]));
    const sender = person();
    await say(sender, "guide please, asha@example.com");
    expect(texts()).toEqual(["About the guide", "Your name?"]);
    expect(guides()).toHaveLength(1);
    expect(hooks()).toHaveLength(1);
    await say(sender, "Asha");
    expect(texts().at(-1)).toBe("The guide is on its way");
    expect(guides()).toHaveLength(1);
    expect(hooks().map((body) => body.event)).toEqual(["lead.captured", "lead.updated"]);
  });

  it("tells the team the answers when there is no webhook to bring them", async () => {
    await addAutomation(repository, "Guide", form("guide", [NAME, PHONE], { notifyUrl: undefined }));
    const sender = person();
    for (const text of ["guide", "asha@example.com", "Asha", "98765 43210"]) await say(sender, text);
    await settle();
    expect(alerts().map((email) => email.text)).toEqual([
      expect.stringContaining("asha@example.com shared their email"),
      expect.stringContaining("asha@example.com completed “Guide” (Asha, 9876543210)"),
    ]);
    expect(guides()).toHaveLength(1);
  });

  it("passes the lead on once when the question has to be sent again", async () => {
    await addAutomation(repository, "Guide", form("guide", [NAME]));
    const sender = person();
    await say(sender, "guide");
    fakeMeta.fail((call) => call.text === "Your name?", { status: 500, error: { message: "try later", code: 2 }, times: 2 });
    await say(sender, "asha@example.com");
    expect(texts().filter((text) => text === "Your name?")).toHaveLength(3);
    expect(guides()).toHaveLength(1);
    expect(hooks()).toHaveLength(1);
    expect((await contactOf(sender))).toMatchObject({ state: "AWAITING_FIELD", awaitingFields: [{ id: "name" }] });
  });

  it("passes the lead on even when the question cannot be sent at all", async () => {
    await addAutomation(repository, "Guide", form("guide", [NAME]));
    const sender = person();
    fakeMeta.fail((call) => call.text === "Your name?", { status: 400, error: { message: "blocked", code: 551 } });
    await say(sender, "guide asha@example.com");
    expect(guides()).toHaveLength(1);
    expect(hooks()).toHaveLength(1);
    expect((await contactOf(sender))?.email).toBe("asha@example.com");
  });

  it("finishes the job when the lead could not be stored the first time", async () => {
    await addAutomation(repository, "Guide", form("guide", [NAME]));
    const sender = person();
    await say(sender, "guide");
    const ensure = repository.ensureOutboundDelivery.bind(repository);
    let broken = 1;
    repository.ensureOutboundDelivery = async (input) => {
      if (input.kind === "LEAD_WEBHOOK" && broken-- > 0) throw new Error("database away");
      return ensure(input);
    };
    await say(sender, "asha@example.com");
    expect(texts()).toEqual(["About the guide", "What's your email?", "Your name?"]);
    expect(guides()).toHaveLength(1);
    expect(hooks()).toHaveLength(1);
    expect((await contactOf(sender))).toMatchObject({ state: "AWAITING_FIELD", awaitingFields: [{ id: "name" }] });
    await say(sender, "Asha");
    expect((await contactOf(sender))?.fields).toEqual({ name: "Asha" });
  });

  it("completes a form that began before this release: the lead goes out with its answers, once", async () => {
    const automation = await addAutomation(repository, "Guide", form("guide", [NAME]));
    const sender = person();
    const at = new Date(Date.now() - HOUR).toISOString();
    await repository.touchContact(WORKSPACE_ID, IG_ACCOUNT, sender, at);
    await repository.captureContactEmail(WORKSPACE_ID, IG_ACCOUNT, sender, "asha@example.com", at, automation.id);
    await repository.beginContactFieldCollection(WORKSPACE_ID, IG_ACCOUNT, sender, [NAME], automation.id, at);
    await say(sender, "Asha");
    await settle();
    expect(guides()).toHaveLength(1);
    expect(hooks()).toEqual([expect.objectContaining({ event: "lead.captured", email: "asha@example.com", fields: { name: "Asha" } })]);
    expect(alerts()).toHaveLength(1);
  });
});

describe("someone whose address is already known", () => {
  beforeEach(turnEmailOn);

  it("gets the second guide without being asked for the email again", async () => {
    await addAutomation(repository, "Guide", form("guide"));
    const catalogue = await addAutomation(repository, "Catalogue", form("catalogue"));
    const enrolled = await enrolledIn(catalogue);
    const sender = person();
    await say(sender, "guide");
    await say(sender, "asha@example.com");
    await say(sender, "catalogue");
    await settle();
    expect(texts().slice(3)).toEqual(["About the catalogue", "The catalogue is on its way"]);
    expect(guides().map((email) => [email.to[0], email.subject])).toEqual([["asha@example.com", "Your guide"], ["asha@example.com", "Your catalogue"]]);
    expect(hooks().at(-1)).toMatchObject({ event: "lead.captured", email: "asha@example.com", automationName: "Catalogue" });
    expect(alerts()).toHaveLength(2);
    expect(await enrolled()).toBe(1);
  });

  it("is asked only the other questions, and gets the email right away", async () => {
    await addAutomation(repository, "Guide", form("guide"));
    await addAutomation(repository, "Catalogue", form("catalogue", [PHONE]));
    const sender = person();
    await say(sender, "guide asha@example.com");
    await say(sender, "catalogue");
    expect(texts().slice(2)).toEqual(["About the catalogue", "Your phone number?"]);
    expect(guides().at(-1)).toMatchObject({ to: ["asha@example.com"], subject: "Your catalogue" });
    await say(sender, "98765 43210");
    expect(texts().at(-1)).toBe("The catalogue is on its way");
    expect(hooks().at(-1)).toMatchObject({ event: "lead.updated", automationName: "Catalogue", fields: { phone: "9876543210" } });
    expect(guides()).toHaveLength(2);
  });

  it("gets the opening message alone when they ask for the same thing again, as before", async () => {
    await addAutomation(repository, "Guide", form("guide", [NAME]));
    const sender = person();
    for (const text of ["guide", "asha@example.com", "Asha"]) await say(sender, text);
    const before = texts().length;
    await say(sender, "guide", Date.now() + 5_000);
    expect(texts().slice(before)).toEqual(["About the guide"]);
    expect(guides()).toHaveLength(1);
    expect(hooks()).toHaveLength(2);
  });

  it("is not asked the questions of a form without an email or webhook a second time", async () => {
    await addAutomation(repository, "Guide", form("guide"));
    await addAutomation(repository, "Event", form("event", [NAME], { delivery: undefined, notifyUrl: undefined }));
    const sender = person();
    for (const text of ["guide asha@example.com", "event", "Asha"]) await say(sender, text);
    const before = texts().length;
    await say(sender, "event", Date.now() + 5_000);
    expect(texts().slice(before)).toEqual(["About the event"]);
  });

  it("gets each message once when Meta fails halfway", async () => {
    await addAutomation(repository, "Guide", form("guide"));
    await addAutomation(repository, "Catalogue", form("catalogue", [PHONE]));
    const sender = person();
    await say(sender, "guide asha@example.com");
    fakeMeta.fail((call) => call.text === "Your phone number?", { status: 500, error: { message: "try later", code: 2 } });
    await say(sender, "catalogue");
    expect(texts().slice(2)).toEqual(["About the catalogue", "Your phone number?", "Your phone number?"]);
    expect(guides().map((email) => email.subject)).toEqual(["Your guide", "Your catalogue"]);
    expect(await contactOf(sender)).toMatchObject({ state: "AWAITING_FIELD", awaitingFields: [{ id: "phone" }] });
  });

  it("gets the email at the address in the message, when they write another one", async () => {
    await addAutomation(repository, "Guide", form("guide"));
    await addAutomation(repository, "Catalogue", form("catalogue"));
    const sender = person();
    await say(sender, "guide old@example.com");
    await say(sender, "catalogue new@example.com");
    expect(guides().map((email) => email.to[0])).toEqual(["old@example.com", "new@example.com"]);
    expect((await contactOf(sender))?.email).toBe("new@example.com");
  });
});

describe("a form with a daily limit", () => {
  it("is finished by everyone who started it, also on a day that is already full", async () => {
    turnEmailOn();
    await addAutomation(repository, "Guide", { ...form("guide", [NAME]), dailySendLimit: 1 });
    const [asha, ravi] = [person(), person()];
    await say(asha, "guide");
    await say(ravi, "guide");
    expect(texts()).toEqual(["About the guide", "What's your email?"]);

    await say(asha, "not an address");
    await say(asha, "asha@example.com");
    await say(asha, "Asha");
    expect(texts().slice(2)).toEqual(["That doesn't look like an email", "Your name?", "The guide is on its way"]);
    expect(guides()).toHaveLength(1);
    expect(await contactOf(asha)).toMatchObject({ state: "CAPTURED", email: "asha@example.com" });
  });
});

describe("a question somebody left open", () => {
  it("is dropped after 24 hours, and the message gets its normal answer", async () => {
    turnEmailOn();
    await addAutomation(repository, "Guide", form("guide", [NAME, PHONE]));
    await addAutomation(repository, "Order", keywordReply("where is my order", "We'll check"));
    const sender = person();
    const start = Date.now() - 30 * DAY;
    for (const text of ["guide", "asha@example.com", "Asha"]) await say(sender, text);
    await openedAt(sender, start);
    await say(sender, "Hi, where is my order?");
    expect(texts().at(-1)).toBe("We'll check");
    expect(await contactOf(sender)).toMatchObject({ state: "CAPTURED", fields: { name: "Asha" } });
    expect(hooks().at(-1)).toMatchObject({ event: "lead.updated", fields: { name: "Asha" } });
  });

  it("no longer tells people weeks later that their message is not an email", async () => {
    await addAutomation(repository, "Guide", form("guide"));
    const sender = person();
    await say(sender, "guide");
    await openedAt(sender, Date.now() - 21 * DAY);
    await say(sender, "hello again");
    expect(texts()).toHaveLength(2);
  });

  it.each([
    ["the evening after", 25, ["asha@example.com"]],
    ["weeks later, in a sentence", 21 * 24, ["Sorry, just saw this. asha@example.com"]],
    ["in a message of its own after an apology", 49, ["Sorry for the delay!", "asha@example.com"]],
  ])("still takes the email address when it comes %s", async (_when, hours, answers) => {
    await addAutomation(repository, "Guide", form("guide"));
    await addAutomation(repository, "Anything else", { ...keywordReply("x", "We'll get back to you"), trigger: { type: "message", match: "any", keywords: [] } });
    const sender = person();
    await say(sender, "guide");
    await openedAt(sender, Date.now() - hours * HOUR);
    for (const text of answers) await say(sender, text);
    expect(texts().at(-1)).toBe("The guide is on its way");
    expect(texts().filter((text) => text === "We'll get back to you")).toHaveLength(answers.length - 1);
    expect(await contactOf(sender)).toMatchObject({ state: "CAPTURED", email: "asha@example.com" });
    expect(hooks()).toMatchObject([{ event: "lead.captured", email: "asha@example.com" }]);
  });

  it("starts the form again for somebody who comes back with its keyword", async () => {
    await addAutomation(repository, "Guide", form("guide"));
    const sender = person();
    await say(sender, "guide");
    await openedAt(sender, Date.now() - 3 * DAY);
    await say(sender, "guide");
    expect(texts().slice(-2)).toEqual(["About the guide", "What's your email?"]);
    await say(sender, "I don't have one");
    expect(texts().at(-1)).toBe("That doesn't look like an email");
  });

  it("does not wait for the address any more once another form has it", async () => {
    await addAutomation(repository, "Guide", form("guide"));
    await addAutomation(repository, "Catalogue", { ...form("catalogue"), trigger: { type: "story_reply", match: "any", keywords: [] } });
    const sender = person();
    await say(sender, "guide");
    await openedAt(sender, Date.now() - 3 * DAY);
    await repository.captureContactEmail(WORKSPACE_ID, IG_ACCOUNT, sender, "asha@example.com", new Date().toISOString());
    await deliverInstagram(messagePayload({ from: sender, text: "love this", storyId: "story_1" }));
    expect(texts().at(-1)).toBe("The catalogue is on its way");
    expect((await contactOf(sender))?.state).toBe("CAPTURED");
  });

  it.each([
    ["a phone number", PHONE, "+91 98765 43210", { phone: "+919876543210" }],
    ["a number on its own", { id: "people", question: "How many people?", kind: "number" } as const, "12", { people: "12" }],
  ])("still takes %s the day after", async (_label, field, answer, fields) => {
    await addAutomation(repository, "Guide", form("guide", [field]));
    const sender = person();
    await say(sender, "guide asha@example.com");
    await openedAt(sender, Date.now() - 25 * HOUR);
    await say(sender, answer);
    expect(texts().at(-1)).toBe("The guide is on its way");
    expect((await contactOf(sender))?.fields).toEqual(fields);
  });

  it("does not take a number in a question of theirs for the answer the day after", async () => {
    await addAutomation(repository, "Guide", form("guide", [{ id: "people", question: "How many people?", kind: "number" }]));
    await addAutomation(repository, "Delivery", keywordReply("delivery", "We deliver everywhere"));
    const sender = person();
    await say(sender, "guide asha@example.com");
    await openedAt(sender, Date.now() - 25 * HOUR);
    await say(sender, "is delivery free above 500?");
    expect(texts().at(-1)).toBe("We deliver everywhere");
    expect((await contactOf(sender))?.fields ?? {}).toEqual({});
  });

  it("still takes an answer that comes the same day", async () => {
    await addAutomation(repository, "Guide", form("guide"));
    const sender = person();
    await say(sender, "guide");
    await openedAt(sender, Date.now() - 20 * HOUR);
    await say(sender, "asha@example.com");
    expect(texts().at(-1)).toBe("The guide is on its way");
  });

  it("counts the 24 hours from the last question, not the first", async () => {
    await addAutomation(repository, "Guide", form("guide", [NAME, PHONE]));
    const sender = person();
    await say(sender, "guide asha@example.com");
    await openedAt(sender, Date.now() - 20 * HOUR);
    await say(sender, "Asha");
    expect(Date.parse((await contactOf(sender))!.awaitingSince!)).toBeGreaterThan(Date.now() - HOUR);
    await openedAt(sender, Date.now() - 20 * HOUR);
    await say(sender, "later");
    expect(Date.parse((await contactOf(sender))!.awaitingSince!)).toBeGreaterThan(Date.now() - HOUR);
  });

  it("lets another automation's exact keyword through, and stays open", async () => {
    await addAutomation(repository, "Guide", form("guide", [NAME]));
    await addAutomation(repository, "Price", keywordReply("price", "It is ₹500"));
    const sender = person();
    await say(sender, "guide asha@example.com");
    await say(sender, "PRICE??");
    expect(texts().at(-1)).toBe("It is ₹500");
    await say(sender, "Asha");
    expect(texts().at(-1)).toBe("The guide is on its way");
    expect((await contactOf(sender))?.fields).toEqual({ name: "Asha" });
  });

  it("does the same while it waits for the email", async () => {
    await addAutomation(repository, "Guide", form("guide"));
    await addAutomation(repository, "Price", keywordReply("price", "It is ₹500"));
    const sender = person();
    await say(sender, "guide");
    await say(sender, "price");
    expect(texts().at(-1)).toBe("It is ₹500");
    await say(sender, "asha@example.com");
    expect(texts().at(-1)).toBe("The guide is on its way");
  });

  it.each([
    ["the number asked for", { id: "people", question: "How many people?", kind: "number" } as const, "2", { people: "2" }],
    ["yes", { id: "window", question: "By the window?" }, "Yes!", { window: "Yes!" }],
  ])("keeps an answer that is exactly another automation's keyword when it is %s", async (_label, field, answer, fields) => {
    await addAutomation(repository, "Guide", form("guide", [field]));
    await addAutomation(repository, "Menu", { ...keywordReply("2", "Our address: MG Road"), trigger: { type: "message", match: "keyword", keywords: ["2", "yes"] } });
    const sender = person();
    await say(sender, "guide asha@example.com");
    await say(sender, answer);
    expect(texts().at(-1)).toBe("The guide is on its way");
    expect((await contactOf(sender))?.fields).toEqual(fields);
    await say(sender, answer);
    expect(texts().at(-1)).toBe("Our address: MG Road");
  });

  it("keeps an answer that only contains another automation's keyword", async () => {
    await addAutomation(repository, "Guide", form("guide", [{ id: "wish", question: "What would you like to know?" }]));
    await addAutomation(repository, "Price", keywordReply("price", "It is ₹500"));
    const sender = person();
    await say(sender, "guide asha@example.com");
    await say(sender, "the price of the blue one");
    expect(texts().at(-1)).toBe("The guide is on its way");
    expect((await contactOf(sender))?.fields).toEqual({ wish: "the price of the blue one" });
  });

  it("makes room for a second form, and the first owner still gets the answers", async () => {
    turnEmailOn();
    await addAutomation(repository, "Guide", form("guide", [NAME, PHONE]));
    await addAutomation(repository, "Catalogue", form("catalogue", [{ id: "city", question: "Which city?" }]));
    const sender = person();
    for (const text of ["guide asha@example.com", "Asha", "catalogue", "Pune"]) await say(sender, text);
    expect(texts().slice(-3)).toEqual(["About the catalogue", "Which city?", "The catalogue is on its way"]);
    expect(hooks().filter((body) => body.event === "lead.updated").map((body) => [body.automationName, body.fields])).toEqual([
      ["Guide", { name: "Asha" }],
      ["Catalogue", { city: "Pune" }],
    ]);
  });

  it("does not take a photo for an answer", async () => {
    await addAutomation(repository, "Guide", form("guide", [NAME]));
    const sender = person();
    await say(sender, "guide asha@example.com");
    await deliverInstagram(messagePayload({ from: sender, attachments: [{ type: "image", payload: { url: "https://lookaside.fbsbx.com/photo" } }] }));
    expect(texts().slice(-2)).toEqual(["Your name?", "Your name?"]);
    await say(sender, "Asha");
    expect((await contactOf(sender))?.fields).toEqual({ name: "Asha" });
  });

  it("lets normal automations answer once the form's automation is off", async () => {
    const automation = await addAutomation(repository, "Guide", form("guide", [NAME]));
    await addAutomation(repository, "Price", keywordReply("price", "It is ₹500"));
    const sender = person();
    await say(sender, "guide asha@example.com");
    await repository.updateAutomation(WORKSPACE_ID, automation.id, { status: "PAUSED" });
    await say(sender, "what is the price");
    expect(texts().at(-1)).toBe("It is ₹500");
  });
});

/** Moves the open question back in time, as if it was asked then. */
async function openedAt(sender: string, at: number) {
  const contact = (await contactOf(sender))!;
  const iso = new Date(at).toISOString();
  if (contact.state === "AWAITING_FIELD") {
    await repository.beginContactFieldCollection(WORKSPACE_ID, IG_ACCOUNT, sender, contact.awaitingFields!, contact.awaitingAutomationId!, iso);
  } else {
    await repository.setContactAwaitingEmail(WORKSPACE_ID, IG_ACCOUNT, sender, contact.awaitingAutomationId!, iso);
  }
}

describe("what counts as an answer", () => {
  const stoppable: EmailCaptureField = { id: "wish", question: "Anything else?", exitKeywords: ["no", "skip", "no thanks"] };
  const wishes = () => addAutomation(repository, "Guide", form("guide", [stoppable, NAME], { exitText: "All right!" }));

  it.each(["I don't know", "Nokia 3310", "Not sure, another one please", "नोट"])("%s does not end the form", async (answer) => {
    await wishes();
    const sender = person();
    await say(sender, "guide asha@example.com");
    await say(sender, answer);
    expect(texts().at(-1)).toBe("Your name?");
    expect((await contactOf(sender))?.fields).toEqual({ wish: answer });
  });

  it.each(["no", "No!", "NO THANKS 🙏", "skip."])("%s ends it, and is not kept as the answer", async (answer) => {
    await wishes();
    const sender = person();
    await say(sender, "guide asha@example.com");
    await say(sender, answer);
    expect(texts().at(-1)).toBe("All right!");
    expect((await contactOf(sender))).toMatchObject({ state: "CAPTURED", fields: { wish: "" } });
  });

  it("reads the phone number out of a sentence", async () => {
    await addAutomation(repository, "Guide", form("guide", [PHONE]));
    const sender = person();
    await say(sender, "guide asha@example.com");
    await say(sender, "call after 6pm on 98765 43210");
    expect((await contactOf(sender))?.fields).toEqual({ phone: "9876543210" });
  });
});

describe("telling the team about a lead", () => {
  it("sends one email to all managers together, not one each", async () => {
    turnEmailOn();
    await repository.addMember(WORKSPACE_ID, "second@studio.test", "ADMIN");
    await addAutomation(repository, "Guide", form("guide"));
    const sender = person();
    await say(sender, "guide");
    await say(sender, "asha@example.com");
    await settle();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].to.length).toBeGreaterThan(1);
    expect(alerts()[0].text).toContain("asha@example.com");
  });
});

describe("a lead on its way to the customer's own system", () => {
  const isHook = (call: { host: string }) => call.host === "hooks.example.com";
  const leadJob = () => queuedJobs("lead-delivery").find((job) => job.data.kind === "LEAD_WEBHOOK")!;
  const ledger = async () => (await repository.getOutboundDelivery(leadJob().data.deliveryKey as string))!;
  const leaveAddress = async () => {
    await addAutomation(repository, "Guide", form("guide", [], { delivery: undefined }));
    const sender = person();
    await say(sender, "guide");
    await say(sender, "asha@example.com");
  };

  it("arrives once when that system is back, however long it was down", async () => {
    fakeMeta.fail(isHook, { status: 503, times: 11 });
    await leaveAddress();
    expect(leadJob()).toMatchObject({ state: "completed", attemptsMade: 11 });
    expect(hooks()).toHaveLength(12);
    expect(await ledger()).toMatchObject({ state: "SENT", attemptCount: 12 });
    await drain();
    expect(hooks()).toHaveLength(12);
  });

  it("is not tried again when that system refuses it", async () => {
    fakeMeta.fail(isHook, { status: 404, times: 99 });
    await leaveAddress();
    expect(hooks()).toHaveLength(1);
    expect(await ledger()).toMatchObject({ state: "FAILED", retryable: false, lastError: "Lead webhook returned HTTP 404" });
  });

  it("is given three times to a system that takes it and never answers, and then needs a look", async () => {
    fakeMeta.fail(isHook, { status: 0, network: true, times: 99 });
    await leaveAddress();
    expect(hooks()).toHaveLength(3);
    expect(leadJob()).toMatchObject({ state: "completed", attemptsMade: 2 });
    expect(await ledger()).toMatchObject({ state: "UNKNOWN" });
  });

  it("still arrives when the worker stopped in the middle of sending it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let stopped = false;
      vi.stubGlobal("fetch", (url: URL | string, init: RequestInit) => {
        if (stopped || new URL(url).hostname !== "hooks.example.com") return fakeMeta.fetch(url, init);
        stopped = true;
        return new Promise(() => undefined);
      });
      await addAutomation(repository, "Guide", form("guide", [], { delivery: undefined }));
      const sender = person();
      await say(sender, "guide");
      await postInstagramWebhook(messagePayload({ from: sender, text: "asha@example.com" }));
      await drain({ maxRuns: 1 });
      void queueStore.processors.get(leadJob().queueName)!(leadJob(), "conformance-token");
      await vi.waitFor(() => expect(stopped).toBe(true));

      // The queue hands the job to the next worker while the first one's claim still stands.
      await drain({ maxRuns: 1 });
      expect(leadJob()).toMatchObject({ state: "waiting", attemptsMade: 1 });
      // The sweep gives up on a message cut off like this, but not on a lead.
      vi.setSystemTime(Date.now() + 45_000);
      await runSweep("Delivery reconciliation");
      expect(await ledger()).toMatchObject({ state: "FAILED", retryable: true });
      await drain();
      expect(await ledger()).toMatchObject({ state: "SENT" });
      expect(hooks()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
