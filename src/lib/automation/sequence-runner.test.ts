import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "../memory-repository";
import { MetaApiError } from "../meta/client";
import type { SequenceStep } from "../repository";
import { sealSecret } from "../security/secrets";
import { processDueSequences, type SequenceRunnerClient } from "./sequence-runner";
import { withoutLinkarLine } from "./linkar-line";

const TOKEN_KEY = "c".repeat(64);
const HOUR = 3_600_000;
const mocks = vi.hoisted(() => ({ monthlyLimit: null as number | null }));
vi.mock("../entitlements/service", () => ({
  getEntitlementService: () => ({ getMonthlyDeliveryLimit: async () => mocks.monthlyLimit }),
}));

let events = 0;

/** One shop with one lead who has just written, in a sequence whose first step is due. */
async function world() {
  const repository = createMemoryRepository();
  const texts: string[] = [];
  const send = vi.fn(async (_connection: unknown, _recipient: string, message: { text: string }) => {
    texts.push(withoutLinkarLine(message.text));
    return { message_id: `mid_${texts.length}` };
  });
  const sweep = (batchSize?: number) =>
    processDueSequences(repository, { client: { sendDirectMessage: send } as SequenceRunnerClient, tokenEncryptionKey: TOKEN_KEY, batchSize });
  const connect = (shop: string, token = sealSecret("token", TOKEN_KEY)) => repository.upsertConnection({
    workspaceId: shop, igUserId: `ig_${shop}`, username: shop, accessTokenEncrypted: token, status: "CONNECTED",
  });
  const write = async (shop: string, person: string) => {
    const at = new Date().toISOString();
    await repository.touchContact(shop, `ig_${shop}`, person, at);
    await repository.recordWebhookEvent(shop, {
      providerEventId: `event_${events += 1}`, eventType: "message.received", receivedAt: at,
      payload: { accountId: `ig_${shop}`, recipientId: person, text: "hi" },
    });
    return (await repository.getContact(shop, `ig_${shop}`, person))!;
  };
  const enroll = async (shop: string, person: string, steps: SequenceStep[], firstDelayHours = 0) => {
    const contact = await write(shop, person);
    const sequence = await repository.createSequence(shop, { name: `${shop} series`, status: "ACTIVE", steps });
    await repository.enrollContactInSequence(shop, sequence.id, contact.id, firstDelayHours, new Date().toISOString());
    return sequence;
  };
  return { repository, texts, send, sweep, connect, write, enroll };
}

const step = (id: string, delayHours: number): SequenceStep => ({ id, delayHours, text: id });

async function later<T>(ms: number, run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + ms);
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => { mocks.monthlyLimit = null; });

describe("a sequence step that cannot go out yet", () => {
  it("waits while the Instagram connection is expired, and goes out after the reconnect", async () => {
    const { repository, texts, sweep, connect, enroll } = await world();
    const connection = await connect("shop");
    await enroll("shop", "lead", [step("now", 0)]);
    await enroll("shop", "lead", [step("in five hours", 5)], 5);
    await repository.updateConnectionStatus(connection.id, "EXPIRED");

    expect(await sweep()).toMatchObject({ sent: 0, cancelled: 0 });
    await connect("shop");
    await later(HOUR, () => sweep());
    expect(texts).toEqual(["now"]);
    await later(6 * HOUR, () => sweep());
    expect(texts).toEqual(["now", "in five hours"]);
  });

  it("also waits when its own send is what finds the connection expired", async () => {
    const { repository, texts, send, sweep, connect, enroll } = await world();
    await connect("shop");
    await enroll("shop", "lead", [step("now", 0)]);
    send.mockRejectedValueOnce(new MetaApiError("Session has expired", 400, true, false, 190));

    expect(await sweep()).toMatchObject({ sent: 0, failed: 1 });
    expect(await repository.findWorkspaceByInstagramAccount("ig_shop")).toBeNull();
    await connect("shop");
    await later(HOUR, () => sweep());
    expect(texts).toEqual(["now"]);
  });

  it("waits while the month's messages are used up, and goes out after an upgrade", async () => {
    const { texts, sweep, connect, enroll } = await world();
    await connect("shop");
    await enroll("shop", "lead", [step("now", 0)]);
    mocks.monthlyLimit = 0;
    expect(await sweep()).toMatchObject({ sent: 0, failed: 1, cancelled: 0 });
    await later(HOUR, () => sweep());
    expect(texts).toEqual([]);

    mocks.monthlyLimit = 10;
    await later(2 * HOUR, () => sweep());
    expect(texts).toEqual(["now"]);
  });

  it("never holds up another customer, even first in line with a token that cannot be read", async () => {
    const { repository, texts, sweep, connect, enroll } = await world();
    await connect("broken", "not a sealed token");
    await enroll("broken", "lead", [step("from broken", 0)]);
    await connect("fine");
    await enroll("fine", "lead", [step("from fine", 0)]);

    expect(await sweep()).toMatchObject({ fetched: 2, sent: 1, failed: 1 });
    expect(texts).toEqual(["from fine"]);
    // Pushed back, not first in line again a minute later.
    expect(await repository.listDueSequenceSends(new Date(Date.now() + 5 * 60_000).toISOString(), 10)).toHaveLength(0);

    await connect("broken");
    await later(HOUR, () => sweep());
    expect(texts).toEqual(["from fine", "from broken"]);
  });

  it("is dropped once Instagram's 24 hours are over, without touching the person's other sequences", async () => {
    const { repository, texts, sweep, connect, write, enroll } = await world();
    const connection = await connect("shop");
    await enroll("shop", "lead", [step("now", 0)]);
    await enroll("shop", "lead", [step("in two days", 23)], 47);
    await repository.updateConnectionStatus(connection.id, "EXPIRED");
    await sweep();
    await connect("shop");

    expect(await later(25 * HOUR, () => sweep())).toMatchObject({ sent: 0, cancelled: 1 });
    await later(46 * HOUR, () => write("shop", "lead"));
    await later(48 * HOUR, () => sweep());
    expect(texts).toEqual(["in two days"]);
  });

  it("spreads the steps quiet hours held back", async () => {
    const { repository, sweep, connect, enroll } = await world();
    await connect("shop");
    for (let person = 0; person < 40; person += 1) await enroll("shop", `lead_${person}`, [step("now", 0)]);
    const hour = new Date().getUTCHours();
    await repository.setMessagingWindow("shop", { startHour: hour, endHour: (hour + 8) % 24, timezone: "UTC" });
    await sweep(100);

    const times = (await repository.listDueSequenceSends(new Date(Date.now() + 12 * HOUR).toISOString(), 100))
      .map((row) => Date.parse(row.enrollment.nextSendAt!));
    expect(times).toHaveLength(40);
    expect(Math.max(...times) - Math.min(...times)).toBeGreaterThan(5 * 60_000);
  });
});

