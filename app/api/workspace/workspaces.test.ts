import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import { hashToken } from "@/src/lib/auth/tokens";

/** What a signed-in person can do on the workspaces page: open one, join one, start one, reopen one they closed. */
const mocks = vi.hoisted(() => ({ check: vi.fn(), seats: null as number | null }));
let repository = createMemoryRepository();

vi.mock("@/src/lib/env", () => ({
  getServerEnv: () => ({
    appUrl: "https://app.linkar.in", adminUrl: "https://admin.linkar.in", publicSiteUrl: "https://linkar.in",
    redisUrl: undefined, authSessionSecret: "test-secret-at-least-32-characters",
  }),
}));
vi.mock("@/src/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/auth/session")>()),
  checkSignedInPerson: mocks.check,
}));
vi.mock("@/src/lib/auth/seat-limit", () => ({ teamSeatLimit: async () => mocks.seats }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));
vi.mock("@/src/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const { POST: accept } = await import("@/app/api/team/invitations/accept/route");
const { POST: choose } = await import("./choice/route");
const { POST: start } = await import("./start/route");
const { POST: reopen } = await import("./reopen/route");

const signedInAs = (userId: string, email: string, denied?: string) => mocks.check.mockResolvedValue({
  person: { userId, email, issuedAt: null, signedInAt: null },
  access: denied ? { denied } : { workspaceId: "ws_own", email },
  authUnavailable: false,
});
const post = (fields: Record<string, string> = {}, headers: Record<string, string> = {}) => new Request("https://app.linkar.in/api", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://app.linkar.in", ...headers },
  body: new URLSearchParams(fields).toString(),
});
const location = (response: Response) => response.headers.get("location")?.replace("https://app.linkar.in", "");
const chosen = (response: Response) => /linkar_workspace=([^;]*)/.exec(response.headers.get("set-cookie") ?? "")?.[1];
const workspacesOf = async (userId: string) => (await repository.listWorkspaceAccess(userId)).map(({ workspaceId }) => workspaceId);

