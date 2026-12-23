import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestAutomation } from "@/src/test/console-fixtures";
import { connectTestAccount, instagram, photo, reel, useTestTokenKey } from "@/src/test/instagram-posts";
import { testDatabaseUrl } from "@/src/test/postgres";
import { workspaceKeyBench } from "@/src/test/workspace-key";

// From a key to the database, with Instagram's list of posts replaced.

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/meta/profile-picture", () => ({
  loadProfilePictureUrl: async () => null,
  peekProfilePictureUrl: () => null,
  clearProfilePictureCache: () => undefined,
}));
vi.mock("@/src/lib/meta/client", async (importActual) => ({
  ...(await importActual<typeof import("@/src/lib/meta/client")>()),
  MetaClient: (await import("@/src/test/instagram-posts")).FakeMetaClient,
}));

const url = testDatabaseUrl();

/** A campaign on these posts, on "every" post or on the "next" one. */
function campaign(posts: string[] | "every" | "next") {
  return {
    version: 2,
    trigger: {
      type: "comment",
      source: posts === "every" ? "all_media" : posts === "next" ? "next_media" : "specific_media",
      mediaIds: Array.isArray(posts) ? posts : [],
      mediaSnapshots: Array.isArray(posts) ? posts.map((id) => ({ id, mediaType: "VIDEO", permalink: "https://www.instagram.com/reel/x/", timestamp: "2026-12-01T00:00:00Z" })) : [],
      match: "keyword", keywords: ["link"],
    },
    publicReplies: [],
    openingMessage: { text: "Hi!", optInButtonLabel: "Get it" },
    followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
    delivery: { text: "Here you go", url: "https://shop.example.in/1" },
  };
}

