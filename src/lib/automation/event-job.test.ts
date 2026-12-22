import { beforeEach, expect, it, vi } from "vitest";

const reopen = vi.hoisted(() => vi.fn());
vi.mock("../admin/operations/event-replay", () => ({ reopenForReplay: reopen }));

const { createMemoryRepository } = await import("../memory-repository");
const { runEventJob } = await import("./event-job");

const event = { id: "comment-1" };
const store = async (repository: ReturnType<typeof createMemoryRepository>) => repository.recordWebhookEvent("w1", { providerEventId: event.id, eventType: "comment.created", receivedAt: "2026-12-20T10:00:00.000Z", payload: {} });
const handledAt = async (repository: ReturnType<typeof createMemoryRepository>) => (await repository.listRecentWebhookEvents("w1", 1))[0].processedAt;
beforeEach(() => reopen.mockReset());

it("writes down when an event was handled, once it is stored", async () => {
  const repository = createMemoryRepository();
  await expect(runEventJob(event, repository, async (onEventStored) => { onEventStored("w1", store(repository)); return "done"; })).resolves.toBe("done");
  expect(await handledAt(repository)).toEqual(expect.any(String));
  expect(reopen).not.toHaveBeenCalled();
});

it("leaves an event open when its job failed and will be tried again", async () => {
  const repository = createMemoryRepository();
  await expect(runEventJob(event, repository, async (onEventStored) => { onEventStored("w1", store(repository)); throw new Error("Meta is down"); })).rejects.toThrow("Meta is down");
  expect(await handledAt(repository)).toBeUndefined();
});

it("does not fail a job, and so repeat it, because the note could not be written", async () => {
  const repository = createMemoryRepository();
  vi.spyOn(repository, "markWebhookEventProcessed").mockRejectedValue(new Error("database is busy"));
  await expect(runEventJob(event, repository, async (onEventStored) => { onEventStored("w1", store(repository)); return 1; })).resolves.toBe(1);
});

it("makes room for what a replay repeats before the event is handled", async () => {
  const rows = { runIds: ["run"], deliveryIds: ["send"], participants: [] };
  const handle = vi.fn(async () => undefined);
  await runEventJob({ ...event, linkarReplay: rows }, createMemoryRepository(), handle);
  expect(reopen).toHaveBeenCalledWith(rows);
  expect(reopen).toHaveBeenCalledBefore(handle);
});
