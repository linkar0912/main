import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AutomationRepository } from "../repository";
import { sealSecret } from "../security/secrets";
import { testDatabaseUrl } from "@/src/test/postgres";
import type { FlowDefinitionV1 } from "./types";

const limit = vi.hoisted(() => ({ value: 2 as number | null }));
vi.mock("server-only", () => ({}));
vi.mock("../notifications", () => ({ notifyWorkspaceManagers: vi.fn(async () => true) }));
vi.mock("../entitlements/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../entitlements/service")>()),
  getEntitlementService: () => ({ getMonthlyDeliveryLimit: async () => limit.value }),
}));

const url = testDatabaseUrl();
// These load the shared database client, which reads its address when it is imported.
const { FacebookApiError } = await import("../facebook/client");
const { processNormalizedFacebookEvent } = await import("../facebook/runner");
const { createMemoryRepository } = await import("../memory-repository");
const { currentPeriodStart, executeOutboundDelivery } = await import("./outbound-delivery");
const TOKEN_KEY = "a".repeat(64);

type Store = { repository: AutomationRepository; workspaceId: string };

/** How many of this month's messages are taken: the highest limit that still refuses one more. */
async function used({ repository, workspaceId }: Store): Promise<number> {
  for (let monthlyLimit = 1; ; monthlyLimit += 1) {
    const deliveryKey = `probe:${randomUUID()}`;
    const { status } = await repository.prepareOutboundDelivery({
      deliveryKey, workspaceId, kind: "CLASSIC_ACTION", payload: {}, owner: "probe", leaseUntil: new Date().toISOString(), periodStart: currentPeriodStart(new Date()), monthlyLimit,
    });
    await repository.releaseOutboundDeliveryReservation(deliveryKey);
    if (status === "CLAIMED") return monthlyLimit - 1;
  }
}

