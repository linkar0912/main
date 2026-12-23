import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getValidatedSession: vi.fn(),
  createTrackedLink: vi.fn(),
  countTrackedLinks: vi.fn(),
  listTrackedLinks: vi.fn(),
  countTrackedLinkClicks: vi.fn(),
  assertEntitled: vi.fn(),
}));

vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => ({ createTrackedLink: mocks.createTrackedLink, countTrackedLinks: mocks.countTrackedLinks, listTrackedLinks: mocks.listTrackedLinks, countTrackedLinkClicks: mocks.countTrackedLinkClicks }) }));
vi.mock("@/src/lib/entitlements/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/entitlements/service")>()),
  getEntitlementService: () => ({ assertEntitled: mocks.assertEntitled }),
}));

const { GET, POST } = await import("./route");

describe("POST /api/links", () => {
  beforeEach(() => {
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "u1", workspaceId: "w1" });
    mocks.createTrackedLink.mockReset();
    mocks.countTrackedLinks.mockReset().mockResolvedValue({ inUse: 0, deleted: 0 });
    mocks.assertEntitled.mockReset().mockResolvedValue(undefined);
  });

  const create = (slug: string) => POST(new Request("https://app.linkar.in/api/links", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ slug, destination: "https://example.com/guide" }),
  }));

  it("creates sixty links an hour for a workspace, and asks to wait after that", async () => {
    mocks.createTrackedLink.mockImplementation(async (_workspaceId: string, input: { slug: string }) => ({ id: input.slug, slug: input.slug }));
    mocks.getValidatedSession.mockResolvedValue({ userId: "u1", workspaceId: "busy" });
    const answers = [];
    for (let index = 0; index < 61; index += 1) answers.push(await create(`link-${index}`));
    expect(answers.slice(0, 60).every((answer) => answer.status === 200)).toBe(true);
    expect(answers[60].status).toBe(429);
    expect((await answers[60].json()).error).toBe("That is a lot of new links in one hour. Wait a while, then try again.");
    expect(mocks.createTrackedLink).toHaveBeenCalledTimes(60);
    // Another workspace is not held up by it.
    mocks.getValidatedSession.mockResolvedValue({ userId: "u2", workspaceId: "calm" });
    expect((await create("other")).status).toBe(200);
  });

  it("counts deleted links too, because they stay for their clicks", async () => {
    mocks.countTrackedLinks.mockResolvedValue({ inUse: 4_000, deleted: 6_000 });
    const response = await create("one-more");
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("This workspace has made 10,000 links, which is the most it can hold. Write to support if you need more.");
    expect(mocks.createTrackedLink).not.toHaveBeenCalled();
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

describe("GET /api/links", () => {
  it("asks the database for a page it can give", async () => {
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "u1", workspaceId: "w1" });
    mocks.countTrackedLinks.mockReset().mockResolvedValue({ inUse: 0, deleted: 0 });
    mocks.listTrackedLinks.mockReset().mockResolvedValue([]);
    for (const query of ["", "?limit=10&offset=50", "?limit=2.5&offset=7.5", "?limit=1e309&offset=1e309", "?limit=-3&offset=-3", "?limit=x&offset=x"]) {
      expect((await GET(new Request(`https://app.linkar.in/api/links${query}`))).status, query).toBe(200);
    }
    expect(mocks.listTrackedLinks.mock.calls.map(([, limit, { offset }]) => [limit, offset])).toEqual([
      [25, 0], [10, 50], [2, 7], [100, 2_147_483_647], [1, 0], [25, 0],
    ]);
  });

  it("counts clicks only when they are asked for", async () => {
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "u1", workspaceId: "w1" });
    mocks.countTrackedLinks.mockReset().mockResolvedValue({ inUse: 2, deleted: 0 });
    mocks.listTrackedLinks.mockReset().mockResolvedValue([{ id: "a", slug: "bio" }, { id: "b", slug: "sale" }]);
    mocks.countTrackedLinkClicks.mockReset().mockResolvedValue({ a: 12, b: 0 });
    const list = async (query: string) => (await (await GET(new Request(`https://app.linkar.in/api/links${query}`))).json()).data;

    expect(await list("")).toEqual([{ id: "a", slug: "bio" }, { id: "b", slug: "sale" }]);
    expect(mocks.countTrackedLinkClicks).not.toHaveBeenCalled();
    expect(await list("?include=clicks")).toEqual([{ id: "a", slug: "bio", totalClicks: 12 }, { id: "b", slug: "sale", totalClicks: 0 }]);
    expect(mocks.countTrackedLinkClicks).toHaveBeenCalledExactlyOnceWith("w1", ["a", "b"]);
  });
});
