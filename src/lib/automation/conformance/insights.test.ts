import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// --- conformance preamble: only Meta, Redis and BullMQ are faked -----------
vi.mock("server-only", () => ({}));
// Lead webhooks resolve their host before posting; answer without real DNS.
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));
vi.mock("bullmq", async () => (await import("./fakes")).bullmqModule);
vi.mock("ioredis", async () => (await import("./fakes")).ioredisModule);
vi.mock("@/src/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/src/lib/env")>();
  const { conformanceEnv } = await import("./fakes");
  return { ...actual, getServerEnv: () => conformanceEnv(actual.getServerEnv()) };
});
// The real module, minus what has side effects: no health server, and no
// liveness watchdog (a scenario's fake clock could otherwise trip it into
// process.exit).
vi.mock("@/src/lib/worker-health", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/worker-health")>()),
  createWorkerHealthServer: () => ({ listen() {}, unref() {}, close() {} }),
  workerHealthPort: () => 0,
  startLivenessWatchdog: () => () => undefined,
}));
vi.mock("@/src/lib/automation/background-tasks", async () => (await import("./fakes")).backgroundTasksModule);
vi.mock("@/src/lib/entitlements/memory-repository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/src/lib/entitlements/memory-repository")>();
  const { planStore } = await import("./fakes");
  return {
    ...actual,
    // The plan's monthly allowance is whatever the scenario set (null = unlimited).
    createMemoryEntitlementRepository: (seed?: Parameters<typeof actual.createMemoryEntitlementRepository>[0]) => {
      const inner = actual.createMemoryEntitlementRepository(seed);
      return {
        ...inner,
        async getWorkspaceEntitlement(workspaceId: string) {
          const config = await inner.getWorkspaceEntitlement(workspaceId);
          return config && { ...config, plan: { ...config.plan, monthlyDeliveryLimit: planStore.monthlyDeliveryLimit } };
        },
      };
    },
  };
});
vi.mock("@/src/lib/auth/session", async () => ({
  getValidatedSession: async () => (await import("./fakes")).sessionStore.session,
}));

import { automationAttention } from "@/src/lib/automation-attention";
import { automationFigures, campaignFunnel, funnelDropSentence, normalizeAutomationAnalytics } from "@/src/lib/automation-analytics";
import { deriveAttentionItems } from "@/src/lib/home-attention";
import { sumPoints } from "@/src/lib/insights-summary";
import { fakeMeta, type MetaCall } from "./fakes";
import {
  addAutomation,
  commentPayload,
  deliverFacebook,
  deliverInstagram,
  drain,
  facebookCommentPayload,
  IG_ACCOUNT,
  messagePayload,
  PAGE_ID,
  person,
  postbackPayload,
  resetWorld,
  runSweep,
  seedFacebookPage,
  seedWorkspace,
  settle,
  WORKSPACE_ID,
} from "./harness";
import type { AutomationRecord, AutomationRepository } from "../../repository";
import type { FlowDefinitionV1, FlowDefinitionV2 } from "../types";

const HOUR = 60 * 60_000;
const MEDIA = { id: "media_launch", mediaType: "VIDEO" as const, mediaProductType: "REELS" as const, permalink: "https://www.instagram.com/reel/launch/", timestamp: "2026-10-01T09:00:00.000Z" };
const NO_GATE = { required: false, notFollowingMessage: "", recheckButtonLabel: "" };

const PRICE: FlowDefinitionV1 = {
  version: 1,
  trigger: { type: "message", match: "keyword", keywords: ["price"] },
  conditions: [],
  actions: [{ type: "send_text", text: "Rs 499" }],
};

function campaign(overrides: Partial<FlowDefinitionV2> = {}): FlowDefinitionV2 {
  return {
    version: 2,
    trigger: { type: "comment", source: "specific_media", mediaIds: [MEDIA.id], mediaSnapshots: [MEDIA], match: "keyword", keywords: ["link"] },
    publicReplies: ["Sent you a DM!"],
    openingMessage: { text: "Tap below.", optInButtonLabel: "Send me the link" },
    followGate: { required: true, notFollowingMessage: "Follow us first, then tap below.", recheckButtonLabel: "I followed" },
    delivery: { text: "Here it is!", url: "https://shop.example.com/launch", buttonLabel: "Open link" },
    ...overrides,
  };
}