beforeEach(async () => {
  mocks.check.mockReset();
  mocks.seats = null;
  repository = createMemoryRepository();
  await repository.ensureWorkspace("ws_team", "founder@example.com", "user-founder");
  await repository.createInvitation({
    workspaceId: "ws_team", email: "sam@example.com", role: "MEMBER", tokenHash: hashToken("raw-token"),
    invitedByUserId: "user-founder", expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
});

describe("joining a team", () => {
  it("adds the workspace to the person's own and opens it", async () => {
    await repository.ensureWorkspace("ws_own", "sam@example.com", "user-sam");
    signedInAs("user-sam", "sam@example.com");
    const response = await accept(post({ invite: "raw-token", next: "/automations" }));
    expect([response.status, location(response), chosen(response)]).toEqual([303, "/automations", "ws_team"]);
    expect(response.headers.get("set-cookie")).toMatch(/HttpOnly/i);
    expect((await workspacesOf("user-sam")).sort()).toEqual(["ws_own", "ws_team"]);
  });

  it("works for someone whose only workspace is suspended", async () => {
    await repository.ensureWorkspace("ws_own", "sam@example.com", "user-sam");
    await repository.setWorkspaceLifecycle("ws_own", { status: "SUSPENDED", reason: "test", actorUserId: "admin", at: new Date().toISOString() });
    signedInAs("user-sam", "sam@example.com", "workspace-suspended");
    expect(chosen(await accept(post({ invite: "raw-token" })))).toBe("ws_team");
  });

  it("says the team is full and leaves the invitation open", async () => {
    mocks.seats = 1;
    signedInAs("user-sam", "sam@example.com", "no-workspace");
    expect(location(await accept(post({ invite: "raw-token", next: "/automations" })))).toBe("/workspaces?error=full&invite=raw-token&next=%2Fautomations");
    expect(await repository.listInvitations("ws_team")).toHaveLength(1);
    mocks.seats = 2;
    expect(chosen(await accept(post({ invite: "raw-token" })))).toBe("ws_team");
  });

  it.each([
    ["the invitation is for someone else", "user-other", "other@example.com", undefined, "/workspaces?invite=raw-token&next=%2Fdashboard"],
    ["the person is suspended", "user-sam", "sam@example.com", "person-suspended", "/workspaces?invite=raw-token&next=%2Fdashboard"],
  ])("adds nobody when %s", async (_why, userId, email, denied, expected) => {
    signedInAs(userId, email, denied);
    const response = await accept(post({ invite: "raw-token" }));
    expect([location(response), chosen(response)]).toEqual([expected, undefined]);
    expect(await repository.listMembers("ws_team")).toHaveLength(1);
  });

  it("asks a signed-out person to sign in, keeping the invitation, and does not call an outage signed out", async () => {
    mocks.check.mockResolvedValue({ person: null, authUnavailable: false });
    expect(location(await accept(post({ invite: "raw-token" })))).toBe("/login?invite=raw-token&next=%2Fdashboard");
    mocks.check.mockResolvedValue({ person: null, authUnavailable: true });
    expect(location(await accept(post({ invite: "raw-token" })))).toBe("/workspaces?error=unavailable&invite=raw-token&next=%2Fdashboard");
  });
});

describe("opening another workspace", () => {
  beforeEach(async () => {
    await repository.ensureWorkspace("ws_own", "sam@example.com", "user-sam");
    await repository.addMember("ws_team", "sam@example.com", "MEMBER", "user-sam");
    signedInAs("user-sam", "sam@example.com");
  });

  it("remembers the choice and goes on", async () => {
    const response = await choose(post({ workspaceId: "ws_team", next: "/automations" }));
    expect([response.status, location(response), chosen(response)]).toEqual([303, "/automations", "ws_team"]);
  });

  it("answers the shell without leaving its page", async () => {
    const response = await choose(post({ workspaceId: "ws_team" }, { accept: "application/json" }));
    expect([response.status, chosen(response)]).toEqual([200, "ws_team"]);
  });

  it("opens neither someone else's workspace nor one that is suspended", async () => {
    await repository.ensureWorkspace("ws_foreign", "stranger@example.com", "user-stranger");
    await repository.setWorkspaceLifecycle("ws_team", { status: "SUSPENDED", reason: "test", actorUserId: "admin", at: new Date().toISOString() });
    for (const workspaceId of ["ws_foreign", "ws_team", "", "ws_unknown"]) {
      const response = await choose(post({ workspaceId }));
      expect([location(response), chosen(response)], workspaceId).toEqual(["/workspaces?next=%2Fdashboard", undefined]);
      expect((await choose(post({ workspaceId }, { accept: "application/json" }))).status).toBe(404);
    }
  });

  it("only listens to our own pages", async () => {
    expect((await choose(post({ workspaceId: "ws_team" }, { "sec-fetch-site": "cross-site", origin: "https://evil.example" }))).status).toBe(403);
    expect((await accept(post({ invite: "raw-token" }, { "sec-fetch-site": "cross-site", origin: "https://evil.example" }))).status).toBe(403);
    expect((await start(post({}, { "sec-fetch-site": "cross-site", origin: "https://evil.example" }))).status).toBe(403);
    expect((await reopen(post({ workspaceId: "ws_own" }, { "sec-fetch-site": "cross-site", origin: "https://evil.example" }))).status).toBe(403);
  });
});

describe("starting a workspace", () => {
  it("gives a member of a team one of their own, and only one", async () => {
    await repository.addMember("ws_team", "sam@example.com", "MEMBER", "user-sam");
    signedInAs("user-sam", "sam@example.com");
    const responses = await Promise.all([start(post()), start(post())]);
    expect(new Set(responses.map(chosen)).size).toBe(1);
    expect(responses.map(location)).toEqual(["/dashboard", "/dashboard"]);
    expect(await workspacesOf("user-sam")).toHaveLength(2);
  });

  it("starts no workspace for a suspended person", async () => {
    signedInAs("user-sam", "sam@example.com", "person-suspended");
    expect(location(await start(post()))).toBe("/workspaces");
    expect(await workspacesOf("user-sam")).toEqual([]);
  });

  it("stops after a handful in a day", async () => {
    signedInAs("user-busy", "busy@example.com", "no-workspace");
    for (let attempt = 0; attempt < 5; attempt += 1) expect(location(await start(post()))).toBe("/dashboard");
    expect(location(await start(post()))).toBe("/workspaces?error=locked");
  });
});

describe("reopening a workspace", () => {
  const closeFor = (days: number) => repository.closeWorkspace({
    workspaceId: "ws_own", ownerUserId: "user-sam", at: new Date().toISOString(), deleteAt: new Date(Date.now() + days * 86_400_000).toISOString(),
  });
  beforeEach(async () => {
    await repository.ensureWorkspace("ws_own", "sam@example.com", "user-sam");
    await repository.addMember("ws_own", "founder@example.com", "ADMIN", "user-founder");
    signedInAs("user-sam", "sam@example.com", "workspace-closing");
  });

  it("opens it for its owner, at the page where the accounts are connected again", async () => {
    await closeFor(7);
    const response = await reopen(post({ workspaceId: "ws_own" }));
    expect([response.status, location(response), chosen(response)]).toEqual([303, "/settings", "ws_own"]);
    expect(await repository.getWorkspaceStatus("ws_own")).toBe("ACTIVE");
  });

  it("waits until its accounts are disconnected", async () => {
    const account = await repository.upsertConnection({ workspaceId: "ws_own", igUserId: "ig_own", username: "shop", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    await closeFor(7);
    const early = await reopen(post({ workspaceId: "ws_own" }));
    expect([location(early), chosen(early)]).toEqual(["/workspaces?error=disconnecting", undefined]);
    await repository.deleteConnection("ws_own", account.id);
    expect(location(await reopen(post({ workspaceId: "ws_own" })))).toBe("/settings");
  });

  it("opens nothing for anybody else, nor once its day has come", async () => {
    await closeFor(7);
    signedInAs("user-founder", "founder@example.com");
    expect(location(await reopen(post({ workspaceId: "ws_own" })))).toBe("/workspaces?error=not-reopened");
    signedInAs("user-sam", "sam@example.com", "person-suspended");
    expect(location(await reopen(post({ workspaceId: "ws_own" })))).toBe("/workspaces");
    expect(await repository.getWorkspaceStatus("ws_own")).toBe("DELETION_PENDING");

    signedInAs("user-sam", "sam@example.com", "workspace-closing");
    await repository.reopenWorkspace({ workspaceId: "ws_own", ownerUserId: "user-sam", at: new Date().toISOString() });
    await closeFor(-1);
    const late = await reopen(post({ workspaceId: "ws_own" }));
    expect([location(late), chosen(late)]).toEqual(["/workspaces?error=not-reopened", undefined]);
  });
});
