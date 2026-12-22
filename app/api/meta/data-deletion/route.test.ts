import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";

const mocks = vi.hoisted(() => ({
  getServerEnv: vi.fn(),
  isQueueConfigured: vi.fn(),
  enqueueDataDeletion: vi.fn(),
}));

vi.mock("@/src/lib/env", () => ({
  getServerEnv: mocks.getServerEnv,
}));
vi.mock("@/src/lib/queue", () => ({
  isQueueConfigured: mocks.isQueueConfigured,
  enqueueDataDeletion: mocks.enqueueDataDeletion,
  deleteQueuedWorkspaceEventsBatch: vi.fn(async () => undefined),
}));

let repository = createMemoryRepository();

vi.mock("@/src/lib/repository-provider", () => ({
  getRepository: () => repository,
}));

const { POST } = await import("./route");
const { POST: POST_FACEBOOK } = await import("../../facebook/data-deletion/route");

const APP_SECRET = "app-secret";
const HOUR = 60 * 60;
const nowSeconds = () => Math.floor(Date.now() / 1_000);

function signedRequest(userId: string, issuedAt = nowSeconds(), secret = APP_SECRET): string {
  const encodedPayload = Buffer.from(JSON.stringify({ algorithm: "HMAC-SHA256", user_id: userId, issued_at: issuedAt })).toString("base64url");
  const signature = createHmac("sha256", secret).update(encodedPayload).digest("base64url");
  return `${signature}.${encodedPayload}`;
}

function deletionRequest(signed: string): Request {
  return new Request("http://localhost/api/meta/data-deletion", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ signed_request: signed }).toString(),
  });
}

const hashOf = (signed: string) => createHash("sha256").update(signed).digest("hex");
type Answer = { confirmation_code: string; url: string };

describe("Meta's data deletion callback", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    repository = createMemoryRepository();
    mocks.getServerEnv.mockReturnValue({ metaAppSecret: APP_SECRET, facebookAppSecret: "facebook-secret", appUrl: "https://linkar.example" });
    mocks.isQueueConfigured.mockReturnValue(true);
    mocks.enqueueDataDeletion.mockReset().mockResolvedValue(true);
  });

  it("writes the request down, wakes the worker and answers without deleting anything itself", async () => {
    await repository.upsertConnection({ workspaceId: "ws_1", igUserId: "ig_1", username: "one", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    const response = await POST(deletionRequest(signedRequest("ig_1")));

    expect(response.status).toBe(200);
    const answer = await response.json() as Answer;
    expect(answer.url).toBe(`https://linkar.example/data-deletion/status/${answer.confirmation_code}`);
    expect(await repository.getDataDeletionRequest(answer.confirmation_code)).toMatchObject({ status: "PENDING", provider: "INSTAGRAM", metaUserId: "ig_1", attempts: 0 });
    // The person's id stays out of the queue: the request holds it.
    expect(mocks.enqueueDataDeletion).toHaveBeenCalledWith({ confirmationCode: answer.confirmation_code });
    expect(await repository.listConnections("ws_1")).toHaveLength(1);
  });

  it("answers a repeated request with the same code, open or completed", async () => {
    const signed = signedRequest("ig_1");
    const first = await (await POST(deletionRequest(signed))).json() as Answer;
    expect(await (await POST(deletionRequest(signed))).json()).toEqual(first);
    await repository.completeDataDeletion(first.confirmation_code);
    mocks.enqueueDataDeletion.mockClear();
    expect(await (await POST(deletionRequest(signed))).json()).toEqual(first);
    expect(mocks.enqueueDataDeletion).not.toHaveBeenCalled();
    expect(await repository.listOpenDataDeletions(10)).toEqual([]);
  });

  it("keeps the code an earlier release gave the same signed request", async () => {
    const signed = signedRequest("ig_1");
    await repository.openDataDeletion({ provider: "INSTAGRAM", metaUserId: "ig_1", confirmationCode: "earlier_code", signedRequestHash: hashOf(signed) });
    const answer = await (await POST(deletionRequest(signed))).json() as Answer;
    expect(answer.confirmation_code).toBe("earlier_code");
    expect(mocks.enqueueDataDeletion).toHaveBeenCalledWith({ confirmationCode: "earlier_code" });
  });

  it("hands the whole request to the queue when the database is out of reach", async () => {
    vi.spyOn(repository, "findDataDeletionByRequestHash").mockRejectedValue(new Error("database is unreachable"));
    const signed = signedRequest("ig_1");
    const response = await POST(deletionRequest(signed));
    expect(response.status).toBe(200);
    const answer = await response.json() as Answer;
    expect(mocks.enqueueDataDeletion).toHaveBeenCalledWith({
      confirmationCode: answer.confirmation_code,
      request: { provider: "INSTAGRAM", metaUserId: "ig_1", signedRequestHash: hashOf(signed) },
    });
  });

  it("still answers when only the queue is out of reach, because the request is on file", async () => {
    mocks.enqueueDataDeletion.mockRejectedValue(new Error("queue_unavailable"));
    const response = await POST(deletionRequest(signedRequest("ig_1")));
    expect(response.status).toBe(200);
    expect(await repository.listOpenDataDeletions(10)).toHaveLength(1);
  });

  it("lets Meta see an error only when neither could take the request", async () => {
    vi.spyOn(repository, "findDataDeletionByRequestHash").mockRejectedValue(new Error("database is unreachable"));
    mocks.enqueueDataDeletion.mockRejectedValue(new Error("queue_unavailable"));
    await expect(POST(deletionRequest(signedRequest("ig_1")))).rejects.toThrow("queue_unavailable");
  });

  it("does the work itself where there is no queue", async () => {
    mocks.isQueueConfigured.mockReturnValue(false);
    await repository.upsertConnection({ workspaceId: "ws_1", igUserId: "ig_1", username: "one", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    const answer = await (await POST(deletionRequest(signedRequest("ig_1")))).json() as Answer;
    expect(await repository.getDataDeletionRequest(answer.confirmation_code)).toMatchObject({ status: "COMPLETED", matchedAccounts: 1 });
    expect(await repository.listConnections("ws_1")).toEqual([]);
  });

  it("refuses a wrong signature, an old request and a missing one without writing anything down", async () => {
    expect((await POST(deletionRequest(signedRequest("ig_1", nowSeconds(), "wrong")))).status).toBe(403);
    expect((await POST(deletionRequest(signedRequest("ig_1", nowSeconds() - 48 * HOUR)))).status).toBe(403);
    expect((await POST(new Request("http://localhost/api/meta/data-deletion", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "a=b" }))).status).toBe(400);
    expect(await repository.listOpenDataDeletions(10)).toEqual([]);
    expect(mocks.enqueueDataDeletion).not.toHaveBeenCalled();
  });

  it("does the same for Facebook with Facebook's own secret", async () => {
    expect((await POST_FACEBOOK(deletionRequest(signedRequest("fb_1")))).status).toBe(403);
    const answer = await (await POST_FACEBOOK(deletionRequest(signedRequest("fb_1", nowSeconds(), "facebook-secret")))).json() as Answer;
    expect(await repository.getDataDeletionRequest(answer.confirmation_code)).toMatchObject({ provider: "FACEBOOK", metaUserId: "fb_1", status: "PENDING" });
  });
});