let repository: AutomationRepository;

beforeEach(async () => {
  repository = await resetWorld();
  await seedWorkspace(repository);
});

afterEach(() => { vi.useRealTimers(); });

async function json(path: string, route: { GET: (request: Request) => Promise<Response> }) {
  const response = await route.GET(new Request(`https://app.linkar.test${path}`));
  expect(response.status).toBe(200);
  return response.json();
}
// The insights route shares an answer for a few seconds, so each call here loads it anew.
let loads = 0;
const insights = async (query: string) => json(`/api/insights?${query}`, await import(/* @vite-ignore */ `@/app/api/insights/route?load=${loads += 1}`));
const problems = async () => (await json("/api/automations/deliveries?limit=100", await import("@/app/api/automations/deliveries/route"))).data;
const failures = async () => (await json("/api/insights/failures", await import("@/app/api/insights/failures/route"))).data;

/** Replies and people as Home, Insights and the automation's own page show them. */
async function everywhere(automation: AutomationRecord) {
  const home = await insights("include=overview&days=7");
  const all = await insights("days=7");
  const own = automationFigures(normalizeAutomationAnalytics(await insights(`include=automation&automationId=${automation.id}&days=7`), 7), automation.definition.version === 2);
  return {
    home: [sumPoints(home.timeseries.sentPerDay), home.reached],
    insights: [sumPoints(all.timeseries.sentPerDay), all.reached],
    row: all.automations.find((row: { automationId: string }) => row.automationId === automation.id)?.sent,
    own: [own.sent, own.reached],
  };
}

function lastButton(kind: MetaCall["kind"]): string {
  const calls = fakeMeta.calls.filter((call) => call.kind === kind && call.buttons?.some((button) => button.type === "postback"));
  return String(calls.at(-1)?.buttons?.find((button) => button.type === "postback")?.payload);
}

