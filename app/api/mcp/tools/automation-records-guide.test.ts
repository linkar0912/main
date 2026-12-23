import { beforeAll, describe, expect, it, vi } from "vitest";

import { validateFlowDefinition } from "@/src/lib/automation/definition";
import { matchesTrigger } from "@/src/lib/automation/match";
import type {
  CommentTrigger,
  EmailCaptureField,
  EmailDelivery,
  FlowAction,
  FlowCondition,
  FlowDefinitionV1,
  FlowDefinitionV2,
  FlowEmailCapture,
  FlowFollowUp,
  FlowSchedule,
} from "@/src/lib/automation/types";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import { runWithWorkspaceKey, type WorkspaceKeyPrincipal } from "@/src/lib/workspace-mcp/principal";

import type { Fields } from "../tool";

// The guide is what Claude writes definitions from, so all of it is held
// against the route that takes them.

vi.mock("server-only", () => ({}));

const repository = createMemoryRepository();
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository, isDemoMode: () => false }));

const { POST } = await import("@/app/api/automations/route");
const { AUTOMATION_FORMAT, FORMAT_EXAMPLES, AUTOMATION_GUIDE_TOOLS } = await import("./automation-records-guide");

const KEY: WorkspaceKeyPrincipal = { keyId: "key_1", label: "Laptop", canWrite: true, expiresAt: "2027-12-01T00:00:00.000Z", userId: "user_1", email: "owner@example.test", workspaceId: "workspace_1", role: "OWNER" };

beforeAll(async () => {
  await repository.upsertConnection({ workspaceId: KEY.workspaceId, igUserId: "1789", username: "acme", accessTokenEncrypted: "sealed", status: "CONNECTED" });
  await repository.upsertFacebookPage({ workspaceId: KEY.workspaceId, pageId: "42", pageName: "Acme", accessTokenEncrypted: "sealed", status: "CONNECTED" });
});

/** As create_automation sends it: with the details of the posts, which the guide leaves out. */
function withPostDetails(definition: Fields): Fields {
  if (definition.version !== 2) return definition;
  const trigger = definition.trigger as { mediaIds: string[] };
  const mediaSnapshots = trigger.mediaIds.map((id) => ({ id, mediaType: "IMAGE", permalink: `https://www.instagram.com/p/${id}/`, timestamp: "2026-12-01T10:00:00.000Z" }));
  return { ...definition, trigger: { ...trigger, mediaSnapshots } };
}

const ON_INSTAGRAM = { provider: "INSTAGRAM", instagramAccountId: "1789" };
const ON_FACEBOOK = { provider: "FACEBOOK", facebookPageId: "42" };

async function save(definition: Fields, where: Fields = ON_INSTAGRAM): Promise<{ status: number; error?: string; saved?: Fields }> {
  const response = await runWithWorkspaceKey(KEY, () => POST(new Request("http://localhost:3000/api/automations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...where, name: "Test", definition: withPostDetails(definition) }),
  })));
  const body = await response.json();
  return { status: response.status, error: body.error, saved: body.data?.definition };
}

/** Times are kept as they are, in another way of writing them. */
const inUtc = (definition: Fields): Fields => JSON.parse(JSON.stringify(definition), (key, value) => (key.endsWith("sAt") ? new Date(value).toISOString() : value));

/** Accepted, and nothing in it is unknown to the app: that would be dropped without a word. */
async function expectTaken(definition: Fields, where?: Fields) {
  const { status, error, saved } = await save(definition, where);
  expect(error).toBeUndefined();
  expect(status).toBe(201);
  expect(saved).toMatchObject(inUtc(definition));
}

describe("the examples in the guide", () => {
  it.each(FORMAT_EXAMPLES)("$when", async ({ definition }) => {
    expect(AUTOMATION_FORMAT).toContain(JSON.stringify(definition));
    await expectTaken(definition);
  });
});

