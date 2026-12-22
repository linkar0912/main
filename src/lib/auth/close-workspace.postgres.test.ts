import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";

const mocks = vi.hoisted(() => ({ cancel: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/after-response", () => ({ afterResponse: () => undefined }));
vi.mock("@/src/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/src/lib/billing/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/billing/service")>()),
  getBillingService: () => ({ cancelRenewal: mocks.cancel }),
}));

const url = testDatabaseUrl();

describe.skipIf(!url)("closing a workspace that pays, on Postgres", async () => {
  if (!url) return;
  const { prisma, createPrismaRepository } = await import("@/src/lib/prisma");
  const { BillingServiceError } = await import("@/src/lib/billing/service");
  const { closeWorkspace } = await import("./close-workspace");
  const store = createPrismaRepository(prisma);

  let ws: string;
  let owner: string;
  const billing = { requestId: "r", userId: "u", email: "e", workspaceId: "w", ipHash: "h", userAgent: "a" };
  const close = () => closeWorkspace({ workspaceId: ws, userId: owner, name: "Shop", billing });
  const subscribe = (data: { status: "ACTIVE" | "HALTED" | "CANCELLED"; cancelAtPeriodEnd?: boolean; unconfirmedAction?: string }) => prisma.billingSubscription.create({
    data: {
      id: `sub_${ws}`, workspaceId: ws, planId: "plan_growth", interval: "MONTHLY", providerSubscriptionId: `rzp_${ws}`, providerPlanId: "rzp_plan", providerStatus: data.status.toLowerCase(), ...data,
    },
  });

  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(async () => {
    mocks.cancel.mockReset().mockResolvedValue({ status: "scheduled" });
    ws = `workspace_${randomUUID()}`;
    owner = randomUUID();
    await store.ensureWorkspace(ws, `${owner}@example.com`, owner);
    await store.renameWorkspace(ws, "Shop");
  });

  it("stops the plan from renewing, then closes", async () => {
    await subscribe({ status: "ACTIVE" });
    mocks.cancel.mockImplementation(async () => {
      expect(await store.getWorkspaceStatus(ws)).toBe("ACTIVE");
      return { status: "scheduled" };
    });
    expect(await close()).toBeNull();
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith(ws, billing);
    expect(await store.getWorkspaceStatus(ws)).toBe("DELETION_PENDING");
  });

  it.each([["provider_unavailable", "renewal_unavailable"], ["subscription_conflict", "renewal_refused"], ["billing_not_configured", "renewal_refused"]] as const)(
    "stays open when that fails (%s)", async (code, failure) => {
      await subscribe({ status: "HALTED" });
      mocks.cancel.mockRejectedValue(new BillingServiceError(code));
      expect(await close()).toBe(failure);
      expect(await store.getWorkspaceStatus(ws)).toBe("ACTIVE");
    });

  it("stays open while the payment service has not confirmed, and asks again at the next try", async () => {
    await subscribe({ status: "ACTIVE", cancelAtPeriodEnd: true, unconfirmedAction: "cancel" });
    mocks.cancel.mockResolvedValue({ status: "confirming" });
    expect(await close()).toBe("renewal_unavailable");
    expect(await store.getWorkspaceStatus(ws)).toBe("ACTIVE");
    mocks.cancel.mockResolvedValue({ status: "scheduled" });
    expect(await close()).toBeNull();
    expect(await store.getWorkspaceStatus(ws)).toBe("DELETION_PENDING");
  });

  it.each([["no plan", null], ["a plan that has ended", { status: "CANCELLED" }], ["a plan that ends anyway", { status: "ACTIVE", cancelAtPeriodEnd: true }]] as const)(
    "asks the payment service nothing with %s", async (_what, subscription) => {
      if (subscription) await subscribe(subscription);
      expect(await close()).toBeNull();
      expect(mocks.cancel).not.toHaveBeenCalled();
    });
});