describe("numbers on the screens", () => {
  it("counts a person once however often they wrote, the same everywhere", async () => {
    const automation = await addAutomation(repository, "Price", PRICE);
    const [asha, ravi, meera] = [person(), person(), person()];
    for (const from of [asha, ravi, meera, asha]) await deliverInstagram(messagePayload({ from, text: "price" }));

    expect(fakeMeta.sends()).toHaveLength(4);
    expect(await everywhere(automation)).toEqual({ home: [4, 3], insights: [4, 3], row: 4, own: [4, 3] });
  });

  it("counts people on a Facebook Page the same way", async () => {
    await seedFacebookPage(repository);
    const automation = await repository.createAutomation(WORKSPACE_ID, {
      provider: "FACEBOOK",
      name: "Page replies",
      definition: { version: 1, trigger: { type: "comment", match: "keyword", keywords: ["price"], mediaIds: [] }, conditions: [], actions: [{ type: "private_reply", text: "Rs 499" }] },
      status: "ACTIVE",
      facebookPageId: PAGE_ID,
      activatedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const asha = person();
    for (const from of [asha, asha, person()]) await deliverFacebook(facebookCommentPayload({ from, text: "price" }));

    expect(await everywhere(automation)).toEqual({ home: [3, 2], insights: [3, 2], row: 3, own: [3, 2] });
  });

  it("counts only messages that went out, and one person who commented three times once", async () => {
    const automation = await addAutomation(repository, "Launch", campaign());
    const from = person();
    await deliverInstagram(commentPayload({ from, text: "link", mediaId: MEDIA.id }));
    await deliverInstagram(postbackPayload({ from, payload: lastButton("private_reply") }));
    fakeMeta.follows.set(from, true);
    await deliverInstagram(postbackPayload({ from, payload: lastButton("direct_message"), at: Date.now() + 15_000 }));
    for (let more = 0; more < 2; more += 1) await deliverInstagram(commentPayload({ from, text: "link", mediaId: MEDIA.id }));

    const sent = fakeMeta.sends().length;
    expect(sent).toBeGreaterThanOrEqual(4);
    expect(await everywhere(automation)).toEqual({ home: [sent, 1], insights: [sent, 1], row: sent, own: [sent, 1] });
  });

  it("still names the right step once people's 24 hours are over", async () => {
    const automation = await addAutomation(repository, "Launch", campaign({ publicReplies: [] }));
    const start = Date.now();
    for (let n = 0; n < 20; n += 1) {
      const from = person();
      fakeMeta.follows.set(from, n < 5);
      await deliverInstagram(commentPayload({ from, text: "link", mediaId: MEDIA.id, at: start }));
      await deliverInstagram(postbackPayload({ from, payload: lastButton("private_reply"), at: start }));
    }
    const funnel = async () => {
      const data = normalizeAutomationAnalytics(await insights(`include=automation&automationId=${automation.id}&days=7`), 7);
      const steps = campaignFunnel(automation, data.journey, data.clicks)!;
      return { steps: steps.map((step) => `${step.label} ${step.count}`), advice: funnelDropSentence(steps) };
    };
    const sameDay = await funnel();
    expect(sameDay.steps).toEqual(["Commented 20", "Got the DM 20", "Tapped the button 20", "Followed 5", "Got the link 5", "Opened the link 0"]);
    expect(sameDay.advice).toContain("“Followed”");

    vi.useFakeTimers({ toFake: ["Date"], now: start + 26 * HOUR });
    await runSweep("Participant retention sweep");
    expect(await funnel()).toEqual(sameDay);
  });

  it("does not call a reminder that came too late a failure", async () => {
    // Saved before the reminder had to fit in Instagram's 24 hours.
    const automation = await addAutomation(repository, "Offer", {
      ...PRICE,
      followUps: [{ delayMinutes: 1_440, text: "Still interested?" }],
    } as FlowDefinitionV1);
    const start = Date.now();
    for (let n = 0; n < 4; n += 1) await deliverInstagram(messagePayload({ from: person(), text: "price", at: start }));
    vi.useFakeTimers({ toFake: ["Date"], now: start + 24 * HOUR + 5_000 });
    await drain();

    expect(await problems()).toEqual([]);
    const connections = [{ kind: "instagram" as const, name: "studio", status: "CONNECTED" as const }];
    expect(deriveAttentionItems({ connections, automations: [], automationsKnown: true, failures: await failures(), usage: null })).toEqual([]);
    expect(automationAttention(automation, { instagram: [{ igUserId: IG_ACCOUNT, username: "studio", status: "CONNECTED" }], facebook: [], failures: await problems() })).toBeNull();
    const own = await insights(`include=automation&automationId=${automation.id}&days=7`);
    expect(own.outcome).toMatchObject({ sent: 4, failed: 0, tooLate: 4, notNeeded: 0 });
  });

  it("adds up the link clicks of every post, on Insights and on the automation's page", async () => {
    const posts = Array.from({ length: 12 }, (_, index) => ({ ...MEDIA, id: `post_${index}` }));
    const automation = await addAutomation(repository, "All posts", campaign({
      followGate: NO_GATE,
      publicReplies: [],
      trigger: { type: "comment", source: "specific_media", mediaIds: posts.map((post) => post.id), mediaSnapshots: posts, match: "keyword", keywords: ["link"] },
    }));
    const { GET: openLink } = await import("@/app/api/t/[id]/route");
    for (const post of posts) {
      const from = person();
      await deliverInstagram(commentPayload({ from, text: "link", mediaId: post.id }));
      await deliverInstagram(postbackPayload({ from, payload: lastButton("private_reply") }));
      const [{ id }] = (await repository.listRecentParticipants(WORKSPACE_ID, 50, automation.id)).filter((row) => row.igScopedUserId === from);
      await openLink(new Request(`https://app.linkar.test/api/t/${id}`, { headers: { "user-agent": "Mozilla/5.0 (iPhone)" } }), { params: Promise.resolve({ id }) });
    }
    await settle();

    expect((await insights("days=7")).clicks).toBe(12);
    expect((await insights(`include=automation&automationId=${automation.id}&days=7`)).clicks).toBe(12);
  });

  it("has the same replies, people and clicks in the CSV, for Instagram, Facebook and campaigns alike", async () => {
    await seedFacebookPage(repository);
    await addAutomation(repository, "Price", PRICE);
    await addAutomation(repository, "दिवाली ऑफर", campaign({ followGate: NO_GATE }));
    await repository.createAutomation(WORKSPACE_ID, {
      provider: "FACEBOOK",
      name: "Page replies",
      definition: { version: 1, trigger: { type: "comment", match: "keyword", keywords: ["price"], mediaIds: [] }, conditions: [], actions: [{ type: "private_reply", text: "Rs 499" }] },
      status: "ACTIVE",
      facebookPageId: PAGE_ID,
      activatedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const [asha, ravi] = [person(), person()];
    for (const from of [asha, asha, ravi]) await deliverInstagram(messagePayload({ from, text: "price" }));
    await deliverFacebook(facebookCommentPayload({ from: person(), text: "price" }));
    await deliverInstagram(commentPayload({ from: asha, username: "asha.k", text: "link", mediaId: MEDIA.id }));
    await deliverInstagram(postbackPayload({ from: asha, payload: lastButton("private_reply") }));
    const [{ id }] = await repository.listRecentParticipants(WORKSPACE_ID, 1);
    const { GET: openLink } = await import("@/app/api/t/[id]/route");
    await openLink(new Request(`https://app.linkar.test/api/t/${id}`, { headers: { "user-agent": "Mozilla/5.0 (iPhone)" } }), { params: Promise.resolve({ id }) });
    await settle();

    const { GET } = await import("@/app/api/insights/export/route");
    const bytes = await (await GET(new Request("https://app.linkar.test/api/insights/export"))).arrayBuffer();
    // Without this mark Excel shows Hindi as noise.
    expect([...new Uint8Array(bytes).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const [header, ...lines] = new TextDecoder().decode(bytes).trimEnd().split("\n").map((line) => line.split(","));
    const rows = lines.map((cells) => Object.fromEntries(cells.map((cell, index) => [header[index], cell])));
    const people = (some: typeof rows) => new Set(some.map((row) => row.person_id)).size;

    const shown = await insights("days=7");
    expect(sumPoints(shown.timeseries.sentPerDay)).toBe(fakeMeta.sends().length);
    expect(rows.reduce((sum, row) => sum + Number(row.replies_sent), 0)).toBe(sumPoints(shown.timeseries.sentPerDay));
    expect(people(rows.filter((row) => Number(row.replies_sent)))).toBe(shown.reached);
    expect(people(rows.filter((row) => row.clicked_at))).toBe(shown.clicks);
    expect(rows.map((row) => row.automation_name).sort()).toEqual(["Page replies", "Price", "Price", "Price", "दिवाली ऑफर"]);
    expect(rows.find((row) => row.state === "LINK_SENT")).toMatchObject({ person_id: `'${asha}`, instagram_username: "asha.k", matched_keyword: "link", time_zone: "Asia/Kolkata" });
  });

  it("puts a reply on the workspace's own date", async () => {
    await addAutomation(repository, "Price", PRICE);
    // 2 am on 23 December in India, still the 22nd in UTC.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-22T20:30:00.000Z") });
    await deliverInstagram(messagePayload({ from: person(), text: "price" }));

    const today = async () => {
      const { timeseries } = await insights("include=overview&days=7");
      return { day: timeseries.sentPerDay.at(-1), people: timeseries.participantsPerDay.at(-1), zone: timeseries.timeZone, days: timeseries.sentPerDay.length };
    };
    expect(await today()).toEqual({ day: { day: "2026-12-23", count: 1 }, people: { day: "2026-12-23", count: 1 }, zone: "Asia/Kolkata", days: 7 });

    await repository.setMessagingWindow(WORKSPACE_ID, null, "Europe/London");
    expect(await today()).toMatchObject({ day: { day: "2026-12-22", count: 1 }, zone: "Europe/London" });
  });
});
