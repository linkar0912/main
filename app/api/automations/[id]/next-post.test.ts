import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import { processNormalizedEvent } from "@/src/lib/automation/runner";
import type { FlowDefinitionV2 } from "@/src/lib/automation/types";
import { sealSecret } from "@/src/lib/security/secrets";

/**
 * "My next post" attaches itself to the first post published after it was
 * switched on. Only a change to that setting (or the owner asking) may start
 * the wait again: a corrected typo, or a pause, must not stop it answering on
 * the post it is running on.
 */
const mocks = vi.hoisted(() => ({ getValidatedSession: vi.fn() }));
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));

let repository = createMemoryRepository();
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));

const { PATCH } = await import("./route");
const { POST: RESTORE } = await import("./versions/[versionId]/restore/route");

const SWITCHED_ON = "2026-12-20T00:00:00.000Z";
const PUBLISHED = "2026-12-21T10:00:00.000Z";
const definition: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "next_media", mediaIds: [], mediaSnapshots: [], match: "keyword", keywords: ["guide"] },
  publicReplies: [],
  openingMessage: { text: "Want the guide?", optInButtonLabel: "Get guide" },
  followGate: { required: false, notFollowingMessage: "Follow first", recheckButtonLabel: "Done" },
  delivery: { text: "Here is the gudie", url: "https://example.com/guide" },
};
const corrected: FlowDefinitionV2 = { ...definition, delivery: { ...definition.delivery, text: "Here is the guide" } };
const specificPosts: FlowDefinitionV2 = {
  ...definition,
  trigger: {
    ...definition.trigger,
    source: "specific_media",
    mediaIds: ["reel_old"],
    mediaSnapshots: [{ id: "reel_old", mediaType: "VIDEO", permalink: "https://www.instagram.com/reel/reel_old", timestamp: "2026-11-01T10:00:00.000Z" }],
  },
};

const key = randomBytes(32).toString("hex");

function patch(body: unknown) {
  return PATCH(
    new Request("http://localhost/api/automations/campaign", { method: "PATCH", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: "campaign" }) },
  );
}

let comments = 0;
/** A comment on `mediaId`; resolves true when the campaign answered it. */
async function comment(mediaId: string, publishedAt = PUBLISHED): Promise<boolean> {
  comments += 1;
  const id = `comment_${comments}`;
  const sendPrivateReply = vi.fn(async () => ({ recipient_id: `person_${id}`, message_id: `message_${id}` }));
  await processNormalizedEvent({
    id, accountId: "ig_1", type: "comment.created", commentId: id, mediaId, text: "guide", timestamp: Date.now(), username: "x", senderId: `sender_${id}`,
  } as never, repository, {
    client: {
      sendPrivateReply,
      sendDirectMessage: vi.fn(),
      replyToComment: vi.fn(),
      sendQuickReply: vi.fn(),
      getUserFollowStatus: vi.fn(),
      getMedia: vi.fn(async () => ({
        id: mediaId, mediaType: "VIDEO", mediaProductType: "REELS", permalink: `https://www.instagram.com/reel/${mediaId}`, timestamp: publishedAt,
      })),
    } as never,
    tokenEncryptionKey: key,
    interactionSecret: "secret",
    campaignsEnabled: true,
  } as never);
  return sendPrivateReply.mock.calls.length > 0;
}

const current = async () => (await repository.getAutomation("workspace_1", "campaign"))!;

beforeEach(async () => {
  repository = createMemoryRepository();
  await repository.ensureWorkspace("workspace_1", "owner@linkar.in", "user_1");
  for (const igUserId of ["ig_1", "ig_2"]) {
    await repository.upsertConnection({
      workspaceId: "workspace_1", igUserId, username: igUserId, accessTokenEncrypted: sealSecret("token", key), status: "CONNECTED",
    });
  }
  await repository.createAutomation("workspace_1", {
    id: "campaign", name: "My next Reel", definition, status: "ACTIVE", activatedAt: SWITCHED_ON, instagramAccountId: "ig_1",
  });
  mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "user_1", email: "owner@linkar.in", workspaceId: "workspace_1" });
});