function rules(open: () => Promise<Store>) {
  let store: Store;
  let pageId: string;
  beforeEach(async () => {
    limit.value = 2;
    store = await open();
    pageId = `page_${randomUUID().slice(0, 12)}`;
    await store.repository.upsertFacebookPage({ workspaceId: store.workspaceId, pageId, pageName: "Shop", accessTokenEncrypted: sealSecret("token", TOKEN_KEY), status: "CONNECTED" });
    await store.repository.createAutomation(store.workspaceId, {
      name: "Page reply", provider: "FACEBOOK", facebookPageId: pageId, status: "ACTIVE",
      definition: { version: 1, trigger: { type: "comment", match: "any", keywords: [], mediaIds: [] }, conditions: [], actions: [{ type: "private_reply", text: "Thanks!" }] } as FlowDefinitionV1,
    });
  });
  const alert = (kind: "LEAD_EMAIL" | "LEAD_WEBHOOK", send = async () => ({ id: "alert" }), deliveryKey = `lead:${randomUUID()}`) => executeOutboundDelivery({
    deliveryKey, workspaceId: store.workspaceId, kind, payload: { to: "owner@example.com" }, claimLeaseMs: 30_000, repository: store.repository, networkFailuresAreRetryable: true,
  }, send);
  const message = (send = async () => ({ id: "message" })) => executeOutboundDelivery({
    deliveryKey: `message:${randomUUID()}`, workspaceId: store.workspaceId, kind: "CLASSIC_ACTION", payload: { text: "Hi" }, claimLeaseMs: 30_000, repository: store.repository,
  }, send);
  const comment = (post = vi.fn(async () => ({ id: "reply" })), id: string = randomUUID()) => processNormalizedFacebookEvent(
    { id, pageId, postId: "post_1", commentId: `comment_${id}`, senderId: `fan_${id}`, senderName: "Maya", text: "hello", timestamp: Date.now() },
    store.repository, { client: { postCommentReply: post } as never, tokenEncryptionKey: TOKEN_KEY },
  );

  it("never counts an alert to the business, and sends it when the month's messages are used up", async () => {
    await alert("LEAD_EMAIL");
    await alert("LEAD_WEBHOOK");
    expect(await used(store)).toBe(0);
    await message();
    await message();
    await expect(message()).resolves.toMatchObject({ status: "FAILED", reason: "QUOTA_REJECTED" });
    await expect(alert("LEAD_EMAIL")).resolves.toMatchObject({ status: "SENT" });
    expect(await used(store)).toBe(2);
  });

  it("gives back a day's places that were not used, and never more than were taken", async () => {
    const { repository, workspaceId } = store;
    const [{ id }] = await repository.listAutomations(workspaceId);
    const day = "2026-12-28";
    expect(await repository.claimAutomationSendSlots(id, day, 2, 3)).toBe(true);
    expect(await repository.claimAutomationSendSlots(id, day, 2, 3)).toBe(false);
    await repository.releaseAutomationSendSlots(id, day, 1);
    expect(await repository.claimAutomationSendSlots(id, day, 2, 3)).toBe(true);
    await repository.releaseAutomationSendSlots(id, day, 9);
    expect(await repository.claimAutomationSendSlots(id, day, 3, 3)).toBe(true);
    expect(await repository.claimAutomationSendSlots(id, day, 1, 3)).toBe(false);
  });

  it("sends an alert once, and again only after it certainly failed", async () => {
    const send = vi.fn(async () => ({ id: "alert" }));
    const [same, flakyKey] = [`lead:${randomUUID()}`, `lead:${randomUUID()}`];
    await Promise.all([alert("LEAD_EMAIL", send, same), alert("LEAD_EMAIL", send, same), alert("LEAD_EMAIL", send, same)]);
    await expect(alert("LEAD_EMAIL", send, same)).resolves.toMatchObject({ status: "SENT", reused: true });
    expect(send).toHaveBeenCalledTimes(1);

    const flaky = vi.fn().mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValue({ id: "alert" });
    await expect(alert("LEAD_WEBHOOK", flaky, flakyKey)).resolves.toMatchObject({ status: "FAILED", retryable: true });
    await expect(alert("LEAD_WEBHOOK", flaky, flakyKey)).resolves.toMatchObject({ status: "SENT" });
  });

  it("counts a reply from a Facebook Page like an Instagram one, and stops at the plan's limit", async () => {
    await expect(comment()).resolves.toMatchObject({ sent: 1 });
    expect(await used(store)).toBe(1);
    await message();

    const post = vi.fn(async () => ({ id: "reply" }));
    await expect(comment(post, "over")).resolves.toMatchObject({ sent: 0, failed: 1 });
    expect(post).not.toHaveBeenCalled();
    const [automation] = await store.repository.listAutomations(store.workspaceId);
    expect(await store.repository.getExecution(store.workspaceId, `${automation!.id}:over`)).toMatchObject({ status: "FAILED", reason: "monthly_limit" });
    limit.value = null;
    await expect(comment()).resolves.toMatchObject({ sent: 1 });
  });

  it("gives a message back when Facebook refused the reply, and counts a repeated comment once", async () => {
    const refused = vi.fn(async () => { throw new FacebookApiError("no", 400, true, false, 200); });
    await comment(refused as never);
    expect(refused).toHaveBeenCalledTimes(1);
    expect(await used(store)).toBe(0);
    await comment(undefined, "same");
    await comment(undefined, "same");
    expect(await used(store)).toBe(1);
  });
}

describe("what counts as a message, in memory", () => {
  rules(async () => {
    return { repository: createMemoryRepository(), workspaceId: `workspace_${randomUUID()}` };
  });
});

describe.skipIf(!url)("what counts as a message, on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("../prisma");
  const { reconcileUsageReservations } = await import("../admin/system/usage-reconciliation");
  const open = async () => {
    const workspaceId = `workspace_${randomUUID()}`;
    await prisma.workspace.create({ data: { id: workspaceId, name: "Test", slug: workspaceId, entitlement: { create: { planId: "plan_free" } } } });
    return { repository: createPrismaRepository(prisma), workspaceId };
  };
  afterAll(async () => { await prisma.$disconnect(); });
  rules(open);

  it("takes alerts that an older release counted off the month with Recount plan usage", async () => {
    const store = await open();
    const { repository, workspaceId } = store;
    for (const kind of ["LEAD_EMAIL", "CLASSIC_ACTION"] as const) {
      await repository.prepareOutboundDelivery({ deliveryKey: `old:${kind}:${workspaceId}`, workspaceId, kind, payload: {}, owner: "old", leaseUntil: new Date().toISOString(), periodStart: currentPeriodStart(new Date()), monthlyLimit: null });
      await repository.completeOutboundDelivery(`old:${kind}:${workspaceId}`, "old", "id", new Date().toISOString());
    }
    expect(await used(store)).toBe(2);
    await reconcileUsageReservations(prisma);
    expect(await used(store)).toBe(1);
  });
});
