import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { inTurnOrder } from "@/src/lib/automation/turn-order";
import type { FlowDefinitionV2 } from "@/src/lib/automation/types";
import { createTestAutomation } from "@/src/test/console-fixtures";
import { connectTestAccount, instagram, photo, reel, useTestTokenKey } from "@/src/test/instagram-posts";
import { testDatabaseUrl } from "@/src/test/postgres";
import { workspaceKeyBench, type ToolAnswer } from "@/src/test/workspace-key";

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
const shop = (path: string) => `https://shop.example.in/${path}`;

const WINTER = {
  name: "Winter", posts: ["r1"], keywords: ["Link"], publicReplies: ["Sent!"],
  openingMessage: "Hi {username}", linkMessage: "Here it is", link: shop("r1"), linkButtonText: "Open",
};

describe.skipIf(!url)("the automation tools, from a key to the database", async () => {
  if (!url) return;
  useTestTokenKey();
  const { prisma, ownerKey, memberKey, mint, call, cleanUp } = await workspaceKeyBench();
  const { getRepository } = await import("@/src/lib/repository-provider");
  const { isForCampaign } = await import("@/src/lib/automation/campaign-runner");
  const { AUTOMATION_TOOLS } = await import("./automations");
  beforeEach(() => instagram.reset());
  afterAll(cleanUp);

  const rows = (workspaceId: string) => prisma.automation.findMany({ where: { workspaceId }, orderBy: { createdAt: "asc" } });
  const row = (id: string) => prisma.automation.findUniqueOrThrow({ where: { id } });
  const definitionOf = async (id: string) => (await row(id)).definition as unknown as FlowDefinitionV2;
  /** The call went well. */
  async function ok(answer: Promise<ToolAnswer>): Promise<ToolAnswer["value"]> {
    const { isError, value } = await answer;
    expect(isError, JSON.stringify(value)).toBe(false);
    return value;
  }
  async function refused(answer: Promise<ToolAnswer>): Promise<ToolAnswer["value"]> {
    const { isError, value } = await answer;
    expect(isError, JSON.stringify(value)).toBe(true);
    return value;
  }
  /** The link somebody gets who comments this, by the engine's own order and matching; undefined when nobody answers. */
  async function linkFor(workspaceId: string, account: string, mediaId: string, text: string): Promise<string | undefined> {
    const active = await getRepository().listActiveAutomationsForInstagramAccount(workspaceId, account);
    const event = { id: "e", accountId: account, type: "comment.created" as const, text, mediaId, commentId: "c", timestamp: Date.now() };
    const winner = inTurnOrder(active).find((automation) => isForCampaign(automation, event));
    return winner && (winner.definition as FlowDefinitionV2).delivery.url;
  }

  /** A workspace with six posts, five of them reels, and an automation that is on for the oldest. */
  async function withWinter(planId?: string) {
    const { id, owner, token } = await ownerKey(planId ? { planId } : {});
    const posts = [reel("r5", "Five looks\nfor the cold"), photo("p1", "A photo"), reel("r4"), reel("r3", "Five looks for the cold"), reel("r2", "Two 🧣"), reel("r1", "The first")];
    const account = await connectTestAccount(prisma, id, "acme.shop", posts);
    const { automation } = await ok(call(token, "create_comment_automation", { ...WINTER, status: "ACTIVE" }));
    return { id, owner, token, account, automationId: automation.automationId as string };
  }

  describe("the same for each other reel, each with its own link", () => {
    it("works from the list of reels to the right link for everybody, and never makes one twice", async () => {
      const { id, token, account, automationId } = await withWinter();

      const { posts } = await ok(call(token, "list_posts", { onlyReels: true, onlyWithoutAutomation: true }));
      expect(posts.map(({ postId }: { postId: string }) => postId)).toEqual(["r5", "r4", "r3", "r2"]);
      const input = { automationId, posts: posts.map(({ postId }: { postId: string }) => ({ postId, link: shop(postId) })) };
      const copied = await ok(call(token, "copy_automation_to_posts", input));

      expect(copied.message).toBe("Made 4 copies of “Winter”, as drafts, so switched off.");
      expect(copied.next).toContain("set_automation_status");
      expect(copied.account).toEqual({ instagramAccountId: account, username: "acme.shop" });
      expect(copied.made.map(({ postId, name, status, link }: Record<string, string>) => [postId, name, status, link])).toEqual([
        ["r5", "Winter: Five looks for the cold", "DRAFT", shop("r5")],
        ["r4", "Winter: reel of 20 Dec 2026", "DRAFT", shop("r4")],
        ["r3", "Winter: Five looks for the cold (2)", "DRAFT", shop("r3")],
        ["r2", "Winter: Two 🧣", "DRAFT", shop("r2")],
      ]);
      for (const key of ["skipped", "failed", "left", "warnings"]) expect(copied).not.toHaveProperty(key);
      expect(copied.untrustedText.fields).toEqual(expect.arrayContaining(["message", "made[].name"]));

      // Each is the original in everything but its post and its link.
      const original = await definitionOf(automationId);
      for (const { automationId: copy, postId } of copied.made) {
        const { definition, ...saved } = await row(copy);
        expect(saved).toMatchObject({ workspaceId: id, provider: "INSTAGRAM", instagramAccountId: account, status: "DRAFT", priority: 0 });
        expect(definition).toEqual({
          ...original,
          trigger: { ...original.trigger, mediaIds: [postId], mediaSnapshots: [expect.objectContaining({ id: postId, permalink: `https://www.instagram.com/reel/${postId}/` })] },
          delivery: { ...original.delivery, url: shop(postId) },
        });
      }
      // Off, they answer nobody; on, everybody gets the link of the reel they are on.
      expect(await linkFor(id, account, "r2", "LINK please")).toBeUndefined();
      for (const { automationId: copy } of copied.made) await ok(call(token, "update_automation", { automationId: copy, status: "ACTIVE" }));
      for (const postId of ["r1", "r2", "r3", "r4", "r5"]) expect(await linkFor(id, account, postId, "LINK please")).toBe(shop(postId));
      expect(await linkFor(id, account, "p1", "LINK please")).toBeUndefined();

      const again = await ok(call(token, "copy_automation_to_posts", { ...input, posts: [...input.posts, { postId: "r1" }] }));
      expect(again).toMatchObject({ message: "No copy was made. 5 posts were skipped, because an automation answers there already.", made: [] });
      expect(again.skipped.map(({ postId, because }: Record<string, string>) => [postId, because])).toEqual([["r5", "has_this_already"], ["r4", "has_this_already"], ["r3", "has_this_already"], ["r2", "has_this_already"], ["r1", "is_the_original"]]);
      expect(again).not.toHaveProperty("next");
      expect(await rows(id)).toHaveLength(5);
      expect((await ok(call(token, "list_posts", { onlyReels: true, onlyWithoutAutomation: true }))).posts).toEqual([]);
    });

    it("makes each one once when the same call arrives several times at the same moment", async () => {
      const { id, token, automationId } = await withWinter();
      const input = { automationId, posts: ["r2", "r3", "r4"].map((postId) => ({ postId, link: shop(postId) })) };
      const answers = await Promise.all([1, 2, 3].map(() => ok(call(token, "copy_automation_to_posts", input))));
      expect(await rows(id)).toHaveLength(4);
      const fresh = answers.flatMap(({ made }) => made).filter(({ madeEarlier }) => !madeEarlier);
      expect(fresh.map(({ postId }) => postId).sort()).toEqual(["r2", "r3", "r4"]);
    });

    it("says which copies still send the original's link", async () => {
      const { token, automationId } = await withWinter();
      const copied = await ok(call(token, "copy_automation_to_posts", { automationId, status: "ACTIVE", startsAt: "2099-01-01T09:00:00+05:30", posts: [{ postId: "r2", link: shop("r2") }, { postId: "r3" }] }));
      expect(copied.message).toBe("Made 2 copies of “Winter”, switched on: they begin to answer real people at 2099-01-01T09:00:00+05:30.");
      expect(copied.made).toEqual([expect.not.objectContaining({ sameLinkAsOriginal: true }), expect.objectContaining({ postId: "r3", link: shop("r1"), sameLinkAsOriginal: true })]);
      expect(copied.warnings).toEqual([expect.stringMatching(/^1 copy sends the same link as the original/)]);
    });

    it("changes for a post what is named for it, all of it", async () => {
      const { token, automationId } = await withWinter();
      const copied = await ok(call(token, "copy_automation_to_posts", {
        automationId, status: "ACTIVE", endsAt: "2099-01-31T23:59:00+05:30",
        posts: [{ postId: "r2", name: "Second", keywords: ["Price", "cost"], publicReplies: [], openingMessage: "Hello", openingButtonText: "Yes", linkMessage: "Prices", link: shop("prices"), linkButtonText: "See" }],
      }));
      expect(copied.message).toBe("Made 1 copy of “Winter”, switched on: it answers real people from now on.");
      const saved = await row(copied.made[0].automationId);
      expect(saved).toMatchObject({ name: "Second", status: "ACTIVE", activatedAt: expect.any(Date) });
      expect(saved.definition).toMatchObject({
        trigger: { source: "specific_media", mediaIds: ["r2"], match: "keyword", keywords: ["price", "cost"] }, publicReplies: [],
        openingMessage: { text: "Hello", optInButtonLabel: "Yes" }, delivery: { text: "Prices", url: shop("prices"), buttonLabel: "See" }, schedule: { endsAt: "2099-01-31T18:29:00.000Z" },
      });
    });

    it("leaves a post with another automation alone, and names that one, until the user wants both", async () => {
      const { id, token, account, automationId } = await withWinter();
      const other = (await ok(call(token, "create_comment_automation", { ...WINTER, name: "Another", posts: ["r2", "r3"], link: shop("other"), status: "ACTIVE" }))).automation.automationId;
      const input = { automationId, status: "ACTIVE", posts: ["r2", "r4"].map((postId) => ({ postId, link: shop(postId) })) };
      const first = await ok(call(token, "copy_automation_to_posts", input));
      expect(first).toMatchObject({
        made: [{ postId: "r4" }], next: expect.stringContaining("evenIfPostHasOne"),
        skipped: [{ postId: "r2", because: "has_another", automations: [{ automationId: other, name: "Another", status: "ACTIVE" }], link: shop("other") }],
      });

      // With both, the new one answers on its post, whatever they are called.
      const both = await ok(call(token, "copy_automation_to_posts", { ...input, evenIfPostHasOne: true }));
      expect(both).toMatchObject({ made: [{ postId: "r2" }], skipped: [{ postId: "r4", because: "has_this_already" }], warnings: [expect.stringContaining("goes before “Another”")] });
      expect([await linkFor(id, account, "r2", "link"), await linkFor(id, account, "r3", "link")]).toEqual([shop("r2"), shop("other")]);
      // And once more: still only one of them.
      expect((await ok(call(token, "copy_automation_to_posts", { ...input, evenIfPostHasOne: true }))).made).toEqual([]);
      expect(await rows(id)).toHaveLength(4);
    });

    it("lets a reel's own link win over an automation for every post", async () => {
      const { id, token } = await ownerKey();
      const account = await connectTestAccount(prisma, id, "acme.shop", [reel("r2"), reel("r1")]);
      const { automation } = await ok(call(token, "create_comment_automation", { ...WINTER, name: "A general one", posts: "every_post", link: shop("all"), status: "ACTIVE" }));
      const copied = await ok(call(token, "copy_automation_to_posts", { automationId: automation.automationId, status: "ACTIVE", posts: [{ postId: "r2", link: shop("r2") }] }));
      expect(copied.warnings).toEqual([expect.stringContaining("Its priority is 1, so that it goes before “A general one”")]);
      expect([await linkFor(id, account, "r2", "link"), await linkFor(id, account, "r1", "link")]).toEqual([shop("r2"), shop("all")]);
    });

    it("makes nothing when a post is not the account's, or a text cannot be saved, and says which", async () => {
      const { id, token, automationId } = await withWinter();
      const stranger = await ownerKey();
      await connectTestAccount(prisma, stranger.id, "stranger", [reel("theirs")]);
      const copy = (posts: object[], more: object = {}) => refused(call(token, "copy_automation_to_posts", { automationId, posts, ...more }));

      expect(await copy([{ postId: "r2" }, { postId: "theirs" }])).toMatchObject({ error: "unknown_posts", postIds: ["theirs"], message: expect.stringContaining("Nothing was done") });
      expect(await copy([{ postId: "r2" }, { postId: "r3", link: "https://bit.ly/x" }, { postId: "r4", linkButtonText: "Far too many letters for a button" }])).toMatchObject({
        error: "cannot_copy", message: expect.stringMatching(/^Nothing was made: 2 copies/),
        posts: [{ postId: "r3", message: expect.stringContaining("bit.ly") }, { postId: "r4", message: "linkButtonText: Button text must be 20 characters or fewer." }],
      });
      expect(await copy([{ postId: "r2" }, { postId: "r3" }, { postId: "r2" }])).toMatchObject({ error: "same_post_twice", postIds: ["r2"] });
      expect(await copy([{ postId: "r2" }], { endsAt: "2025-12-31T00:00:00Z" })).toMatchObject({ error: "time_is_over", message: expect.stringContaining("this endsAt") });
      expect(await copy([{ postId: "r2", price: 5 }])).toMatchObject({ error: "invalid_arguments" });
      expect(await rows(id)).toHaveLength(1);
    });

    it("stops where the plan is full, says so, and the same call goes on once there is room", async () => {
      const { id, token, automationId } = await withWinter("plan_free");
      await createTestAutomation(prisma, id, { name: "Older" });
      const input = { automationId, posts: ["r5", "r4", "r3", "r2", "p1"].map((postId) => ({ postId, link: shop(postId) })) };
      const first = await ok(call(token, "copy_automation_to_posts", input));
      expect(first.made.map(({ postId }: { postId: string }) => postId)).toEqual(["r5", "r4", "r3"]);
      expect(first).toMatchObject({ left: ["r2", "p1"], message: expect.stringMatching(/^Made 3 copies of “Winter”, as drafts, so switched off\. Your plan allows 5 automations, and you have 5\..* 2 posts are left\.$/), next: expect.stringContaining("Once it is solved") });

      const full = await refused(call(token, "copy_automation_to_posts", input));
      expect(full).toMatchObject({ error: "limit_reached", made: [], left: ["r2", "p1"] });
      await prisma.automation.deleteMany({ where: { workspaceId: id, name: "Older" } });
      const second = await ok(call(token, "copy_automation_to_posts", input));
      expect(second).toMatchObject({ made: [{ postId: "r2" }], left: ["p1"] });
      expect(second.skipped).toHaveLength(3);
      expect(await rows(id)).toHaveLength(5);
    });

    it("makes one again after it was deleted, and another when the first was given to another post", async () => {
      const { id, token, automationId } = await withWinter();
      const copy = async (postId: string) => (await ok(call(token, "copy_automation_to_posts", { automationId, posts: [{ postId, link: shop(postId) }] }))).made[0];
      const first = await copy("r2");
      await prisma.automation.delete({ where: { id: first.automationId } });
      const second = await copy("r2");
      expect(second).toMatchObject({ postId: "r2", status: "DRAFT" });
      expect(second).not.toHaveProperty("madeEarlier");
      await ok(call(token, "update_automation", { automationId: second.automationId, posts: ["r3"] }));
      const third = await copy("r2");
      expect(third.automationId).not.toBe(second.automationId);
      expect(third).not.toHaveProperty("madeEarlier");
      expect(await rows(id)).toHaveLength(3);
    });

    it("copies an older kind of automation too, with the link where it stands", async () => {
      const { id, token } = await ownerKey();
      const account = await connectTestAccount(prisma, id, "acme.shop", [reel("r2", "Two"), reel("r1", "One")]);
      const automationId = `automation_${id}`;
      await createTestAutomation(prisma, id, {
        id: automationId, name: "Guide", instagramAccountId: account, priority: 3,
        definition: { version: 1, trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: ["r1"], replyOncePerUser: true }, conditions: [{ type: "media_is", mediaIds: ["r1"] }], actions: [{ type: "private_reply", text: `Here: ${shop("one")}.` }] },
      });
      const copied = await ok(call(token, "copy_automation_to_posts", { automationId, posts: [{ postId: "r2", link: shop("two") }] }));
      expect(copied.made).toEqual([expect.objectContaining({ name: "Guide: Two", link: shop("two") })]);
      expect(await row(copied.made[0].automationId)).toMatchObject({
        priority: 3, definition: { version: 1, trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: ["r2"], replyOncePerUser: true }, conditions: [], actions: [{ type: "private_reply", text: `Here: ${shop("two")}.` }] },
      });
      expect(await refused(call(token, "copy_automation_to_posts", { automationId, posts: [{ postId: "r2", publicReplies: ["Hi"] }], evenIfPostHasOne: true }))).toMatchObject({ error: "cannot_copy", posts: [{ postId: "r2", message: expect.stringMatching(/^publicReplies: /) }] });
    });

    it("has nothing to copy from an automation without a post, or on a Page", async () => {
      const { id, token } = await ownerKey();
      const account = await connectTestAccount(prisma, id, "acme.shop", [reel("r1")]);
      const [messages, page] = [`automation_m_${id}`, `automation_p_${id}`];
      await createTestAutomation(prisma, id, { id: messages, instagramAccountId: account, definition: { version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "Hi" }] } });
      await createTestAutomation(prisma, id, { id: page, provider: "FACEBOOK", facebookPageId: "page_1" });
      for (const [automationId, why] of [[messages, "answers messages"], [page, "Facebook Page"]]) {
        expect(await refused(call(token, "copy_automation_to_posts", { automationId, posts: [{ postId: "r1" }] }))).toMatchObject({ error: "cannot_copy", message: expect.stringContaining(why) });
      }
    });

    it("can go to another of the workspace's accounts", async () => {
      const { id, token, automationId } = await withWinter();
      const studio = await connectTestAccount(prisma, id, "acme.studio", [reel("s1", "Studio")]);
      expect(await refused(call(token, "copy_automation_to_posts", { automationId, posts: [{ postId: "s1" }] }))).toMatchObject({ error: "unknown_posts" });
      const copied = await ok(call(token, "copy_automation_to_posts", { automationId, instagramAccountId: studio, posts: [{ postId: "s1", link: shop("s1") }] }));
      expect(await row(copied.made[0].automationId)).toMatchObject({ instagramAccountId: studio, name: "Winter: Studio" });
    });
  });

  describe("who may", () => {
    it("a member may make, change and copy, a key that only looks may not", async () => {
      const { id, owner, token, automationId } = await withWinter();
      const { token: member } = await memberKey(id);
      const { token: lookOnly } = await mint(id, owner, { canWrite: false });
      const calls: [string, object][] = [
        ["create_comment_automation", { ...WINTER, name: "By a member", posts: ["r2"] }],
        ["update_automation", { automationId, name: "Renamed" }],
        ["copy_automation_to_posts", { automationId, posts: [{ postId: "r3" }] }],
        ["create_automation", { name: "Messages", definition: { version: 1, trigger: { type: "message", match: "any" }, actions: [{ type: "send_text", text: "Hi" }] } }],
      ];
      for (const [tool, input] of calls) expect(await refused(call(lookOnly, tool, input as Record<string, unknown>)), tool).toMatchObject({ error: "read_only_key" });
      expect(await rows(id)).toHaveLength(1);
      for (const [tool, input] of calls) await ok(call(member, tool, input as Record<string, unknown>));
      expect((await rows(id)).map(({ name }) => name).sort()).toEqual(["By a member", "Messages", "Renamed", "Renamed: Five looks for the cold"]);
      expect(token).toBeTruthy();
    });

    it("nobody reaches another workspace's automation", async () => {
      const theirs = await withWinter();
      const { id, token } = await ownerKey();
      await connectTestAccount(prisma, id, "stranger", [reel("s1")]);
      const { automationId } = theirs;
      for (const [tool, input] of [
        ["copy_automation_to_posts", { automationId, posts: [{ postId: "s1" }] }],
        ["update_automation", { automationId, name: "Mine now" }],
        ["update_automation", { automationId, link: shop("mine") }],
        ["update_automation", { automationId, revision: 1, definition: await definitionOf(automationId) }],
      ] as const) {
        expect(await refused(call(token, tool, input)), tool).toMatchObject({ error: "not_found" });
      }
      expect(await refused(call(token, "create_comment_automation", { ...WINTER, posts: ["s1"], instagramAccountId: theirs.account }))).toMatchObject({ error: "unknown_account" });
      expect(await rows(id)).toHaveLength(0);
      expect(await rows(theirs.id)).toEqual([expect.objectContaining({ name: "Winter", version: 1 })]);
    });
  });

  describe("making one", () => {
    it("does what the examples in the descriptions say", async () => {
      const { id, token } = await ownerKey();
      await connectTestAccount(prisma, id, "acme.shop", ["17900000000000001", "17900000000000002", "17900000000000003"].map((postId) => reel(postId)));
      const example = (tool: string) => {
        const { description } = AUTOMATION_TOOLS.find(({ name }) => name === tool)!;
        expect(description.length, tool).toBeLessThan(2_000);
        return JSON.parse(/^Example: (.*)$/m.exec(description)![1]!);
      };
      const made = await ok(call(token, "create_comment_automation", example("create_comment_automation")));
      expect(made).not.toHaveProperty("warnings");
      const { made: copies } = await ok(call(token, "copy_automation_to_posts", { ...example("copy_automation_to_posts"), automationId: made.automation.automationId }));
      expect(copies.map(({ link }: { link: string }) => link)).toEqual(["https://example.com/blue", "https://example.com/red"]);
      await ok(call(token, "create_automation", { name: "Prices", definition: example("create_automation") }));
      expect(await rows(id)).toHaveLength(4);
      for (const { name, description } of AUTOMATION_TOOLS) expect(description.length, name).toBeLessThan(2_000);
    });

    it("keeps every field, and shows what was saved", async () => {
      const { id, token } = await ownerKey();
      const account = await connectTestAccount(prisma, id, "acme.shop", [reel("r2", "Two"), reel("r1", "One")]);
      const made = await ok(call(token, "create_comment_automation", {
        ...WINTER, posts: ["r2", "r1", "r2"], openingButtonText: "Send it", followCheck: { message: "Follow first" }, onePerPerson: false, dailyLimit: 200,
        startsAt: "2026-12-01T09:00:00+05:30", endsAt: "2099-12-31T23:59:00+05:30", priority: 7,
      }));
      expect(made.message).toBe("Made. It is a draft, so switched off, and answers nobody. Show it to the user and, when they agree, switch it on with set_automation_status.");
      expect(made.automation).toEqual({
        automationId: expect.stringMatching(/^automation_/), name: "Winter", status: "DRAFT", revision: 1, priority: 7, keywords: ["link"], link: shop("r1"),
        posts: [expect.objectContaining({ postId: "r2", caption: "Two", kind: "reel" }), expect.objectContaining({ postId: "r1" })],
      });
      expect(await row(made.automation.automationId)).toMatchObject({
        workspaceId: id, instagramAccountId: account, provider: "INSTAGRAM", activatedAt: null,
        definition: {
          version: 2, trigger: { type: "comment", source: "specific_media", mediaIds: ["r2", "r1"], match: "keyword", keywords: ["link"], replyOncePerUser: false },
          publicReplies: ["Sent!"], openingMessage: { text: "Hi {username}", optInButtonLabel: "Send it" },
          followGate: { required: true, notFollowingMessage: "Follow first", recheckButtonLabel: "I followed" },
          delivery: { text: "Here it is", url: shop("r1"), buttonLabel: "Open" }, dailySendLimit: 200,
          schedule: { startsAt: "2026-12-01T03:30:00.000Z", endsAt: "2099-12-31T18:29:00.000Z" },
        },
      });
    });

    it("makes the same one only once, says how it is by now, and another for another post", async () => {
      const { id, token } = await ownerKey();
      await connectTestAccount(prisma, id, "acme.shop", [reel("r2"), reel("r1")]);
      const [one, two] = await Promise.all([1, 2].map(() => ok(call(token, "create_comment_automation", WINTER))));
      expect(one.automation.automationId).toBe(two.automation.automationId);
      expect([one.message, two.message].sort()).toEqual([expect.stringMatching(/^Made\./), expect.stringMatching(/^This automation exists already/)]);
      await ok(call(token, "update_automation", { automationId: one.automation.automationId, link: shop("new"), status: "ACTIVE" }));
      // The status and the name may differ: it is still the same automation.
      const again = await ok(call(token, "create_comment_automation", { ...WINTER, name: "Winter again", status: "ACTIVE" }));
      expect(again).toMatchObject({ message: expect.stringMatching(/exists already.*switched on/), automation: { name: "Winter", status: "ACTIVE", link: shop("new"), revision: 2 } });
      await ok(call(token, "create_comment_automation", { ...WINTER, posts: ["r2"] }));
      expect(await rows(id)).toHaveLength(2);
    });

    it("makes another one for the next post once the first has found its own", async () => {
      const { id, token } = await ownerKey();
      await connectTestAccount(prisma, id, "acme.shop", [reel("r1")]);
      const next = () => ok(call(token, "create_comment_automation", { ...WINTER, posts: "next_post" }));
      const first = await next();
      expect(first.automation).toMatchObject({ posts: "next_post", status: "DRAFT" });
      expect((await next()).automation.automationId).toBe(first.automation.automationId);
      await prisma.automation.update({ where: { id: first.automation.automationId }, data: { boundMediaId: "r1" } });
      const second = await next();
      expect(second.automation.automationId).not.toBe(first.automation.automationId);
      expect((await next()).automation.automationId).toBe(second.automation.automationId);
      expect(await rows(id)).toHaveLength(2);
    });

    it("gives an automation for every post its turn after those for certain posts", async () => {
      const { id, token, account } = await withWinter();
      const general = await ok(call(token, "create_comment_automation", { ...WINTER, name: "A general one", posts: "every_post", link: shop("all"), status: "ACTIVE" }));
      expect(general).toMatchObject({ automation: { posts: "every_post", priority: -1 }, warnings: [expect.stringContaining("so that “Winter” still goes first")] });
      expect([await linkFor(id, account, "r1", "link"), await linkFor(id, account, "r2", "link")]).toEqual([shop("r1"), shop("all")]);
    });

    it("says what cannot be saved, and saves nothing", async () => {
      const { id, token } = await ownerKey();
      await connectTestAccount(prisma, id, "acme.shop", [reel("r1")]);
      const make = (more: object) => refused(call(token, "create_comment_automation", { ...WINTER, ...more }));
      expect(await make({ link: "http://shop.example.in" })).toMatchObject({ error: "invalid_definition", message: expect.stringMatching(/^Nothing was made\. delivery url: /) });
      expect(await make({ openingMessage: "x".repeat(700) })).toMatchObject({ message: "Nothing was made. openingMessage: The first message is too long for Instagram. Remove 60 characters." });
      expect(await make({ posts: ["r1", "gone"] })).toMatchObject({ error: "unknown_posts", postIds: ["gone"] });
      expect(await make({ keywords: [" "] })).toMatchObject({ error: "cannot_change", problems: [{ field: "keywords" }] });
      expect(await make({ endsAt: "2026-12-31" })).toMatchObject({ error: "invalid_arguments", issues: [{ path: "endsAt", message: expect.stringContaining("time zone") }] });
      expect(await rows(id)).toHaveLength(0);
      // A year too early is easily written, and would answer nobody.
      expect((await ok(call(token, "create_comment_automation", { ...WINTER, endsAt: "2025-12-31T00:00:00Z", status: "ACTIVE" }))).message).toContain("Its time is over");
    });

    it("takes a whole definition, adds what has to be known about the posts, and fills in empty lists", async () => {
      const { id, token } = await ownerKey();
      const account = await connectTestAccount(prisma, id, "acme.shop", [reel("r2"), reel("r1")]);
      const make = async (definition: object, more: object = {}) => row((await ok(call(token, "create_automation", { name: "By hand", definition, ...more }))).automation.automationId);
      const delivery = { text: "Here", url: shop("one") };
      const openingMessage = { text: "Hi", optInButtonLabel: "Get it" };
      expect(await make({ version: 2, trigger: { type: "comment", source: "specific_media", mediaIds: ["r2"], match: "any" }, openingMessage, delivery })).toMatchObject({
        instagramAccountId: account, definition: { trigger: { mediaIds: ["r2"], mediaSnapshots: [{ id: "r2", permalink: "https://www.instagram.com/reel/r2/" }], keywords: [] }, publicReplies: [], followGate: { required: false } },
      });
      expect(await make({ version: 1, trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: ["r1"] }, actions: [{ type: "private_reply", text: "Hi" }] })).toMatchObject({ definition: { conditions: [], trigger: { mediaIds: ["r1"] } } });
      expect(await make({ version: 1, trigger: { type: "story_mention" }, actions: [{ type: "send_text", text: "Thank you!" }] }, { status: "ACTIVE", priority: 5 })).toMatchObject({ status: "ACTIVE", priority: 5 });
      // The same for two accounts, or for a post that is not there, is refused as everywhere.
      expect(await refused(call(token, "create_automation", { name: "By hand", definition: { version: 1, trigger: { type: "comment", match: "any", mediaIds: ["gone"] }, actions: [{ type: "private_reply", text: "Hi" }] } }))).toMatchObject({ error: "unknown_posts" });
      expect(await refused(call(token, "create_automation", { name: "By hand", definition: { trigger: { type: "message" } } }))).toMatchObject({ error: "invalid_definition", message: expect.stringContaining("version") });
      expect(await rows(id)).toHaveLength(3);
    });

    it("makes one for a Facebook Page", async () => {
      const { id, token } = await ownerKey();
      await prisma.facebookPageConnection.create({ data: { id: `fb_${id}`, workspaceId: id, pageId: `page_${id}`, pageName: "Acme", accessTokenEncrypted: "sealed" } });
      const definition = { version: 1, trigger: { type: "comment", match: "any" }, actions: [{ type: "private_reply", text: "Thanks!" }] };
      const made = await ok(call(token, "create_automation", { name: "Page", facebookPageId: `page_${id}`, definition }));
      expect(made).toMatchObject({ facebookPageId: `page_${id}`, automation: { posts: "every_post" } });
      expect(await row(made.automation.automationId)).toMatchObject({ provider: "FACEBOOK", facebookPageId: `page_${id}`, instagramAccountId: null });
      const { automationId } = made.automation;
      expect((await ok(call(token, "create_automation", { name: "Page", facebookPageId: `page_${id}`, definition }))).automation.automationId).toBe(automationId);
      await ok(call(token, "update_automation", { automationId, publicReplies: ["Look at our shop", "All in our shop"], keywords: ["price"] }));
      expect((await row(automationId)).definition).toMatchObject({ trigger: { match: "keyword", keywords: ["price"] }, actions: [{ type: "private_reply", text: "Look at our shop", textVariants: ["All in our shop"] }] });
      expect(await refused(call(token, "update_automation", { automationId, posts: ["1_2"] }))).toMatchObject({ error: "unknown_posts", message: expect.stringContaining("Facebook") });
      expect(await refused(call(token, "create_automation", { name: "Both", facebookPageId: "a", instagramAccountId: "b", definition }))).toMatchObject({ error: "either_or" });
      expect(await refused(call(token, "create_automation", { name: "Theirs", facebookPageId: "page_of_others", definition }))).toMatchObject({ message: expect.stringContaining("not connected") });
    });
  });

  describe("changing one", () => {
    it("changes what is named and nothing else, and says whether people notice", async () => {
      const { token, automationId } = await withWinter();
      const before = await definitionOf(automationId);
      const saved = await ok(call(token, "update_automation", { automationId, link: shop("new"), linkButtonText: null, name: "Winter sale" }));
      expect(saved).toMatchObject({ message: "Saved. It is switched on, so it answers real people from now on.", automation: { name: "Winter sale", status: "ACTIVE", revision: 2, link: shop("new") } });
      expect(await definitionOf(automationId)).toEqual({ ...before, delivery: { text: "Here it is", url: shop("new") } });
      // How it was is kept, under the name of whoever changed it.
      expect(await prisma.automationVersion.findMany({ where: { automationId } })).toEqual([expect.objectContaining({ name: "Winter", definition: before })]);

      const off = await ok(call(token, "update_automation", { automationId, status: "PAUSED" }));
      expect(off).toMatchObject({ message: expect.stringContaining("switched off, and answers nobody"), automation: { status: "PAUSED" } });
      expect(await ok(call(token, "update_automation", { automationId, status: "PAUSED" }))).toMatchObject({ message: expect.stringMatching(/^Nothing was changed/), automation: { revision: 3 } });
    });

    it("keeps every one of several changes at the same moment", async () => {
      const { token, automationId } = await withWinter();
      const changes = [
        { link: shop("new") }, { openingMessage: "Hello!" }, { keywords: ["price"] }, { publicReplies: ["Look in your messages"] }, { dailyLimit: 50 }, { name: "Sale" },
      ];
      await Promise.all(changes.map((change) => ok(call(token, "update_automation", { automationId, ...change }))));
      expect(await row(automationId)).toMatchObject({
        name: "Sale", version: 7, status: "ACTIVE",
        definition: { trigger: { keywords: ["price"], mediaIds: ["r1"] }, publicReplies: ["Look in your messages"], openingMessage: { text: "Hello!" }, delivery: { text: "Here it is", url: shop("new") }, dailySendLimit: 50 },
      });
    });

    it("moves it to other posts, and keeps those it has although Instagram no longer lists them", async () => {
      const { token, account, automationId } = await withWinter();
      instagram.posts.set(account, instagram.posts.get(account)!.filter(({ id }) => id !== "r1"));
      await ok(call(token, "update_automation", { automationId, posts: ["r1", "r2"] }));
      expect((await definitionOf(automationId)).trigger).toMatchObject({ source: "specific_media", mediaIds: ["r1", "r2"], mediaSnapshots: [{ id: "r1", caption: "The first" }, { id: "r2" }] });
      expect(await refused(call(token, "update_automation", { automationId, posts: ["r2", "gone"] }))).toMatchObject({ error: "unknown_posts", postIds: ["gone"] });
      expect((await ok(call(token, "update_automation", { automationId, posts: "every_post" }))).automation).toMatchObject({ posts: "every_post" });
      expect((await definitionOf(automationId)).trigger).toMatchObject({ source: "all_media", mediaIds: [], mediaSnapshots: [] });
    });

    it("asks for an account first when an old automation has none and there are several", async () => {
      const { id, token, automationId } = await withWinter();
      await prisma.automation.update({ where: { id: automationId }, data: { instagramAccountId: null } });
      expect((await ok(call(token, "update_automation", { automationId, posts: ["r1", "r2"] }))).automation.posts).toHaveLength(2);
      await connectTestAccount(prisma, id, "acme.studio", [reel("s1")]);
      expect(await refused(call(token, "update_automation", { automationId, posts: ["r1", "r3"] }))).toMatchObject({ error: "no_account" });
      // What has nothing to do with posts goes on as before.
      expect((await ok(call(token, "update_automation", { automationId, link: shop("new") }))).automation.link).toBe(shop("new"));
    });

    it("gives it its turn on its new posts, unless a priority was named", async () => {
      const { id, token, account, automationId } = await withWinter();
      const { automation } = await ok(call(token, "create_comment_automation", { ...WINTER, name: "A general one", posts: "every_post", link: shop("all"), priority: 3, status: "ACTIVE" }));
      expect(await linkFor(id, account, "r1", "link")).toBe(shop("all"));
      expect(await ok(call(token, "update_automation", { automationId, posts: ["r1", "r2"] }))).toMatchObject({ automation: { priority: 4 }, warnings: [expect.stringContaining("goes before “A general one”")] });
      expect([await linkFor(id, account, "r2", "link"), await linkFor(id, account, "r3", "link")]).toEqual([shop("r1"), shop("all")]);
      expect((await ok(call(token, "update_automation", { automationId, posts: ["r1"], priority: 0 }))).automation.priority).toBe(0);
      expect(automation.priority).toBe(3);
    });

    it("waits for another post when it is asked to, and otherwise stays with the one it found", async () => {
      const { token } = await withWinter();
      const { automation } = await ok(call(token, "create_comment_automation", { ...WINTER, name: "Next", posts: "next_post", status: "ACTIVE" }));
      const { automationId } = automation;
      await prisma.automation.update({ where: { id: automationId }, data: { boundMediaId: "r5" } });
      expect((await ok(call(token, "update_automation", { automationId, link: shop("new") }))).automation).toMatchObject({ posts: "next_post", attachedTo: "r5" });
      const waiting = (await ok(call(token, "update_automation", { automationId, posts: "next_post" }))).automation;
      expect(waiting).toMatchObject({ posts: "next_post" });
      expect(waiting).not.toHaveProperty("attachedTo");
      expect((await row(automationId)).boundMediaId).toBeNull();
    });

    it("takes a whole definition only at the revision it was read at", async () => {
      const { token, automationId } = await withWinter();
      const { trigger: { mediaSnapshots: _posts, ...trigger }, ...rest } = await definitionOf(automationId);
      const definition = { ...rest, trigger: { ...trigger, mediaIds: ["r1", "r3"] }, publicReplies: ["One", "Two"] };
      const update = (more: object) => call(token, "update_automation", { automationId, definition, ...more });
      expect(await refused(update({}))).toMatchObject({ error: "revision_needed" });
      expect(await refused(update({ revision: 1, link: shop("new") }))).toMatchObject({ error: "either_or" });
      expect((await ok(update({ revision: 1 }))).automation).toMatchObject({ revision: 2, posts: [{ postId: "r1" }, { postId: "r3" }] });
      expect(await refused(update({ revision: 1 }))).toMatchObject({ error: "changed_meanwhile", automation: { revision: 2 } });
      expect(await refused(call(token, "update_automation", { automationId, revision: 1, name: "Old news" }))).toMatchObject({ error: "changed_meanwhile" });
      expect(await row(automationId)).toMatchObject({ name: "Winter", version: 2, definition: { publicReplies: ["One", "Two"], trigger: { mediaSnapshots: [{ id: "r1" }, { id: "r3" }] } } });
    });

    it("saves nothing at all when a part does not fit, or it cannot be switched on", async () => {
      const { id, token, automationId } = await withWinter("plan_free");
      const change = (more: object) => refused(call(token, "update_automation", { automationId, ...more }));
      expect(await change({ link: "https://tinyurl.com/x", name: "New" })).toMatchObject({ error: "invalid_definition", message: expect.stringMatching(/^Nothing was saved\. .*tinyurl\.com/) });
      expect(await change({ keywords: [","], name: "New" })).toMatchObject({ error: "cannot_change", problems: [{ field: "keywords" }] });
      expect(await change({})).toMatchObject({ error: "nothing_to_change" });
      await prisma.automation.update({ where: { id: automationId }, data: { status: "PAUSED" } });
      await prisma.instagramConnection.updateMany({ where: { workspaceId: id }, data: { status: "EXPIRED" } });
      expect(await change({ status: "ACTIVE", name: "New" })).toMatchObject({ error: expect.any(String), message: expect.stringMatching(/^Nothing was saved\. .*no longer connected/) });
      expect(await row(automationId)).toMatchObject({ name: "Winter", version: 1, status: "PAUSED" });
      expect(await refused(call(token, "update_automation", { automationId: "automation_none", name: "New" }))).toMatchObject({ error: "not_found" });
    });
  });
});
