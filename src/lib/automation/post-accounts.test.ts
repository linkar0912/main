import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "../memory-repository";
import { sealSecret } from "../security/secrets";
import type { FlowDefinitionV1 } from "./types";

const KEY = "ab".repeat(32);
vi.mock("../env", () => ({ getServerEnv: () => ({ metaTokenEncryptionKey: KEY, metaApiVersion: "v25.0", platformOwnerUserIds: [] }) }));
vi.mock("../auth/session", () => ({ getValidatedSession: async () => ({ userId: "u1", email: "me@example.test", workspaceId: "w1" }) }));
vi.mock("../repository-provider", () => ({ getRepository: () => repository }));
vi.mock("../entitlements/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../entitlements/service")>()),
  getEntitlementService: () => ({ assertEntitled: async () => 20 }),
}));
const { findMisplacedPosts } = await import("./post-accounts");
const { POST } = await import("@/app/api/automations/route");
const { PATCH } = await import("@/app/api/automations/[id]/route");
const { POST: DUPLICATE } = await import("@/app/api/automations/[id]/duplicate/route");
const { POST: RESTORE } = await import("@/app/api/automations/[id]/versions/[versionId]/restore/route");

/** Which account published a post; what Instagram shows of it to someone else is up to each test. */
const PUBLISHERS: Record<string, "a" | "b" | "partner"> = { a1: "a", a2: "a", b1: "b", b2: "b", together: "partner" };
let showOthers: (mediaId: string) => boolean;
let asked: string[];
let repository: ReturnType<typeof createMemoryRepository>;

