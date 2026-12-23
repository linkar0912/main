import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_RESULT_CHARACTERS } from "@/src/lib/mcp/tool-result";
import type { RouteCall, RouteResult } from "@/src/lib/mcp/call-route";
import type { AutomationRecord } from "@/src/lib/repository";
import type { WorkspaceKeyPrincipal } from "@/src/lib/workspace-mcp/principal";
import { reel } from "@/src/test/instagram-posts";
import { BLANK_CAMPAIGN } from "./automations-change";

vi.mock("server-only", () => ({}));

const { copyAutomationToPosts } = await import("./automations-copy");
const { logger } = await import("@/src/lib/logger");

// Where a call of its own accord stops, with a stand-in for the routes.

const KEY = { keyId: "key_1", workspaceId: "w" } as WorkspaceKeyPrincipal;
const posts = Array.from({ length: 60 }, (_, index) => reel(`r${index}`, `Reel ${index}`));
const others = posts.slice(1).map(({ id }) => id);

function campaign(id: string, mediaIds: string[], name = id): AutomationRecord {
  return {
    id, name, workspaceId: "w", provider: "INSTAGRAM", instagramAccountId: "ig", status: "ACTIVE", version: 1, priority: 0, createdAt: "", updatedAt: "",
    definition: {
      ...BLANK_CAMPAIGN, trigger: { ...BLANK_CAMPAIGN.trigger, source: "specific_media", mediaIds, mediaSnapshots: posts.filter((post) => mediaIds.includes(post.id)) },
      openingMessage: { text: "Hi", optInButtonLabel: "Get it" }, delivery: { text: "Here", url: "https://shop.example.in/one" },
    },
  };
}