describe("the format as the guide writes it", () => {
  const read = (json: string): Fields => JSON.parse(json.replace(/\s\/\/ .*$/gm, "").replaceAll("https://...", "https://example.com/x"));
  /** The blocks that stand alone, from a line with { to one with }. */
  const blocks = [...AUTOMATION_FORMAT.matchAll(/^\{\n[\s\S]*?^\}$/gm)].map(([block]) => read(block));
  /** What the lists name, one per line. */
  const listed = [...AUTOMATION_FORMAT.matchAll(/^- (\{"type"[^{}]*\})/gm)].map(([, piece]) => read(piece));
  const piece = (start: string) => read(AUTOMATION_FORMAT.slice(AUTOMATION_FORMAT.indexOf(start)).match(/\{[^{}]*\}/)![0]);
  const message = (rest: Fields): Fields => ({ version: 1, trigger: { type: "message", match: "keyword", keywords: ["hi"] }, conditions: [], actions: [{ type: "send_text", text: "Hello" }], ...rest });
  const comment = (rest: Fields): Fields => ({ version: 1, trigger: { type: "comment", match: "keyword", keywords: ["hi"], mediaIds: [] }, conditions: [], actions: [{ type: "private_reply", text: "Hello" }], ...rest });
  const ofType = (types: string[]) => listed.filter(({ type }) => types.includes(String(type)));

  it("version 2, with and without the follow check", async () => {
    const [{ trigger, ...rest }] = blocks;
    const { replyOncePerUser, ...where } = trigger as Fields;
    // Saved without it, because that is how it is when it is left out; false is kept.
    expect(replyOncePerUser).toBe(true);
    const version2 = { ...rest, trigger: where };
    expect(version2).toMatchObject({ version: 2 });
    await expectTaken(version2);
    await expectTaken({ ...rest, trigger: { ...where, replyOncePerUser: false } });
    await expectTaken({ ...version2, followGate: piece('"followGate": {"required": true') });
  });

  it("every way to start version 1", async () => {
    const triggers = ofType(["message", "story_reply", "story_mention", "first_contact", "referral", "optin", "comment"]);
    expect(triggers).toHaveLength(7);
    for (const trigger of triggers) await expectTaken(trigger.type === "comment" ? comment({ trigger }) : message({ trigger }));
  });

  it("every check", async () => {
    const checks = ofType(["contains_keyword", "media_is"]);
    expect(checks).toHaveLength(2);
    await expectTaken(comment({ conditions: checks }));
  });

  it("every message", async () => {
    const messages = ofType(["send_text", "send_button", "send_link", "send_image", "quick_replies"]);
    expect(messages).toHaveLength(5);
    for (const action of messages) await expectTaken(message({ actions: [action] }));
    await expectTaken(comment({ actions: [piece('{"type": "private_reply"')] }));
  });

  it("on a Facebook Page only version 1, for comments", async () => {
    await expectTaken(comment({}), ON_FACEBOOK);
    for (const wrong of [blocks[0], message({})]) expect(await save(wrong, ON_FACEBOOK)).toMatchObject({ status: 400, error: "invalid_channel_definition" });
  });

  it("the question for the email address, the reminders, the limits", async () => {
    const [, emailCapture] = blocks;
    expect(emailCapture.promptText).toBeTruthy();
    await expectTaken(message({ emailCapture, followUps: [{ ...piece('{"delayMinutes": 60'), url: "https://example.com/x" }] }));
    await expectTaken(message({ dailySendLimit: 200, schedule: { ...piece('"schedule": {'), endsAt: "2030-01-31T21:00:00+05:30" } }));
  });
});

