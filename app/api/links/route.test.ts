import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getValidatedSession: vi.fn(),
  createTrackedLink: vi.fn(),
  assertEntitled: vi.fn(),
}));

vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => ({ createTrackedLink: mocks.createTrackedLink }) }));
vi.mock("@/src/lib/entitlements/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/entitlements/service")>()),
  getEntitlementService: () => ({ assertEntitled: mocks.assertEntitled }),
}));

const { POST } = await import("./route");

describe("POST /api/links", () => {
  beforeEach(() => {
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "u1", workspaceId: "w1" });
    mocks.createTrackedLink.mockReset();
    mocks.assertEntitled.mockReset().mockResolvedValue(undefined);
  });

  it("returns the literal tracked-link feature contract", async () => {
    const { EntitlementError } = await import("@/src/lib/entitlements/service");
    mocks.assertEntitled.mockRejectedValue(new EntitlementError("entitlement_required", "tracked_links"));

    const response = await POST(new Request("https://app.linkar.in/api/links", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "guide", destination: "https://example.com/guide" }),
    }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "entitlement_required", capability: "tracked_links", plan: { key: "creator", name: "Creator" } });
    expect(mocks.createTrackedLink).not.toHaveBeenCalled();
  });

  it("refuses an expiry that has passed, and keeps one still to come", async () => {
    mocks.createTrackedLink.mockResolvedValue({ id: "link_1" });
    const create = (expiresAt: string) => POST(new Request("https://app.linkar.in/api/links", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "guide", destination: "https://example.com/guide", expiresAt }),
    }));

    const late = await create(new Date(Date.now() - 60_000).toISOString());
    expect(late.status).toBe(400);
    await expect(late.json()).resolves.toEqual({ error: "Choose an expiry time in the future." });
    expect(mocks.createTrackedLink).not.toHaveBeenCalled();

    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    expect((await create(expiresAt)).status).toBe(200);
    expect(mocks.createTrackedLink).toHaveBeenCalledWith("w1", expect.objectContaining({ expiresAt }));
  });

  it("maps a slug taken by any workspace to 409", async () => {
    mocks.createTrackedLink.mockRejectedValue(new Error('Slug "guide" is already used'));

    const response = await POST(new Request("https://app.linkar.in/api/links", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "guide", destination: "https://example.com/guide" }),
    }));

    expect(response.status).toBe(409);
  });
});
