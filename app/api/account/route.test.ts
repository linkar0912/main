import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";

const mocks = vi.hoisted(() => ({
  getValidatedSession: vi.fn(),
  getUser: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("@/src/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/src/lib/auth/session")>();
  return {
    ...actual,
    getValidatedSession: mocks.getValidatedSession,
    checkValidatedSession: async (request: Request) => ({ session: await mocks.getValidatedSession(request), authUnavailable: false }),
  };
});

vi.mock("@/src/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({ auth: { getUser: mocks.getUser, signOut: mocks.signOut } }),
}));

vi.mock("@/src/lib/workspace-mcp/keys", () => ({ endKeysOfPerson: vi.fn() }));

let repository = createMemoryRepository();

vi.mock("@/src/lib/repository-provider", () => ({
  getRepository: () => repository,
}));

const { GET, POST } = await import("./route");
const { logger } = await import("@/src/lib/logger");
const { resolveApplicationAccess } = await import("@/src/lib/auth/application-access");

describe("GET /api/account", () => {
  beforeEach(() => {
    repository = createMemoryRepository();
    mocks.getValidatedSession.mockReset();
    mocks.getUser.mockReset();
  });

  it("returns the signed-in member's real workspace role", async () => {
    await repository.ensureWorkspace("workspace_1", "owner@example.com");
    await repository.addMember("workspace_1", "member@example.com", "MEMBER");
    mocks.getValidatedSession.mockResolvedValue({
      userId: "user_1",
      email: "member@example.com",
      workspaceId: "workspace_1",
    });
    mocks.getUser.mockResolvedValue({
      data: { user: { email: "member@example.com", created_at: "2026-08-20T00:00:00.000Z", email_confirmed_at: null } },
      error: null,
    });

    const response = await GET(new Request("http://localhost/api/account"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      email: "member@example.com",
      role: "MEMBER",
      plan: "free",
      planName: "Free",
    });
  });

  it("returns 404 when the session is valid but Supabase has no matching user", async () => {
    mocks.getValidatedSession.mockResolvedValue({
      userId: "missing_user",
      email: "missing@example.com",
      workspaceId: "workspace_1",
    });
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: { message: "not found" } });

    const response = await GET(new Request("http://localhost/api/account"));

    expect(response.status).toBe(404);
  });
});

describe("POST /api/account logout-all", () => {
  beforeEach(() => {
    repository = createMemoryRepository();
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "user_1", email: "owner@example.com", workspaceId: "workspace_1" });
    mocks.signOut.mockReset().mockResolvedValue({ error: null });
  });

  it("also rejects access tokens that were issued before the sign-out", async () => {
    await repository.ensureWorkspace("workspace_1", "owner@example.com", "user_1");
    const now = Math.floor(Date.now() / 1_000);
    const access = (issuedAt: number, signedInAt = issuedAt) =>
      resolveApplicationAccess({ userId: "user_1", email: "owner@example.com", issuedAt, signedInAt }, { repository });
    expect(await access(now - 60)).toMatchObject({ workspaceId: "workspace_1" });

    const form = new URLSearchParams({ action: "logout-all" });
    const response = await POST(new Request("http://localhost/api/account", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    }));

    expect(response.headers.get("location")).toContain("/login?loggedOut=all");
    expect(mocks.signOut).toHaveBeenCalledWith({ scope: "global" });
    // A JWT another device obtained a minute ago no longer passes the gate...
    expect(await access(now - 60)).toEqual({ denied: "session-ended" });
    // ...nor does the token that device gets by refreshing the same session...
    expect(await access(now + 60, now - 60)).toEqual({ denied: "session-ended" });
    // ...while a fresh sign-in afterwards does.
    expect(await access(now + 1)).toMatchObject({ workspaceId: "workspace_1" });
  });

  it("holds, and clears this browser, when Supabase refuses to end the sessions", async () => {
    await repository.ensureWorkspace("workspace_1", "owner@example.com", "user_1");
    mocks.signOut.mockResolvedValueOnce({ error: Object.assign(new Error("Service Unavailable"), { name: "AuthRetryableFetchError", status: 503 }) });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    const response = await POST(new Request("http://localhost/api/account", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "action=logout-all",
    }));

    expect(response.headers.get("location")).toContain("/login?loggedOut=all");
    expect(mocks.signOut.mock.calls).toEqual([[{ scope: "global" }], [{ scope: "local" }]]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("did not end"), expect.objectContaining({ userId: "user_1", status: 503 }));
    const now = Math.floor(Date.now() / 1_000);
    expect(await resolveApplicationAccess({ userId: "user_1", email: "owner@example.com", issuedAt: now + 60, signedInAt: now - 60 }, { repository })).toEqual({ denied: "session-ended" });
  });

  it("says so, and signs nobody out, when the database does not answer", async () => {
    await repository.ensureWorkspace("workspace_1", "owner@example.com", "user_1");
    vi.spyOn(repository, "revokeUserSessions").mockRejectedValue(new Error("connection refused"));
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const response = await POST(new Request("http://localhost/api/account", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "action=logout-all",
    }));
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get("location")!).searchParams.get("accountError")).toBe("logout-all");
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  });

  it("refuses a cross-site form post", async () => {
    const response = await POST(new Request("http://localhost/api/account", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" },
      body: "action=logout-all",
    }));
    expect(response.status).toBe(403);
    expect(mocks.signOut).not.toHaveBeenCalled();
  });
});