describe.skipIf(!url)("list_posts, from a key to the database", async () => {
  if (!url) return;
  useTestTokenKey();
  const { prisma, ownerKey, memberKey, mint, call, cleanUp } = await workspaceKeyBench();
  beforeEach(() => instagram.reset());
  afterAll(cleanUp);

  type Row = { postId: string; automations: { name: string }[] };
  const ids = (posts: Row[]) => posts.map(({ postId }) => postId);
  /** Every page of a list, one call after the other. */
  async function listAll(token: string, input: Record<string, unknown>, between?: () => void): Promise<{ pages: string[][]; calls: number }> {
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const { value, isError } = await call(token, "list_posts", { ...input, ...(cursor ? { cursor } : {}) });
      expect(isError, JSON.stringify(value)).toBe(false);
      pages.push(ids(value.posts));
      cursor = value.more ? value.cursor : undefined;
      between?.();
    } while (cursor && pages.length < 50);
    return { pages, calls: pages.length };
  }

  it("shows each post with what answers on it, without picture addresses, and marks what others wrote", async () => {
    const { id, token } = await ownerKey();
    const [mine, next, bound] = [randomUUID(), randomUUID(), randomUUID()];
    const account = await connectTestAccount(prisma, id, "acme.shop", [
      reel("r1", `Five looks\n\nfor winter ${"and more ".repeat(20)}`), photo("p1"), { ...photo("c1", "Sale"), mediaType: "CAROUSEL_ALBUM" }, reel("r2", "Old one", 9),
    ]);
    const on = (definition: object, more: object = {}) => createTestAutomation(prisma, id, { instagramAccountId: account, definition, ...more });
    await on(campaign(["r1"]), { id: `automation_${mine}`, name: "Winter", status: "DRAFT" });
    await on(campaign("next"), { id: `automation_${bound}`, name: "Next, found", boundMediaId: "r2" });
    await on(campaign("next"), { id: `automation_${next}`, name: "Next", status: "PAUSED" });
    await on(campaign("every"), { name: "Everywhere" });
    // Of another account, of a Page, and one that answers messages: not about these posts.
    await createTestAutomation(prisma, id, { instagramAccountId: "ig_other", definition: campaign(["p1"]), name: "Elsewhere" });
    await createTestAutomation(prisma, id, { provider: "FACEBOOK", facebookPageId: "page_1", name: "Page" });
    await on({ version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "Hi" }] }, { name: "Messages" });

    const { value, isError, texts } = await call(token, "list_posts");

    expect(isError).toBe(false);
    expect(value).toMatchObject({ account: { instagramAccountId: account, username: "acme.shop" }, lookedAt: 4, more: false });
    expect(value).not.toHaveProperty("cursor");
    expect(value.posts[0]).toEqual({
      postId: "r1", kind: "reel", caption: expect.stringMatching(/^Five looks for winter and more .*…$/), postLink: "https://www.instagram.com/reel/r1/", publishedAt: "2026-12-20T00:00:00.000Z",
      automations: [{ automationId: `automation_${mine}`, name: "Winter", status: "DRAFT" }],
    });
    expect(value.posts[0].caption.length).toBeLessThanOrEqual(100);
    expect(value.posts.map(({ kind, automations }: { kind: string; automations: { name: string }[] }) => [kind, ...automations.map(({ name }) => name)])).toEqual([["reel", "Winter"], ["post"], ["carousel"], ["reel", "Next, found"]]);
    expect(value.posts[1]).not.toHaveProperty("caption");
    expect(value.onEveryPost).toEqual([expect.objectContaining({ name: "Everywhere", status: "ACTIVE" })]);
    expect(value.waitingForNextPost).toEqual([{ automationId: `automation_${next}`, name: "Next", status: "PAUSED" }]);
    expect(value.untrustedText.fields).toEqual(expect.arrayContaining(["posts[].caption", "posts[].automations[].name"]));
    expect(texts.join()).not.toContain("cdn.example");
    expect(instagram.asked).toEqual([{ account, after: undefined, limit: 50 }, { account, after: "after-r2", limit: 50 }]);
  });

  it("finds the other reels, call after call, without missing or repeating one", async () => {
    const { id, token } = await ownerKey();
    const all = Array.from({ length: 130 }, (_, index) => (index % 3 === 2 ? photo(`p${index}`, undefined, index) : reel(`r${index}`, undefined, index)));
    const account = await connectTestAccount(prisma, id, "acme.shop", all);
    await createTestAutomation(prisma, id, { instagramAccountId: account, definition: campaign(["r0", "r3", "r60"]) });
    const reels = ids(all.map(({ id: postId }) => ({ postId, automations: [] }))).filter((one) => one.startsWith("r"));
    const others = reels.filter((one) => !["r0", "r3", "r60"].includes(one));

    const { pages } = await listAll(token, { onlyReels: true, onlyWithoutAutomation: true, limit: 20 });
    expect(pages.flat()).toEqual(others);
    expect(pages.slice(0, -1).every((page) => page.length === 20)).toBe(true);
    // A page that ends exactly where one of Instagram's does.
    expect((await listAll(token, { limit: 50 })).pages.flat()).toEqual(all.map((post) => post.id));
  });

  it("misses none when a post is published between two calls", async () => {
    const { id, token } = await ownerKey();
    const all = Array.from({ length: 70 }, (_, index) => reel(`r${index}`, undefined, index));
    const account = await connectTestAccount(prisma, id, "acme.shop", all);
    let published = 0;
    const { pages } = await listAll(token, { limit: 10 }, () => {
      if (published < 45) instagram.posts.set(account, [reel(`new${published++}`), ...instagram.posts.get(account)!]);
    });
    expect(new Set(pages.flat().filter((one) => one.startsWith("r")))).toEqual(new Set(all.map((post) => post.id)));
  });

  it("stops after ten pages, says so, and goes on from there", async () => {
    const { id, token } = await ownerKey();
    const all = Array.from({ length: 510 }, (_, index) => (index === 505 ? reel("wanted") : photo(`p${index}`)));
    await connectTestAccount(prisma, id, "acme.shop", all);

    const first = await call(token, "list_posts", { onlyReels: true });
    expect(first.value).toMatchObject({ posts: [], lookedAt: 500, more: true, message: expect.stringContaining("Stopped after 500 posts") });
    expect(instagram.asked).toHaveLength(10);
    const second = await call(token, "list_posts", { onlyReels: true, cursor: first.value.cursor });
    expect(second.value).toMatchObject({ posts: [{ postId: "wanted" }], lookedAt: 10, more: false });
  });

  it("gives what it has when Instagram stops answering half-way, and a reason when it does not answer at all", async () => {
    const { MetaApiError } = await import("@/src/lib/meta/client");
    const { id, token } = await ownerKey();
    const all = Array.from({ length: 60 }, (_, index) => reel(`r${index}`));
    await connectTestAccount(prisma, id, "acme.shop", all);
    instagram.beforePage = (page) => { if (page === 2) throw new MetaApiError("slow down", 400, true, true, 4); };

    const half = await call(token, "list_posts", { limit: 100 });
    expect(half.isError).toBe(false);
    expect(half.value).toMatchObject({ lookedAt: 50, more: true, message: "Stopped after 50 posts: Instagram is limiting how often your posts can be loaded. Try again in a few minutes." });
    expect(ids((await call(token, "list_posts", { limit: 100, cursor: half.value.cursor })).value.posts)).toEqual(all.slice(50).map((post) => post.id));

    instagram.beforePage = () => { throw new MetaApiError("no", 500); };
    expect(await call(token, "list_posts")).toMatchObject({ isError: true, value: { status: 502, message: "Instagram did not send your posts. Try again in a moment." } });
  });

  it("asks which account is meant, and never shows one that is not this workspace's", async () => {
    const { id, token } = await ownerKey();
    const none = await call(token, "list_posts");
    expect(none).toMatchObject({ isError: true, value: { error: "account_not_connected" } });

    const [shop, studio] = [await connectTestAccount(prisma, id, "acme.shop", [reel("shop1")]), await connectTestAccount(prisma, id, "acme.studio", [reel("studio1")])];
    const stranger = await ownerKey();
    const theirs = await connectTestAccount(prisma, stranger.id, "stranger", [reel("theirs")]);
    const open = await call(token, "list_posts");
    expect(open).toMatchObject({ isError: true, value: { error: "choose_account", instagramAccounts: expect.arrayContaining([{ instagramAccountId: shop, username: "acme.shop" }, { instagramAccountId: studio, username: "acme.studio" }]) } });
    expect(ids((await call(token, "list_posts", { instagramAccountId: studio })).value.posts)).toEqual(["studio1"]);
    expect(await call(token, "list_posts", { instagramAccountId: theirs })).toMatchObject({ isError: true, value: { error: "unknown_account" } });

    // Another workspace's cursor opens nothing here, and neither does nonsense.
    instagram.posts.set(theirs, Array.from({ length: 3 }, (_, index) => reel(`theirs${index}`)));
    const { value } = await call(stranger.token, "list_posts", { limit: 1 });
    expect(await call(token, "list_posts", { cursor: value.cursor })).toMatchObject({ isError: true, value: { error: "unknown_account" } });
    for (const cursor of ["nonsense", Buffer.from("[]").toString("base64url"), Buffer.from("[1,2,3]").toString("base64url")]) {
      expect(await call(token, "list_posts", { cursor })).toMatchObject({ isError: true, value: { error: "invalid_cursor" } });
    }

    await prisma.instagramConnection.updateMany({ where: { igUserId: studio }, data: { status: "EXPIRED" } });
    expect(await call(token, "list_posts", { instagramAccountId: studio })).toMatchObject({ isError: true, value: { error: "account_not_connected", message: expect.stringContaining("@acme.studio") } });
    expect(ids((await call(token, "list_posts")).value.posts)).toEqual(["shop1"]);
  });

  it("stays small enough to arrive whole, whatever the automations are called", async () => {
    const { id, token } = await ownerKey();
    const all = Array.from({ length: 100 }, (_, index) => reel(`r${index}`, "क".repeat(300)));
    const account = await connectTestAccount(prisma, id, "acme.shop", all);
    for (let index = 0; index < 5; index += 1) {
      await createTestAutomation(prisma, id, { instagramAccountId: account, name: "N".repeat(120), definition: campaign(all.map((post) => post.id)) });
    }
    const { pages, calls } = await listAll(token, { limit: 100 });
    expect(calls).toBeGreaterThan(1);
    expect(pages.flat()).toEqual(all.map((post) => post.id));
  });

  it("is open to a member and to a key that may only look", async () => {
    const { id, owner } = await ownerKey();
    await connectTestAccount(prisma, id, "acme.shop", [reel("r1")]);
    const { token: member } = await memberKey(id);
    const { token: lookOnly } = await mint(id, owner, { canWrite: false });
    for (const token of [member, lookOnly]) expect(ids((await call(token, "list_posts")).value.posts)).toEqual(["r1"]);
  });
});
