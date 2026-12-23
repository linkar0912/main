import { describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "../memory-repository";
import { sealSecret } from "../security/secrets";
import { MetaApiError } from "../meta/client";
import { processDueSequences, type SequenceRunnerClient } from "./sequence-runner";

const TOKEN_KEY = "b".repeat(64);

let inboundEvents = 0;
/** Records an inbound DM from the person, the event that opens Meta's 24-hour window. */
async function recordInboundDm(
  repository: ReturnType<typeof createMemoryRepository>,
  recipientId: string,
  receivedAt: string,
) {
  inboundEvents += 1;
  await repository.recordWebhookEvent("workspace_a", {
    providerEventId: `inbound_${inboundEvents}`,
    eventType: "message.received",
    receivedAt,
    payload: { accountId: "ig_1", recipientId, text: "hi" },
  });
}

async function sequenceHarness(lastInboundAt: string | null = new Date().toISOString()) {
  const repository = createMemoryRepository();
  await repository.upsertConnection({
    workspaceId: "workspace_a",
    igUserId: "ig_1",
    username: "creator",
    accessTokenEncrypted: sealSecret("access-token", TOKEN_KEY),
    status: "CONNECTED",
  });
  await repository.touchContact("workspace_a", "ig_1", "lead_1", new Date().toISOString());
  if (lastInboundAt) await recordInboundDm(repository, "lead_1", lastInboundAt);
  const contact = await repository.getContact("workspace_a", "ig_1", "lead_1");
  if (!contact) throw new Error("contact missing");
  const sequence = await repository.createSequence("workspace_a", {
    name: "Nurture",
    status: "ACTIVE",
    steps: [{ id: "step_1", delayHours: 0, text: "Hello once" }],
  });
  await repository.enrollContactInSequence(
    "workspace_a",
    sequence.id,
    contact.id,
    0,
    new Date().toISOString(),
  );
  const client: SequenceRunnerClient = {
    sendDirectMessage: vi.fn().mockResolvedValue({ message_id: "message_1" }),
  };
  const options = { client, tokenEncryptionKey: TOKEN_KEY, claimLeaseMs: 30_000 };
  return { repository, client, options };
}

describe("sequence delivery claims", () => {
  it("allows one provider call across concurrent due sweeps", async () => {
    const { repository, client, options } = await sequenceHarness();

    await Promise.all([
      processDueSequences(repository, options),
      processDueSequences(repository, options),
    ]);

    expect(client.sendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it("retries enrollment advancement without resending a SENT step", async () => {
    const { repository, client, options } = await sequenceHarness();
    const advance = repository.advanceSequenceEnrollment.bind(repository);
    repository.advanceSequenceEnrollment = vi.fn()
      .mockRejectedValueOnce(new Error("database unavailable"))
      .mockImplementation(advance);

    expect(await processDueSequences(repository, options)).toMatchObject({ sent: 1, failed: 1 });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 20 * 60_000);
      await processDueSequences(repository, options);
    } finally {
      vi.useRealTimers();
    }

    expect(client.sendDirectMessage).toHaveBeenCalledTimes(1);
    expect(await repository.countEnrollmentsBySequence("workspace_a")).toMatchObject([{ finished: 1 }]);
  });

  it("cancels the enrollment after a terminal provider rejection", async () => {
    const { repository, client, options } = await sequenceHarness();
    vi.mocked(client.sendDirectMessage).mockRejectedValue(new MetaApiError("Meta 400", 400, true));

    const result = await processDueSequences(repository, options);

    expect(result.failed).toBe(1);
    const due = await repository.listDueSequenceSends(
      new Date(Date.now() + 86_400_000).toISOString(),
      10,
    );
    expect(due).toHaveLength(0);
  });

  it("cancels only the failing enrollment, not the contact's other sequences", async () => {
    const { repository, client, options } = await sequenceHarness();
    const contact = (await repository.getContact("workspace_a", "ig_1", "lead_1"))!;
    const other = await repository.createSequence("workspace_a", {
      name: "Onboarding",
      status: "ACTIVE",
      steps: [{ id: "other_step", delayHours: 0, text: "Welcome aboard" }],
    });
    await repository.enrollContactInSequence("workspace_a", other.id, contact.id, 1, new Date().toISOString());
    vi.mocked(client.sendDirectMessage).mockRejectedValue(new MetaApiError("Meta 400", 400, true));

    await processDueSequences(repository, options);

    const later = await repository.listDueSequenceSends(new Date(Date.now() + 2 * 3_600_000).toISOString(), 10);
    expect(later.map((row) => row.sequence.id)).toEqual([other.id]);
  });

  it("never rewinds an enrollment another replica already advanced", async () => {
    const { repository } = await sequenceHarness();
    const [due] = await repository.listDueSequenceSends(new Date().toISOString(), 10);
    const enrollmentId = due!.enrollment.id;

    expect(await repository.advanceSequenceEnrollment(enrollmentId, 1, null, 0)).toBe(true);
    // A slower sweep still holding step 0 tries to reschedule it.
    expect(await repository.advanceSequenceEnrollment(
      enrollmentId,
      0,
      new Date(Date.now() + 60_000).toISOString(),
      0,
    )).toBe(false);
    expect(await repository.listDueSequenceSends(new Date(Date.now() + 3_600_000).toISOString(), 10)).toHaveLength(0);
  });

  it("skips suspended workspaces and takes the earliest-due rows first", async () => {
    const { repository } = await sequenceHarness();
    await repository.touchContact("workspace_a", "ig_1", "lead_2", new Date().toISOString());
    const early = (await repository.getContact("workspace_a", "ig_1", "lead_2"))!;
    const sequence = await repository.createSequence("workspace_a", {
      name: "Earlier",
      status: "ACTIVE",
      steps: [{ id: "early_step", delayHours: 0, text: "Hi" }],
    });
    await repository.enrollContactInSequence("workspace_a", sequence.id, early.id, 0, new Date(Date.now() - 3_600_000).toISOString());

    const [first] = await repository.listDueSequenceSends(new Date().toISOString(), 1);
    expect(first!.contact.igScopedUserId).toBe("lead_2");

    await repository.ensureWorkspace("workspace_a", "owner@example.com", "user-1");
    await repository.setWorkspaceLifecycle("workspace_a", {
      status: "SUSPENDED", reason: "test", actorUserId: "admin", at: new Date().toISOString(),
    });
    expect(await repository.listDueSequenceSends(new Date().toISOString(), 10)).toHaveLength(0);
  });

  it("backs a retryable failure off instead of leaving it at the head of the due queue", async () => {
    const { repository, client, options } = await sequenceHarness();
    vi.mocked(client.sendDirectMessage).mockRejectedValue(new MetaApiError("Meta 503", 503, true));

    const result = await processDueSequences(repository, options);

    expect(result).toMatchObject({ fetched: 1, failed: 1 });
    expect(await repository.listDueSequenceSends(new Date().toISOString(), 10)).toHaveLength(0);
    const later = await repository.listDueSequenceSends(new Date(Date.now() + 5 * 60_000).toISOString(), 10);
    expect(later).toHaveLength(1);
    expect(later[0]!.enrollment.currentStepIndex).toBe(0);
  });

  it("schedules the next step from the due step's nextSendAt, not wall-clock now", async () => {
    const repository = createMemoryRepository();
    await repository.upsertConnection({
      workspaceId: "workspace_a",
      igUserId: "ig_1",
      username: "creator",
      accessTokenEncrypted: sealSecret("access-token", TOKEN_KEY),
      status: "CONNECTED",
    });
    await repository.touchContact("workspace_a", "ig_1", "lead_1", new Date().toISOString());
    await recordInboundDm(repository, "lead_1", new Date().toISOString());
    const contact = await repository.getContact("workspace_a", "ig_1", "lead_1");
    if (!contact) throw new Error("contact missing");
    const sequence = await repository.createSequence("workspace_a", {
      name: "Nurture",
      status: "ACTIVE",
      steps: [
        { id: "step_1", delayHours: 0, text: "Hello" },
        { id: "step_2", delayHours: 24, text: "Follow up" },
      ],
    });
    const pastDue = new Date(Date.now() - 2 * 3_600_000).toISOString();
    await repository.enrollContactInSequence("workspace_a", sequence.id, contact.id, 0, pastDue);

    const client: SequenceRunnerClient = {
      sendDirectMessage: vi.fn().mockResolvedValue({ message_id: "message_1" }),
    };
    const options = { client, tokenEncryptionKey: TOKEN_KEY, claimLeaseMs: 30_000 };

    const result = await processDueSequences(repository, options);
    expect(result.sent).toBe(1);

    const after = await repository.listDueSequenceSends(new Date(Date.now() + 86_400_000).toISOString(), 10);
    expect(after).toHaveLength(1);
    const nextSendAt = after[0]!.enrollment.nextSendAt;
    expect(nextSendAt).toBeDefined();
    // base (2h ago) + 24h delay = 22h from now, not 24h from now.
    const expected = Date.parse(pastDue) + 24 * 3_600_000;
    expect(Math.abs(Date.parse(nextSendAt!) - expected)).toBeLessThan(5_000);
    expect(Date.parse(nextSendAt!)).toBeLessThan(Date.now() + 24 * 3_600_000);
  });
});

describe("sequence window re-check", () => {
  it("cancels when the last inbound DM is over 24 hours old, even with a fresh lastSeenAt", async () => {
    // touchContact (lastSeenAt) is now; the person's last DM was 25 hours ago.
    const { repository, client, options } = await sequenceHarness(
      new Date(Date.now() - 25 * 3_600_000).toISOString(),
    );

    const result = await processDueSequences(repository, options);

    expect(result).toMatchObject({ sent: 0, cancelled: 1 });
    expect(client.sendDirectMessage).not.toHaveBeenCalled();
    expect(await repository.listDueSequenceSends(new Date(Date.now() + 86_400_000).toISOString(), 10)).toHaveLength(0);
  });

  it("cancels when no inbound DM is on record", async () => {
    const { repository, client, options } = await sequenceHarness(null);

    const result = await processDueSequences(repository, options);

    expect(result).toMatchObject({ sent: 0, cancelled: 1 });
    expect(client.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("sends when the last inbound DM is inside the window", async () => {
    const { repository, client, options } = await sequenceHarness(
      new Date(Date.now() - 23 * 3_600_000).toISOString(),
    );

    const result = await processDueSequences(repository, options);

    expect(result).toMatchObject({ sent: 1, cancelled: 0 });
    expect(client.sendDirectMessage).toHaveBeenCalledTimes(1);
  });
});