// Everything the app knows. A new kind or field stops the type check here until it is in the guide.
const KINDS = {
  triggers: { comment: 1, message: 1, story_reply: 1, story_mention: 1, first_contact: 1, referral: 1, optin: 1 } satisfies Record<FlowDefinitionV1["trigger"]["type"], 1>,
  checks: { contains_keyword: 1, media_is: 1 } satisfies Record<FlowCondition["type"], 1>,
  messages: { private_reply: 1, send_text: 1, send_link: 1, send_button: 1, send_image: 1, quick_replies: 1 } satisfies Record<FlowAction["type"], 1>,
  modes: { any: 1, all: 1, exact: 1, regex: 1, contains: 1 } satisfies Record<NonNullable<CommentTrigger["mode"]>, 1>,
  sources: { specific_media: 1, all_media: 1, next_media: 1 } satisfies Record<FlowDefinitionV2["trigger"]["source"], 1>,
};
const FIELDS = {
  version1: { version: 1, trigger: 1, conditions: 1, actions: 1, dailySendLimit: 1, schedule: 1, emailCapture: 1, followUps: 1 } satisfies Record<keyof FlowDefinitionV1, 1>,
  version2: { version: 1, trigger: 1, publicReplies: 1, openingMessage: 1, followGate: 1, delivery: 1, dailySendLimit: 1, schedule: 1 } satisfies Record<keyof FlowDefinitionV2, 1>,
  campaignTrigger: { type: 1, source: 1, mediaIds: 1, match: 1, keywords: 1, replyOncePerUser: 1 } satisfies Record<Exclude<keyof FlowDefinitionV2["trigger"], "mediaSnapshots">, 1>,
  opening: { text: 1, textVariants: 1, optInButtonLabel: 1 } satisfies Record<keyof FlowDefinitionV2["openingMessage"], 1>,
  followGate: { required: 1, notFollowingMessage: 1, recheckButtonLabel: 1 } satisfies Record<keyof FlowDefinitionV2["followGate"], 1>,
  link: { text: 1, textVariants: 1, url: 1, buttonLabel: 1 } satisfies Record<keyof FlowDefinitionV2["delivery"], 1>,
  commentTrigger: { type: 1, match: 1, keywords: 1, mediaIds: 1, mode: 1, phrase: 1, negativeKeywords: 1, replyPerMedia: 1, replyOncePerUser: 1 } satisfies Record<keyof CommentTrigger, 1>,
  schedule: { startsAt: 1, endsAt: 1 } satisfies Record<keyof FlowSchedule, 1>,
  reminder: { delayMinutes: 1, text: 1, buttonLabel: 1, url: 1 } satisfies Record<keyof FlowFollowUp, 1>,
  email: { promptText: 1, retryText: 1, confirmationText: 1, delivery: 1, notifyUrl: 1, fields: 1, exitText: 1 } satisfies Record<keyof FlowEmailCapture, 1>,
  question: { id: 1, question: 1, kind: 1, exitKeywords: 1 } satisfies Record<keyof EmailCaptureField, 1>,
  leadEmail: { subject: 1, message: 1, linkUrl: 1, linkLabel: 1, replyTo: 1 } satisfies Record<keyof EmailDelivery, 1>,
};

describe("the guide as a whole", () => {
  it("names everything there is", () => {
    const names = [...Object.values(KINDS), ...Object.values(FIELDS)].flatMap((group) => Object.keys(group));
    expect(names.filter((name) => !AUTOMATION_FORMAT.includes(`"${name}"`))).toEqual([]);
  });

  it("stays short, and comes as Linkar's own text", async () => {
    expect(AUTOMATION_FORMAT.length).toBeLessThan(12_500);
    const [tool] = AUTOMATION_GUIDE_TOOLS;
    const { content } = await tool.run({}, { key: KEY, call: () => { throw new Error("not needed"); } });
    expect(content).toEqual([{ type: "text", text: AUTOMATION_FORMAT }]);
  });
});

describe("what the guide says about keywords is what the app does", () => {
  const starts = (trigger: Fields, text: string) => {
    const type = trigger.type ?? "message";
    const definition = validateFlowDefinition({ version: 1, trigger: { type, match: "keyword", ...(type === "comment" ? { mediaIds: [] } : {}), ...trigger }, conditions: [], actions: [{ type: type === "comment" ? "private_reply" : "send_text", text: "Hello" }] });
    return matchesTrigger(definition as FlowDefinitionV1, { id: `${JSON.stringify(trigger)} ${text}`, accountId: "1789", type: type === "comment" ? "comment.created" : "message.received", text, timestamp: 1 });
  };

  it.each<[said: string, trigger: Fields, fits: string, doesNot: string]>([
    ["capitals and accents make no difference", { keywords: ["Café"] }, "one CAFE please", "tea please"],
    ["as a whole word or phrase", { keywords: ["send me the guide"] }, "please send me the guide!", "send the guide to me"],
    ['"any" (one of them, as whole words', { mode: "any", keywords: ["price", "cost"] }, "the cost?", "prices?"],
    ['"all" (every one of them)', { mode: "all", keywords: ["blue", "size"] }, "which size is the blue one", "the blue one"],
    ['"exact" (nothing but the keyword)', { mode: "exact", keywords: ["price"] }, "Price", "price please"],
    ['"contains" (also inside a longer word', { mode: "contains", keywords: ["price"] }, "prices?", "cost?"],
    ['"phrase": true reads all keywords together as one phrase', { type: "comment", mode: "contains", phrase: true, keywords: ["send", "guide"] }, "please send guide", "guide, please send"],
    ['"regex" (patterns', { mode: "regex", keywords: ["sizes? \\d+"] }, "do you have size 42", "do you have my size"],
    ["a comment with one gets no answer", { type: "comment", keywords: ["guide"], negativeKeywords: ["scam"] }, "guide please", "this guide is a scam"],
  ])("%s", (said, trigger, fits, doesNot) => {
    expect(AUTOMATION_FORMAT).toContain(said);
    expect([starts(trigger, fits), starts(trigger, doesNot)]).toEqual([true, false]);
  });
});