describe("one call of copy_automation_to_posts", () => {
  let saved: AutomationRecord[];
  /** What the create route does; by default it saves. */
  let create: (body: AutomationRecord) => RouteResult | Promise<RouteResult>;
  const save = (body: AutomationRecord): RouteResult => {
    const record = { ...body, id: `automation_${saved.length}`, workspaceId: "w", version: 1, createdAt: "", updatedAt: "" };
    saved.push(record);
    return { ok: true, status: 201, body: { data: record } };
  };
  async function route(_handler: unknown, { method, route: path, body }: RouteCall): Promise<RouteResult> {
    if (path === "/api/meta/connection") return { ok: true, status: 200, body: { data: [{ igUserId: "ig", username: "acme", status: "CONNECTED" }] } };
    if (path === "/api/meta/media") return { ok: true, status: 200, body: { data: posts, paging: {} } };
    return method === "GET" ? { ok: true, status: 200, body: { data: saved } } : create(body as AutomationRecord);
  }
  async function copy(input: Record<string, unknown>) {
    const parsed = copyAutomationToPosts.schema.parse({ automationId: "original", ...input });
    const { content, isError = false } = await copyAutomationToPosts.run(parsed, { key: KEY, call: route });
    return { isError, text: content[0]!.text, value: JSON.parse(content[0]!.text) };
  }
  const to = (ids: string[]) => ids.map((postId) => ({ postId, link: `https://shop.example.in/${postId}` }));
  const ids = (rows: { postId: string }[]) => rows.map(({ postId }) => postId);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-23T10:00:00Z") });
    saved = [campaign("original", ["r0"], "Winter")];
    create = save;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("makes 25, names the others, and the same call again makes those", async () => {
    const input = { posts: to(others) };
    const first = await copy(input);
    expect(ids(first.value.made)).toEqual(others.slice(0, 25));
    expect(first.value).toMatchObject({ left: others.slice(25), message: "Made 25 copies of “Winter”, as drafts, so switched off. That is as much as one call does. 34 posts are left.", next: expect.stringContaining("Send the same call again") });

    const second = await copy(input);
    expect(ids(second.value.made)).toEqual(others.slice(25, 50));
    expect(second.value.left).toEqual(others.slice(50));
    const third = await copy(input);
    expect(ids(third.value.made)).toEqual(others.slice(50));
    expect(third.value).not.toHaveProperty("left");
    expect(new Set(saved.map(({ definition }) => (definition.version === 2 ? definition.trigger.mediaIds.join() : ""))).size).toBe(60);
    expect(saved).toHaveLength(60);
  });

  it("starts no more after a minute, well before the request would be cut", async () => {
    create = (body) => { vi.setSystemTime(Date.now() + 9_000); return save(body); };
    const { value, isError } = await copy({ posts: to(others.slice(0, 12)) });
    expect(isError).toBe(false);
    expect(ids(value.made)).toEqual(others.slice(0, 7));
    expect(value.left).toEqual(others.slice(7, 12));
  });

  it("goes on after a post that could not be made, says why, and stops after three in a row", async () => {
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    let tried = 0;
    create = (body) => {
      tried += 1;
      if (tried === 2) return { ok: false, status: 400, body: { error: "The post you picked is on @acme.studio.", code: "posts_on_another_account", mediaIds: ["r2"] } };
      if (tried === 3) throw new Error("connection to 10.0.0.5 lost");
      if (tried > 4) return { ok: false, status: 500, body: { error: "Could not save this automation. Try again in a moment." } };
      return save(body);
    };
    const { value, isError } = await copy({ posts: to(others.slice(0, 10)) });
    expect(isError).toBe(false);
    expect(ids(value.made)).toEqual(["r1", "r4"]);
    expect(value.failed).toEqual([
      { postId: "r2", because: "posts_on_another_account", message: "The post you picked is on @acme.studio." },
      { postId: "r3", because: "unclear", message: expect.stringContaining("Something went wrong") },
      ...["r5", "r6", "r7"].map((postId) => ({ postId, because: "failed", message: "Could not save this automation. Try again in a moment." })),
    ]);
    expect(value.left).toEqual(["r8", "r9", "r10"]);
    expect(value.message).toContain("Stopped after 3 failures in a row.");
    expect(value.next).toContain("Send the same call again");
    expect(JSON.stringify(value)).not.toContain("10.0.0.5");
    expect(logged).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ keyId: "key_1", error: "connection to 10.0.0.5 lost" }));
  });

  it("does not advise the same call again when it would be refused again", async () => {
    create = (body) => (body.definition.trigger.type === "comment" && body.definition.trigger.mediaIds[0] === "r2"
      ? { ok: false, status: 400, body: { error: "The post you picked is on @acme.studio.", code: "posts_on_another_account" } } : save(body));
    const { value } = await copy({ posts: to(["r1", "r2"]), status: "ACTIVE" });
    expect(value).toMatchObject({ made: [{ postId: "r1" }], failed: [{ postId: "r2" }], message: "Made 1 copy of “Winter”, switched on: it answers real people from now on. 1 post got none; `failed` says why." });
    expect(value).not.toHaveProperty("next");
  });

  it("stops at once when the key has ended, and is an error when it made nothing", async () => {
    create = (body) => (saved.length > 2 ? { ok: false, status: 401, body: { error: "Unauthorized" } } : save(body));
    const first = await copy({ posts: to(others.slice(0, 5)) });
    expect(first).toMatchObject({ isError: false, value: { left: ["r3", "r4", "r5"], message: expect.stringContaining("This key no longer opens the workspace.") } });
    expect(await copy({ posts: to(others.slice(2, 5)) })).toMatchObject({ isError: true, value: { error: "unauthorized", made: [], left: ["r3", "r4", "r5"] } });
  });

  it("does not make another one when an earlier call is already at it, and shows that one as it is", async () => {
    const theirs = { ...campaign("automation_9", ["r1"], "Winter: Reel 1"), status: "DRAFT" as const };
    create = () => ({ ok: true, status: 200, body: { data: theirs, replayed: true } });
    const { value } = await copy({ posts: to(["r1"]), status: "ACTIVE" });
    expect(value).toMatchObject({
      message: "No copy was made. 1 was there already, made by the same call before.",
      made: [{ postId: "r1", automationId: "automation_9", status: "DRAFT", link: "https://shop.example.in/one", madeEarlier: true }], next: expect.stringContaining("set_automation_status"),
    });
    expect(value).not.toHaveProperty("warnings");
  });

  it("answers in full even when a hundred posts have automations with long names and links", async () => {
    const many = Array.from({ length: 100 }, (_, index) => `r${index}`);
    posts.push(...Array.from({ length: 40 }, (_, index) => reel(`r${60 + index}`)));
    for (const name of ["a", "b"]) saved.push(...many.map((postId) => {
      const one = campaign(`automation_${name}_${postId}_${"x".repeat(20)}`, [postId], "न".repeat(120));
      return { ...one, definition: { ...one.definition, delivery: { text: "Here", url: `https://shop.example.in/${"x".repeat(1_500)}` } } } as AutomationRecord;
    }));
    const { value, text } = await copy({ posts: to(many) });
    expect(value.skipped).toHaveLength(100);
    expect(value.skipped[0]).toMatchObject({ postId: "r0", because: "is_the_original", automations: [{ automationId: "original" }, {}] });
    expect(value.skipped[99]).toEqual({ postId: "r99", because: "has_another" });
    expect(text.length).toBeLessThan(MAX_RESULT_CHARACTERS);
  });
});
