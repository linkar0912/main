import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { connectTestAccount, instagram, reel, useTestTokenKey } from "@/src/test/instagram-posts";
import { testDatabaseUrl } from "@/src/test/postgres";
import { workspaceKeyBench, type ToolAnswer } from "@/src/test/workspace-key";
import { FORMAT_EXAMPLES } from "./automation-records-guide";

// What one of the automation tools answers, the next one takes.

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

describe.skipIf(!url)("the automation tools together", async () => {
  if (!url) return;
  useTestTokenKey();
  const { prisma, ownerKey, call, cleanUp } = await workspaceKeyBench();
  beforeEach(() => instagram.reset());
  afterAll(cleanUp);

  async function ok(answer: Promise<ToolAnswer>): Promise<ToolAnswer["value"]> {
    const { isError, value } = await answer;
    expect(isError, JSON.stringify(value)).toBe(false);
    return value;
  }
  const saved = async (id: string) => (await prisma.automation.findUniqueOrThrow({ where: { id } })).definition;

  it.each(FORMAT_EXAMPLES)("the guide's example is made, read, sent back and switched on: $when", async ({ definition }) => {
    const { id, token } = await ownerKey();
    await connectTestAccount(prisma, id, "acme.shop", [reel("17900000000000001", "The guide")]);

    const { automation: { automationId, status } } = await ok(call(token, "create_automation", { name: "From the guide", definition }));
    expect(status).toBe("DRAFT");

    const read = await ok(call(token, "get_automation", { automationId }));
    const before = await saved(automationId);
    await ok(call(token, "update_automation", { automationId, definition: read.definition, revision: read.revision }));
    expect(await saved(automationId)).toEqual(before);

    expect((await ok(call(token, "set_automation_status", { automationIds: [automationId], status: "ACTIVE" }))).automations)
      .toEqual([expect.objectContaining({ automationId, outcome: "switched_on" })]);
    expect((await ok(call(token, "list_automations", { status: "ACTIVE" }))).automations.map((one: { automationId: string }) => one.automationId)).toEqual([automationId]);
  });

  it("the automation of one reel, for nineteen others, each with its own link", async () => {
    const { id, token } = await ownerKey();
    const ids = Array.from({ length: 20 }, (_, index) => `reel_${index + 1}`);
    await connectTestAccount(prisma, id, "acme.shop", ids.map((postId, index) => reel(postId, `Look ${index + 1}`, index)));
    const link = (postId: string) => `https://shop.example.in/${postId}`;
    await ok(call(token, "create_comment_automation", {
      name: "Link", posts: [ids[0]], keywords: ["link"], openingMessage: "Hi!", linkMessage: "Here it is", link: link(ids[0]), linkButtonText: "Open", status: "ACTIVE",
    }));

    // The original is found by its reel, as somebody would who says "the automation of my latest reel".
    const [latest] = (await ok(call(token, "list_posts", { onlyReels: true, limit: 1 }))).posts;
    const { automations: [original] } = await ok(call(token, "list_automations", { postId: latest.postId }));
    const { posts } = await ok(call(token, "list_posts", { onlyReels: true, onlyWithoutAutomation: true }));
    expect(posts.map(({ postId }: { postId: string }) => postId)).toEqual(ids.slice(1));

    const { made } = await ok(call(token, "copy_automation_to_posts", {
      automationId: original.automationId, posts: posts.map(({ postId }: { postId: string }) => ({ postId, link: link(postId) })),
    }));
    expect(made).toHaveLength(19);
    const { automations } = await ok(call(token, "set_automation_status", { automationIds: made.map((one: { automationId: string }) => one.automationId), status: "ACTIVE" }));
    expect(new Set(automations.map(({ outcome }: { outcome: string }) => outcome))).toEqual(new Set(["switched_on"]));

    for (const { automationId, postId } of made) {
      const read = await ok(call(token, "get_automation", { automationId }));
      expect(read).toMatchObject({ status: "ACTIVE", posts: [{ postId }], definition: { trigger: { mediaIds: [postId] }, delivery: { url: link(postId) } } });
    }
    expect((await ok(call(token, "list_posts", { onlyReels: true, onlyWithoutAutomation: true }))).posts).toEqual([]);
    expect((await ok(call(token, "list_automations"))).byStatus).toMatchObject({ ACTIVE: 20 });
  });
});
