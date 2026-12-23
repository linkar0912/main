import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "../memory-repository";
import { processDataDeletion, processDataDeletionJob, sweepDataDeletions } from "./deletion-requests";

const definition = {
  version: 1 as const,
  trigger: { type: "comment" as const, keywords: ["guide"], match: "any" as const, mediaIds: [] },
  conditions: [],
  actions: [{ type: "private_reply" as const, text: "Here you go" }],
};
const purge = vi.fn(async () => undefined);

async function open(repository: ReturnType<typeof createMemoryRepository>, metaUserId: string, code = "code_1", provider: "INSTAGRAM" | "FACEBOOK" = "INSTAGRAM") {
  await repository.openDataDeletion({ provider, metaUserId, confirmationCode: code, signedRequestHash: `hash_${code}` });
}

/** One Instagram account with everything Linkar stores for one. */
async function seedAccount(repository: ReturnType<typeof createMemoryRepository>) {
  const connection = await repository.upsertConnection({
    workspaceId: "ws_1", igUserId: "ig_1", appScopedUserId: "app_1", username: "one", accessTokenEncrypted: "sealed", status: "CONNECTED",
  });
  const automation = await repository.createAutomation("ws_1", { name: "Pinned", definition, instagramAccountId: "ig_1" });
  await repository.updateAutomation("ws_1", automation.id, { status: "ACTIVE" });
  await repository.snapshotAutomation("ws_1", automation.id);
  await repository.touchContact("ws_1", "ig_1", "person_1", new Date().toISOString());
  await repository.recordMessagingOptOut({ workspaceId: "ws_1", instagramAccountId: "ig_1", igScopedUserId: "person_2", source: "stop", optedOutAt: new Date().toISOString() });
  await repository.recordWebhookEvent("ws_1", { providerEventId: "mid_1", eventType: "message.received", receivedAt: new Date().toISOString(), payload: { accountId: "ig_1", recipientId: "person_1", text: "hello" } });
  await repository.ensureOutboundDelivery({ deliveryKey: "delivery_1", workspaceId: "ws_1", instagramAccountId: "ig_1", recipientId: "person_1", kind: "CLASSIC_ACTION", payload: { text: "Here you go" } });
  return { connection, automation };
}

async function expectNothingLeft(repository: ReturnType<typeof createMemoryRepository>, automationId: string) {
  expect(await repository.listConnections("ws_1")).toEqual([]);
  expect(await repository.listAutomations("ws_1")).toEqual([]);
  expect(await repository.listAutomationVersions("ws_1", automationId, 10)).toEqual([]);
  expect(await repository.getContact("ws_1", "ig_1", "person_1")).toBeNull();
  expect(await repository.findMessagingOptOut("ws_1", "ig_1", "person_2")).toBeNull();
  expect(await repository.listRecentWebhookEvents("ws_1", 10)).toEqual([]);
  expect(await repository.getOutboundDelivery("delivery_1")).toBeNull();
}

