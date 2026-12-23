import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const KEY = "ab".repeat(32);
const mocks = vi.hoisted(() => ({
  listConnections: vi.fn(),
  listFacebookPages: vi.fn(),
  purge: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => ({ metaApiVersion: "v25.0", facebookApiVersion: "v25.0", metaTokenEncryptionKey: KEY, facebookTokenEncryptionKey: KEY }) }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => ({ listConnections: mocks.listConnections, listFacebookPages: mocks.listFacebookPages }) }));
vi.mock("@/src/lib/queue", () => ({ deleteQueuedWorkspaceEventsBatch: mocks.purge }));
vi.mock("@/src/lib/logger", () => ({ logger: { warn: mocks.warn, info: vi.fn(), error: vi.fn() } }));

import { sealSecret } from "@/src/lib/security/secrets";
import { disconnectProvidersAtMeta } from "./disconnect-providers";

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const gone = answer.bind(null, 400, { error: { message: "Error validating access token", type: "OAuthException", code: 190 } });

describe("disconnectProvidersAtMeta", () => {
  const fetchMock = vi.fn();
  /** The step's own warnings; the Meta client writes one of its own for a refusal. */
  const givenUp = () => mocks.warn.mock.calls.filter(([message]) => String(message).startsWith("Meta did not confirm")).map(([, context]) => (context as { accountId: string }).accountId);
  const calls = () => fetchMock.mock.calls.map(([url, init]) => `${(init as RequestInit).method} ${new URL(String(url)).host}${new URL(String(url)).pathname}`);

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset().mockImplementation(async () => answer(200, { success: true }));
    vi.stubGlobal("fetch", fetchMock);
    mocks.listConnections.mockImplementation(async (workspaceId: string) => (workspaceId === "ws_1"
      ? [{ id: "c1", igUserId: "ig_1", accessTokenEncrypted: sealSecret("ig-token", KEY) }]
      : []));
    mocks.listFacebookPages.mockImplementation(async (workspaceId: string) => (workspaceId === "ws_2"
      ? [{ id: "p1", pageId: "page_1", accessTokenEncrypted: sealSecret("page-token", KEY) }]
      : []));
    mocks.purge.mockResolvedValue(undefined);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("asks Meta to stop the events of every account and Page, then empties what still came in", async () => {
    await disconnectProvidersAtMeta(["ws_1", "ws_2"]);

    expect(calls().sort()).toEqual([
      "DELETE graph.facebook.com/v25.0/page_1/subscribed_apps",
      "DELETE graph.instagram.com/v25.0/ig_1/subscribed_apps",
    ]);
    expect(mocks.purge).toHaveBeenCalledWith(["ws_1", "ws_2", "ig_1", "page_1"]);
    expect(fetchMock.mock.invocationCallOrder.at(-1)!).toBeLessThan(mocks.purge.mock.invocationCallOrder[0]);
  });

  it("goes on past an account whose access has ended or cannot be read", async () => {
    mocks.listConnections.mockResolvedValue([
      { id: "c1", igUserId: "ig_dead", accessTokenEncrypted: sealSecret("dead", KEY) },
      { id: "c2", igUserId: "ig_unreadable", accessTokenEncrypted: "not-sealed" },
      { id: "c3", igUserId: "ig_live", accessTokenEncrypted: sealSecret("live", KEY) },
    ]);
    fetchMock.mockImplementation(async (url: URL) => (String(url).includes("ig_dead") ? gone() : answer(200, { success: true })));

    await expect(disconnectProvidersAtMeta(["ws_1"])).resolves.toBeUndefined();

    // A refusal is final, so it is asked once.
    expect(calls().filter((call) => call.includes("ig_dead"))).toHaveLength(1);
    expect(calls()).toContain("DELETE graph.instagram.com/v25.0/ig_live/subscribed_apps");
    expect(givenUp()).toEqual(["ig_dead", "ig_unreadable"]);
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toMatch(/not-sealed|"dead"/);
  });

  it("asks again when Meta does not answer, and still lets the deletion go on", async () => {
    fetchMock.mockResolvedValueOnce(answer(503, { error: { message: "down", code: 2 } }));
    await disconnectProvidersAtMeta(["ws_1"], { waitMs: 0 });
    expect(calls()).toHaveLength(2);
    expect(givenUp()).toEqual([]);

    fetchMock.mockReset().mockImplementation(async () => answer(503, { error: { message: "down", code: 2 } }));
    await expect(disconnectProvidersAtMeta(["ws_1"], { waitMs: 0 })).resolves.toBeUndefined();
    expect(calls()).toHaveLength(3);
    expect(givenUp()).toEqual(["ig_1"]);
  });

  it("does not stop the deletion when the queue cannot be emptied", async () => {
    mocks.purge.mockRejectedValue(new Error("workspace_jobs_active"));
    await expect(disconnectProvidersAtMeta(["ws_1"])).resolves.toBeUndefined();
  });

  it("asks nothing for a workspace that has no accounts left", async () => {
    await disconnectProvidersAtMeta(["ws_3"]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.purge).not.toHaveBeenCalled();
  });
});