describe("a live “My next post” campaign", () => {
  it("keeps answering on its post after a small edit", async () => {
    expect(await comment("reel_live")).toBe(true);

    // The builder sends the whole definition and the status with every save.
    expect((await patch({ provider: "INSTAGRAM", instagramAccountId: "ig_1", name: "My next Reel", status: "ACTIVE", definition: corrected })).status).toBe(200);

    expect(await current()).toMatchObject({ status: "ACTIVE", boundMediaId: "reel_live" });
    expect(await comment("reel_live")).toBe(true);
    expect(await comment("reel_later", "2026-12-22T10:00:00.000Z")).toBe(false);
  });

  it("keeps answering on its post after a pause", async () => {
    expect(await comment("reel_live")).toBe(true);

    expect((await patch({ status: "PAUSED" })).status).toBe(200);
    expect(await comment("reel_live")).toBe(false);
    expect((await patch({ status: "ACTIVE" })).status).toBe(200);

    expect(await comment("reel_live")).toBe(true);
  });

  it("keeps its post when it is turned off, edited and turned on again", async () => {
    expect(await comment("reel_live")).toBe(true);

    await patch({ status: "DRAFT", definition: corrected });
    await patch({ status: "ACTIVE", definition: corrected });

    expect(await comment("reel_live")).toBe(true);
  });

  it("still catches the post published while it was waiting, when the edit comes before the first comment", async () => {
    // Switched on, Reel published, typo fixed, and only then a first comment.
    expect((await patch({ definition: corrected })).status).toBe(200);

    expect((await current()).activatedAt).toBe(SWITCHED_ON);
    expect(await comment("reel_live")).toBe(true);
  });

  it("waits again when the setting is changed to “My next post”", async () => {
    expect(await comment("reel_live")).toBe(true);
    await patch({ definition: specificPosts });
    expect(await comment("reel_live")).toBe(false);

    const switchedBack = await patch({ definition: corrected });

    const { data } = await switchedBack.json() as { data: { boundMediaId?: string; activatedAt: string } };
    expect(data.boundMediaId).toBeUndefined();
    expect(Date.parse(data.activatedAt)).toBeGreaterThan(Date.parse(PUBLISHED));
    expect(await comment("reel_live")).toBe(false);
    expect(await comment("reel_next", new Date(Date.now() + 60_000).toISOString())).toBe(true);
  });

  it("waits again when the setting is changed while it is paused, then switched on", async () => {
    expect(await comment("reel_live")).toBe(true);
    await patch({ status: "PAUSED", definition: specificPosts });
    await patch({ definition: corrected });
    await patch({ status: "ACTIVE" });

    expect((await current()).boundMediaId).toBeUndefined();
    expect(await comment("reel_live")).toBe(false);
  });

  it("waits again when it moves to another Instagram account", async () => {
    expect(await comment("reel_live")).toBe(true);

    await patch({ provider: "INSTAGRAM", instagramAccountId: "ig_2", definition: corrected });

    expect((await current()).boundMediaId).toBeUndefined();
    expect(Date.parse((await current()).activatedAt!)).toBeGreaterThan(Date.parse(PUBLISHED));
  });

  it("waits again when the owner asks for it, and keeps the old post in the history", async () => {
    expect(await comment("reel_live")).toBe(true);

    const response = await patch({ waitForNextPost: true });

    expect(response.status).toBe(200);
    const { data } = await response.json() as { data: { boundMediaId?: string; status: string; activatedAt: string } };
    expect(data.status).toBe("ACTIVE");
    expect(data.boundMediaId).toBeUndefined();
    expect(Date.parse(data.activatedAt)).toBeGreaterThan(Date.parse(PUBLISHED));
    expect(await comment("reel_live")).toBe(false);
    const [version] = await repository.listAutomationVersions("workspace_1", "campaign", 5);
    expect(version.boundMediaId).toBe("reel_live");
  });

  it("refuses to wait for a next post when the automation is not set to one", async () => {
    await patch({ definition: specificPosts });

    const response = await patch({ waitForNextPost: true });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/“My next post”/);
  });

  it("keeps its post when an older version without one is restored", async () => {
    await patch({ definition: corrected });
    const [beforeItAttached] = await repository.listAutomationVersions("workspace_1", "campaign", 1);
    expect(beforeItAttached.boundMediaId).toBeUndefined();
    expect(await comment("reel_live")).toBe(true);

    const response = await RESTORE(new Request("http://localhost", { method: "POST" }), {
      params: Promise.resolve({ id: "campaign", versionId: beforeItAttached.id }),
    });

    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({ boundMediaId: "reel_live", definition });
    expect(await comment("reel_later", "2026-12-22T10:00:00.000Z")).toBe(false);
    expect(await comment("reel_live")).toBe(true);
  });
});