describe("data deletion requests", () => {
  afterEach(() => {
    purge.mockReset().mockResolvedValue(undefined);
  });

  it.each([
    ["the customer disconnected it first", async (repository: ReturnType<typeof createMemoryRepository>, id: string) => { await repository.deleteConnection("ws_1", id); }],
    ["Meta reported the removed app first", async (repository: ReturnType<typeof createMemoryRepository>) => { await repository.deleteConnectionByInstagramAccount("ig_1"); }],
    ["it is still connected", async () => undefined],
  ])("deletes everything stored for the account when %s", async (_case, before) => {
    for (const metaUserId of ["ig_1", "app_1"]) {
      const repository = createMemoryRepository();
      const { connection, automation } = await seedAccount(repository);
      await before(repository, connection.id);
      await open(repository, metaUserId);

      expect(await processDataDeletion("code_1", repository, { purge })).toBe("completed");

      await expectNothingLeft(repository, automation.id);
      const request = await repository.getDataDeletionRequest("code_1");
      expect(request).toMatchObject({ status: "COMPLETED", matchedAccounts: 1 });
      // Who asked, and for which account, is not kept.
      expect(request?.metaUserId).toBeUndefined();
      expect(request?.accountIds).toEqual([]);
      expect(await repository.findMetaAccounts("INSTAGRAM", metaUserId)).toEqual([]);
    }
  });

  it("deletes the account's data in every workspace it was ever connected to", async () => {
    const repository = createMemoryRepository();
    const { connection } = await seedAccount(repository);
    await repository.deleteConnection("ws_1", connection.id);
    await repository.upsertConnection({ workspaceId: "ws_2", igUserId: "ig_1", appScopedUserId: "app_1", username: "one", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    await repository.touchContact("ws_2", "ig_1", "person_1", new Date().toISOString());
    await open(repository, "app_1");

    await processDataDeletion("code_1", repository, { purge });

    expect(await repository.getContact("ws_1", "ig_1", "person_1")).toBeNull();
    expect(await repository.getContact("ws_2", "ig_1", "person_1")).toBeNull();
    expect(await repository.listConnections("ws_2")).toEqual([]);
  });

  it("deletes the saved versions of automations the customer had deleted before", async () => {
    const repository = createMemoryRepository();
    const { connection } = await seedAccount(repository);
    const deleted = await repository.createAutomation("ws_1", { name: "For any account", definition });
    await repository.snapshotAutomation("ws_1", deleted.id);
    await repository.deleteAutomation("ws_1", deleted.id);
    expect(await repository.listAutomationVersions("ws_1", deleted.id, 10)).not.toEqual([]);
    await repository.deleteConnection("ws_1", connection.id);
    await open(repository, "ig_1");
    await processDataDeletion("code_1", repository, { purge });
    expect(await repository.listAutomationVersions("ws_1", deleted.id, 10)).toEqual([]);
  });

  it("completes a request that matches nothing, and records that it found nothing", async () => {
    const repository = createMemoryRepository();
    await seedAccount(repository);
    await open(repository, "someone_else");

    expect(await processDataDeletion("code_1", repository, { purge })).toBe("completed");

    expect(await repository.getDataDeletionRequest("code_1")).toMatchObject({ status: "COMPLETED", matchedAccounts: 0 });
    expect(await repository.listConnections("ws_1")).toHaveLength(1);
    expect(purge).not.toHaveBeenCalled();
  });

  it("stays open with the reason when a step fails, and finishes on the next try", async () => {
    const repository = createMemoryRepository();
    const { automation } = await seedAccount(repository);
    await open(repository, "app_1");
    purge.mockRejectedValueOnce(new Error("workspace_jobs_active"));

    expect(await processDataDeletion("code_1", repository, { purge })).toBe("failed");
    expect(await repository.getDataDeletionRequest("code_1")).toMatchObject({
      status: "PENDING", attempts: 1, lastErrorCode: "workspace_jobs_active", matchedAccounts: 1, accountIds: ["ig_1"],
    });
    // The account is off at once, so nothing new is stored while it waits.
    expect(await repository.listConnections("ws_1")).toEqual([]);

    expect(await sweepDataDeletions(repository, { purge })).toEqual({ completed: 1, failed: 0 });
    await expectNothingLeft(repository, automation.id);
    expect(await repository.getDataDeletionRequest("code_1")).toMatchObject({ status: "COMPLETED", attempts: 2, matchedAccounts: 1 });
  });

  it("does not keep the text of an error that could quote the data", async () => {
    const repository = createMemoryRepository();
    await seedAccount(repository);
    await open(repository, "ig_1");
    purge.mockRejectedValueOnce(new Error("could not delete message from person_1: hello"));

    await processDataDeletion("code_1", repository, { purge });

    expect((await repository.getDataDeletionRequest("code_1"))?.lastErrorCode).toBe("Error");
  });

  it("is worked on by one worker at a time, and taken over from one that died", async () => {
    const repository = createMemoryRepository();
    await seedAccount(repository);
    await open(repository, "ig_1");
    const start = new Date("2026-12-23T10:00:00.000Z");
    await repository.claimDataDeletion("code_1", start.toISOString(), new Date(start.getTime() - 60_000).toISOString());

    const minutesLater = (minutes: number) => ({ purge, now: () => new Date(start.getTime() + minutes * 60_000) });
    expect(await processDataDeletion("code_1", repository, minutesLater(5))).toBe("skipped");
    expect(await repository.listConnections("ws_1")).toHaveLength(1);
    expect(await processDataDeletion("code_1", repository, minutesLater(16))).toBe("completed");
    expect(await processDataDeletion("code_1", repository, minutesLater(17))).toBe("skipped");
  });

  it("writes the request down first when it reached only the queue", async () => {
    const repository = createMemoryRepository();
    const { automation } = await seedAccount(repository);

    await processDataDeletionJob({ confirmationCode: "code_9", request: { provider: "INSTAGRAM", metaUserId: "app_1", signedRequestHash: "hash_9" } }, repository, { purge });

    expect(await repository.getDataDeletionRequest("code_9")).toMatchObject({ status: "COMPLETED", matchedAccounts: 1 });
    await expectNothingLeft(repository, automation.id);
  });

  it("deletes a Page's comments, replies and automations after the Page was disconnected", async () => {
    const repository = createMemoryRepository();
    const page = await repository.upsertFacebookPage({ workspaceId: "ws_1", pageId: "page_1", pageName: "Acme", facebookUserId: "fb_1", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    const automation = await repository.createAutomation("ws_1", { name: "Page reply", definition, provider: "FACEBOOK", facebookPageId: "page_1" });
    await repository.recordWebhookEvent("ws_1", { providerEventId: "evt_1", eventType: "facebook.comment.created", receivedAt: new Date().toISOString(), payload: { pageId: "page_1", senderName: "Visitor" } });
    // The automation behind this reply was deleted by the customer long ago.
    await repository.ensureOutboundDelivery({ deliveryKey: "facebook:gone:event:evt_1:reply", workspaceId: "ws_1", recipientId: "visitor_1", kind: "CLASSIC_ACTION", payload: { text: "Thanks" } });
    // An Instagram delivery in the same workspace is someone else's.
    await repository.ensureOutboundDelivery({ deliveryKey: "delivery_ig", workspaceId: "ws_1", instagramAccountId: "ig_1", recipientId: "person_1", kind: "CLASSIC_ACTION", payload: { text: "Hi" } });
    await repository.deleteFacebookPage("ws_1", page.id);
    await open(repository, "fb_1", "code_fb", "FACEBOOK");

    expect(await processDataDeletion("code_fb", repository, { purge })).toBe("completed");

    expect(purge).toHaveBeenCalledWith(["page_1"]);
    expect(await repository.getAutomation("ws_1", automation.id)).toBeNull();
    expect(await repository.listRecentWebhookEvents("ws_1", 10)).toEqual([]);
    expect(await repository.getOutboundDelivery("facebook:gone:event:evt_1:reply")).toBeNull();
    expect(await repository.getOutboundDelivery("delivery_ig")).not.toBeNull();
    expect(await repository.getDataDeletionRequest("code_fb")).toMatchObject({ provider: "FACEBOOK", matchedAccounts: 1 });
  });

  it.each(["ws_1", "ws_2"])("leaves a Page alone that somebody else has connected since (in %s)", async (theirs) => {
    const repository = createMemoryRepository();
    const connectPage = (workspaceId: string, facebookUserId: string) => repository.upsertFacebookPage({ workspaceId, pageId: "page_1", pageName: "Acme", facebookUserId, accessTokenEncrypted: "sealed", status: "CONNECTED" });
    const comment = (workspaceId: string, providerEventId: string) => repository.recordWebhookEvent(workspaceId, { providerEventId, eventType: "facebook.comment.created", receivedAt: new Date().toISOString(), payload: { pageId: "page_1" } });
    const first = await connectPage("ws_1", "fb_1");
    const automation = await repository.createAutomation("ws_1", { name: "First", definition, provider: "FACEBOOK", facebookPageId: "page_1" });
    await comment("ws_1", "evt_1");
    await repository.deleteFacebookPage("ws_1", first.id);
    await connectPage(theirs, "fb_2");
    const theirAutomation = await repository.createAutomation(theirs, { name: "Second", definition, provider: "FACEBOOK", facebookPageId: "page_1" });
    await comment(theirs, "evt_2");
    await open(repository, "fb_1", "code_fb", "FACEBOOK");

    expect(await processDataDeletion("code_fb", repository, { purge })).toBe("completed");

    expect(await repository.listFacebookPages(theirs)).toHaveLength(1);
    expect(await repository.getAutomation(theirs, theirAutomation.id)).not.toBeNull();
    expect((await repository.listRecentWebhookEvents(theirs, 10)).map((event) => event.providerEventId)).toContain("evt_2");
    // Comments still waiting in the queue belong to the Page as it is connected now.
    expect(purge.mock.calls.flat(2)).not.toContain("page_1");
    // In their own workspace, everything from the time they had it connected is gone.
    if (theirs === "ws_2") {
      expect(await repository.getAutomation("ws_1", automation.id)).toBeNull();
      expect(await repository.listRecentWebhookEvents("ws_1", 10)).toEqual([]);
    }
    expect(await repository.findMetaAccounts("FACEBOOK", "fb_1")).toEqual([]);
  });

  it("keeps a workspace's Facebook comments when its last Instagram account is deleted", async () => {
    const repository = createMemoryRepository();
    await seedAccount(repository);
    await repository.recordWebhookEvent("ws_1", { providerEventId: "fb_evt", eventType: "facebook.comment.created", receivedAt: new Date().toISOString(), payload: { pageId: "page_1" } });
    await open(repository, "ig_1");

    await processDataDeletion("code_1", repository, { purge });

    expect((await repository.listRecentWebhookEvents("ws_1", 10)).map((event) => event.providerEventId)).toEqual(["fb_evt"]);
  });
});