describe("the limits the guide names are those of the app", () => {
  const letters = (count: number) => "x".repeat(count);
  const list = <T>(count: number, make: (index: number) => T) => Array.from({ length: count }, (_, index) => make(index));
  const words = (count: number) => list(count, (index) => `word ${index}`);
  const campaign = (change: { trigger?: Fields; opening?: Fields; gate?: Fields; link?: Fields } & Fields): Fields => {
    const { trigger, opening, gate, link, ...rest } = change;
    return {
      version: 2,
      trigger: { type: "comment", source: "all_media", mediaIds: [], match: "keyword", keywords: ["hi"], ...trigger },
      publicReplies: [],
      openingMessage: { text: "Hello", optInButtonLabel: "Yes", ...opening },
      followGate: { required: false, ...gate },
      delivery: { text: "Here", url: "https://example.com", ...link },
      ...rest,
    };
  };
  const message = (rest: Fields): Fields => ({ version: 1, trigger: { type: "message", match: "keyword", keywords: ["hi"] }, conditions: [], actions: [{ type: "send_text", text: "Hello" }], ...rest });
  const comment = (trigger: Fields, action: Fields = {}, rest: Fields = {}): Fields => ({ version: 1, trigger: { type: "comment", match: "keyword", keywords: ["hi"], mediaIds: [], ...trigger }, conditions: [], actions: [{ type: "private_reply", text: "Hello", ...action }], ...rest });
  const email = (rest: Fields): Fields => message({ emailCapture: { promptText: "Email?", confirmationText: "Thanks", ...rest } });
  const question = (rest: Fields) => email({ fields: [{ id: "city", question: "City?", ...rest }] });

  // What the guide says, the definition with `n` of it, and the highest `n` that is taken.
  const LIMITS: [said: string, make: (n: number) => Fields, most: number][] = [
    ["with specific_media 1 to 100 postIds", (n) => campaign({ trigger: { source: "specific_media", mediaIds: words(n) } }), 100],
    ["1 to 50, each", (n) => campaign({ trigger: { keywords: words(n) } }), 50],
    ["each up to 100 characters", (n) => campaign({ trigger: { keywords: [letters(n)] } }), 100],
    ["up to 5 answers under the comment", (n) => campaign({ publicReplies: words(n) }), 5],
    ["up to 5 other wordings", (n) => campaign({ opening: { textVariants: words(n) } }), 5],
    ["// optional, up to 5\n", (n) => campaign({ link: { textVariants: words(n) } }), 5],
    ["mediaIds [] is every post, otherwise up to 100", (n) => comment({ mediaIds: words(n) }), 100],
    ["up to 20 words", (n) => comment({ negativeKeywords: words(n) }), 20],
    ["words of 80 characters", (n) => comment({ negativeKeywords: [letters(n)] }), 80],
    ["another text, up to 500 characters", (n) => comment({ replyPerMedia: { "1790": letters(n) } }), 500],
    ["patterns of up to 100 characters", (n) => comment({ mode: "regex", keywords: [letters(n)] }), 100],
    ["up to 10 more checks", (n) => comment({}, {}, { conditions: list(n, () => ({ type: "contains_keyword", keywords: ["blue"] })) }), 10],
    ["for a comment exactly one", (n) => comment({}, {}, { actions: list(n, () => ({ type: "private_reply", text: "Hello" })) }), 1],
    ["with up to 4 variants", (n) => comment({}, { textVariants: words(n) }), 4],
    ["for all others 1 to 3", (n) => message({ actions: list(n, () => ({ type: "send_text", text: "Hello" })) }), 3],
    ["1 to 4 answers to tap", (n) => message({ actions: [{ type: "quick_replies", text: "Which?", replies: words(n) }] }), 4],
    ["up to 2 reminders", (n) => message({ followUps: list(n, () => ({ delayMinutes: 60, text: "Still there?" })) }), 2],
    ["1 to 10080 minutes later", (n) => message({ followUps: [{ delayMinutes: n, text: "Still there?" }] }), 10_080],
    ["up to 5 more questions", (n) => email({ fields: list(n, (index) => ({ id: `q${index}`, question: "City?" })) }), 5],
    ["(optional, up to 10) ends the questions", (n) => question({ exitKeywords: words(n) }), 10],
    ["Each text up to 500 characters", (n) => email({ promptText: letters(n) }), 500],
    ["a question 300", (n) => question({ question: letters(n) }), 300],
    ["its id 40", (n) => question({ id: letters(n) }), 40],
    ["starts with in a day, 1 to 1000", (n) => campaign({ dailySendLimit: n }), 1_000],
    ["640 characters in a message with a button or link", (n) => campaign({ opening: { text: letters(n) } }), 640],
    ["640 characters in a message with a button or link", (n) => campaign({ link: { text: letters(n) } }), 640],
    ["640 characters in a message with a button or link", (n) => message({ actions: [{ type: "send_link", text: letters(n), url: "https://example.com" }] }), 640],
    ["20 on a button", (n) => campaign({ opening: { optInButtonLabel: letters(n) } }), 20],
    ["20 on a button", (n) => campaign({ link: { buttonLabel: letters(n) } }), 20],
    ["20 on a button", (n) => campaign({ gate: { required: true, notFollowingMessage: "Follow first", recheckButtonLabel: letters(n) } }), 20],
    ["20 on a button", (n) => message({ actions: [{ type: "send_button", text: "Here", buttonLabel: letters(n), url: "https://example.com" }] }), 20],
    ["1000 bytes in any other message", (n) => message({ actions: [{ type: "send_text", text: letters(n) }] }), 1_000],
    ["a Hindi letter takes 3", (n) => message({ actions: [{ type: "send_text", text: "क".repeat(n) }] }), 333],
    ["an emoji 4", (n) => message({ actions: [{ type: "send_text", text: "🎁".repeat(n) }] }), 250],
  ];

  it.each(LIMITS)("%s", async (said, make, most) => {
    expect(AUTOMATION_FORMAT).toContain(said);
    expect(await save(make(most))).toMatchObject({ status: 201 });
    expect(await save(make(most + 1))).toMatchObject({ status: 400 });
  });

  it("asks for at least one where the guide says so", async () => {
    for (const none of [
      campaign({ trigger: { source: "specific_media" } }),
      campaign({ trigger: { keywords: [] } }),
      campaign({ dailySendLimit: 0 }),
      message({ actions: [] }),
      message({ actions: [{ type: "quick_replies", text: "Which?", replies: [] }] }),
      message({ followUps: [{ delayMinutes: 0, text: "Still there?" }] }),
    ]) expect(await save(none)).toMatchObject({ status: 400 });
  });

  it("refuses what the guide rules out", async () => {
    for (const wrong of [
      campaign({ trigger: { match: "any" } }),
      campaign({ link: { url: "http://example.com" } }),
      campaign({ link: { url: "https://bit.ly/abc" } }),
      campaign({ gate: { required: true } }),
      comment({}, {}, { emailCapture: { promptText: "Email?", confirmationText: "Thanks" } }),
      comment({}, {}, { followUps: [{ delayMinutes: 60, text: "Still there?" }] }),
      message({ trigger: { type: "first_contact" }, conditions: [{ type: "contains_keyword", keywords: ["blue"] }] }),
      message({ actions: [{ type: "private_reply", text: "Hello" }] }),
      message({ trigger: { type: "message", match: "keyword", keywords: ["(?=x)"], mode: "regex" } }),
    ]) expect(await save(wrong)).toMatchObject({ status: 400 });
  });
});