beforeEach(async () => {
  showOthers = (mediaId) => mediaId === "together";
  asked = [];
  repository = createMemoryRepository();
  await repository.ensureWorkspace("w1", "me@example.test");
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const mediaId = decodeURIComponent(new URL(String(input)).pathname.split("/").at(-1)!);
    const asking = new Headers(init?.headers).get("authorization")!.replace("Bearer token-", "");
    asked.push(`${asking}:${mediaId}`);
    const publisher = PUBLISHERS[mediaId];
    // Which of the account's two ids this is, Meta does not say.
    if (publisher === asking) return Response.json({ id: mediaId, owner: { id: `another_id_of_${asking}` }, username: `shop_${asking}` });
    if (publisher && showOthers(mediaId)) return Response.json({ id: mediaId, username: publisher === "partner" ? "partner" : `shop_${publisher}` });
    return Response.json({ error: { message: "Unsupported get request.", code: 100, error_subcode: 33 } }, { status: 400 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const connect = (name: string, status: "CONNECTED" | "EXPIRED" = "CONNECTED") => repository.upsertConnection({
  workspaceId: "w1", igUserId: `ig_${name}`, username: `shop_${name}`, accessTokenEncrypted: sealSecret(`token-${name}`, KEY), status,
});
const onPosts = (mediaIds: string[], extra: string[] = []): FlowDefinitionV1 => ({
  version: 1, trigger: { type: "comment", match: "any", keywords: [], mediaIds },
  conditions: extra.length > 0 ? [{ type: "media_is", mediaIds: extra }] : [], actions: [{ type: "private_reply", text: "Hi" }],
});
const check = (definition: FlowDefinitionV1, account = "ig_b") => findMisplacedPosts({ workspaceId: "w1", instagramAccountId: account, definition }, repository);

describe("findMisplacedPosts", () => {
  it("finds the posts of another connected account, also those in the extra check", async () => {
    await connect("a");
    await connect("b");
    expect(await check(onPosts(["b1", "a1"], ["a2"]))).toEqual({
      mediaIds: ["a1", "a2"],
      code: "posts_on_another_account",
      error: "2 of the posts you picked are on @shop_a. Comments there don’t reach @shop_b, so pick posts on @shop_b instead.",
    });
    expect((await check(onPosts(["b1", "a1"])))?.error).toBe("One of the posts you picked is on @shop_a. Comments there don’t reach @shop_b, so pick a post on @shop_b instead.");
    expect(await check(onPosts(["b1", "b2"]))).toBeNull();
    expect(await check(onPosts([]))).toBeNull();
  });

  it("also when Instagram shows the post to both accounts", async () => {
    await connect("a");
    await connect("b");
    showOthers = () => true;
    expect((await check(onPosts(["a1"])))?.error).toBe("The post you picked is on @shop_a. Comments there don’t reach @shop_b, so pick a post on @shop_b instead.");
    expect(await check(onPosts(["b1"]))).toBeNull();
  });

  it("leaves alone what it cannot tell: a deleted post, one made with a partner, an account that cannot be asked", async () => {
    await connect("a", "EXPIRED");
    await connect("b");
    expect(await check(onPosts(["deleted", "together", "a1"]))).toBeNull();
  });

  it("asks Instagram nothing with one account, which has every post there is to pick", async () => {
    await connect("b");
    expect(await check(onPosts(["a1"]))).toBeNull();
    expect(asked).toEqual([]);
  });

  it("does not hold a save up when Instagram doesn't answer", async () => {
    await connect("a");
    await connect("b");
    const fourSeconds = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(fourSeconds.signal);
    const silent = vi.fn((_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      if (init?.signal?.aborted) reject(init.signal.reason);
    }));
    vi.stubGlobal("fetch", silent);
    const waiting = check(onPosts(["a1", "a2"]));
    await vi.waitFor(() => expect(silent).toHaveBeenCalledTimes(2));
    fourSeconds.abort();
    await expect(waiting).resolves.toBeNull();
    expect(timeout.mock.calls).toEqual([[4_000]]);
  });
});

describe("saving an automation", () => {
  const send = (method: string, body: object) => new Request("http://localhost/api", { method, body: JSON.stringify(body) });
  const create = (definition: FlowDefinitionV1, instagramAccountId = "ig_b") =>
    POST(send("POST", { provider: "INSTAGRAM", name: "Prices", status: "ACTIVE", instagramAccountId, definition }));

  beforeEach(async () => {
    await connect("a");
    await connect("b");
  });

  it("is refused, with the posts to take out, when they are on another account", async () => {
    const response = await create(onPosts(["b1", "a1"]));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "posts_on_another_account", mediaIds: ["a1"], error: expect.stringContaining("@shop_a") });
    expect(await repository.listAutomations("w1")).toEqual([]);
    expect((await create(onPosts(["b1"]))).status).toBe(201);
  });

  it("looks again at an edit, at a move to another account and at switching on, once each, and at nothing else", async () => {
    const { id } = (await (await create(onPosts(["b1"]))).json()).data;
    const patch = (body: object) => PATCH(send("PATCH", body), { params: Promise.resolve({ id }) });

    expect((await patch({ definition: onPosts(["b1", "a1"]) })).status).toBe(400);
    expect((await patch({ provider: "INSTAGRAM", instagramAccountId: "ig_a" })).status).toBe(400);
    expect(await repository.getAutomation("w1", id)).toMatchObject({ instagramAccountId: "ig_b", definition: { trigger: { mediaIds: ["b1"] } } });
    expect((await patch({ provider: "INSTAGRAM", instagramAccountId: "ig_a", definition: onPosts(["a1"]) })).status).toBe(200);

    asked = [];
    for (const body of [{ name: "New prices" }, { priority: 5 }, { status: "PAUSED" }]) expect((await patch(body)).status).toBe(200);
    expect(asked).toEqual([]);
    expect((await patch({ status: "ACTIVE" })).status).toBe(200);
    expect(asked).toEqual(["a:a1"]);
    // On already: there is nothing to switch on.
    expect((await patch({ status: "ACTIVE" })).status).toBe(200);
    expect(asked).toEqual(["a:a1"]);

    expect((await patch({ status: "PAUSED" })).status).toBe(200);
    asked = [];
    expect((await patch({ status: "ACTIVE", definition: onPosts(["a1", "a2"]) })).status).toBe(200);
    expect(asked.sort()).toEqual(["a:a1", "a:a2"]);
  });
});

/** Saved before anybody looked at the posts, or while Instagram gave no answer. */
describe("an automation that was saved with a post of another account", () => {
  const REASON = "One of the posts you picked is on @shop_a. Comments there don’t reach @shop_b, so pick a post on @shop_b instead.";
  const call = (route: (request: Request, context: { params: Promise<{ id: string; versionId: string }> }) => Promise<Response>, id: string, body?: object, versionId = "") =>
    route(new Request("http://localhost/api", { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}) }), { params: Promise.resolve({ id, versionId }) });
  const save = async (status: "DRAFT" | "ACTIVE" | "PAUSED", posts = ["b1", "a1"]) => {
    const { id } = await repository.createAutomation("w1", { provider: "INSTAGRAM", name: "Prices", instagramAccountId: "ig_b", definition: onPosts(posts) });
    return (await repository.updateAutomation("w1", id, { status }))!;
  };

  beforeEach(async () => {
    await connect("a");
    await connect("b");
  });

  it("is not switched on, and says why", async () => {
    for (const status of ["DRAFT", "PAUSED"] as const) {
      const { id } = await save(status);
      const response = await call(PATCH, id, { status: "ACTIVE" });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: REASON, code: "posts_on_another_account", mediaIds: ["a1"] });
      expect(await repository.getAutomation("w1", id)).toMatchObject({ status });
    }
    // One that is on can always be paused.
    expect((await call(PATCH, (await save("ACTIVE")).id, { status: "PAUSED" })).status).toBe(200);
  });

  it("is switched on when Instagram gives no answer", async () => {
    const { id } = await save("PAUSED");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect((await call(PATCH, id, { status: "ACTIVE" })).status).toBe(200);
  });

  it("is not copied until its posts are right", async () => {
    const { id } = await save("ACTIVE");
    const response = await call(DUPLICATE, id);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: `${REASON} Then duplicate the automation.`, code: "posts_on_another_account" });
    expect(await repository.listAutomations("w1")).toHaveLength(1);

    await repository.updateAutomation("w1", id, { definition: onPosts(["b1"]) });
    expect((await call(DUPLICATE, id)).status).toBe(201);
  });

  it("does not come back live from an older version; one that was off comes back with its words", async () => {
    for (const [status, answer] of [["ACTIVE", 409], ["PAUSED", 200], ["DRAFT", 200]] as const) {
      const { id } = await save(status);
      const version = await repository.snapshotAutomation("w1", id, "u1");
      await repository.updateAutomation("w1", id, { name: "New prices", status: "PAUSED", definition: onPosts(["b1"]) });
      const response = await call(RESTORE, id, undefined, version!.id);
      expect([status, response.status]).toEqual([status, answer]);
      if (answer === 409) expect(await response.json()).toEqual({ error: `This version can't be restored. ${REASON}`, code: "restore_blocked" });
      expect(await repository.getAutomation("w1", id)).toMatchObject(answer === 409 ? { name: "New prices", status: "PAUSED" } : { name: "Prices", status });
    }
  });

  it("comes back live when its posts are right", async () => {
    const { id } = await save("ACTIVE", ["b1", "b2"]);
    const version = await repository.snapshotAutomation("w1", id, "u1");
    await repository.updateAutomation("w1", id, { status: "PAUSED" });
    expect((await call(RESTORE, id, undefined, version!.id)).status).toBe(200);
    expect(await repository.getAutomation("w1", id)).toMatchObject({ status: "ACTIVE" });
  });
});