describe("somebody whose turn comes later in the same round", () => {
  /** Two people are due; `before` happens while the first one's message is on its way. */
  async function duringTheRound(before: (repository: Awaited<ReturnType<typeof world>>["repository"], accountId: string, person: string) => Promise<unknown>) {
    const { repository, texts, send, sweep, connect, enroll } = await world();
    await connect("shop");
    await enroll("shop", "asha", [step("to asha", 0)]);
    await enroll("shop", "ravi", [step("to ravi", 0)]);
    send.mockImplementationOnce(async (_connection, _recipient, message) => {
      texts.push(withoutLinkarLine(message.text));
      await before(repository, "ig_shop", "ravi");
      return { message_id: "mid_first" };
    });
    await sweep();
    return { repository, texts, sweep };
  }

  it("gets nothing after a STOP", async () => {
    const { texts, sweep } = await duringTheRound((repository, account, person) => repository.suppressContact("shop", account, person, new Date().toISOString()));
    await later(HOUR, () => sweep());
    expect(texts).toEqual(["to asha"]);
  });

  it("waits when a teammate takes over", async () => {
    const { texts, sweep } = await duringTheRound((repository, account, person) =>
      repository.pauseContactAutomations("shop", account, person, new Date(Date.now() + 2 * HOUR).toISOString(), "manual_reply"));
    await later(HOUR, () => sweep());
    expect(texts).toEqual(["to asha"]);
    await later(4 * HOUR, () => sweep());
    expect(texts).toEqual(["to asha", "to ravi"]);
  });
});

describe("a sequence that was switched off for some hours", () => {
  it("goes on with its own distance between the messages, not with everything it missed at once", async () => {
    const { repository, texts, sweep, connect, enroll } = await world();
    await connect("shop");
    const sequence = await enroll("shop", "lead", [step("one", 0), step("two", 3), step("three", 3), step("four", 3)]);
    await sweep();
    await repository.updateSequence("shop", sequence.id, { status: "PAUSED" });
    await later(12 * HOUR, () => sweep());
    expect(texts).toEqual(["one"]);

    await repository.updateSequence("shop", sequence.id, { status: "ACTIVE" });
    for (let minute = 0; minute < 80; minute += 10) await later(12 * HOUR + minute * 60_000, () => sweep());
    expect(texts).toEqual(["one", "two"]);
    await later(13.6 * HOUR, () => sweep());
    expect(texts).toEqual(["one", "two", "three"]);
    // From here on it is on time again.
    await later(15 * HOUR, () => sweep());
    expect(texts).toEqual(["one", "two", "three"]);
    await later(16.7 * HOUR, () => sweep());
    expect(texts).toEqual(["one", "two", "three", "four"]);
  });
});

describe("editing a sequence people are in", () => {
  async function midway() {
    const everything = await world();
    await everything.connect("shop");
    const sequence = await everything.enroll("shop", "lead", [step("A", 0), step("B", 2), step("C", 2)]);
    await everything.sweep();
    expect(everything.texts).toEqual(["A"]);
    const rest = async () => {
      await later(3 * HOUR, () => everything.sweep());
      await later(6 * HOUR, () => everything.sweep());
      await later(9 * HOUR, () => everything.sweep());
      return everything.texts.slice(1);
    };
    const edit = (steps: SequenceStep[]) => everything.repository.updateSequence("shop", sequence.id, { steps });
    return { ...everything, sequence, rest, edit };
  }

  it("skips nobody when a sent step is removed", async () => {
    const { rest, edit } = await midway();
    await edit([step("B", 2), step("C", 2)]);
    expect(await rest()).toEqual(["B", "C"]);
  });

  it("goes on with what follows when the next step is removed", async () => {
    const { rest, edit } = await midway();
    await edit([step("C", 2)]);
    expect(await rest()).toEqual(["C"]);
  });

  it("sends each message once in the new order", async () => {
    const { rest, edit } = await midway();
    await edit([step("C", 0), step("A", 2), step("B", 2)]);
    expect(await rest()).toEqual(["C", "B"]);
  });

  it("finishes when nothing is left to send", async () => {
    const { repository, sequence, rest, edit } = await midway();
    await edit([step("A", 0)]);
    expect(await rest()).toEqual([]);
    expect(await repository.countEnrollmentsBySequence("shop")).toMatchObject([{ sequenceId: sequence.id, finished: 1 }]);
  });
});
