import { beforeEach, describe, expect, it } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import type { AutomationRepository } from "@/src/lib/repository";
import { personFromClaims, resolveApplicationAccess } from "./application-access";

let repository: AutomationRepository;
const AT = Date.parse("2026-12-23T10:00:00.000Z") / 1000;

function person(overrides: Partial<{ userId: string; email: string; iat: number; amr: unknown }> = {}) {
  const { userId = "user_1", email = "member@example.com", iat = AT, amr } = overrides;
  return personFromClaims({ sub: userId, email, iat, ...(amr === undefined ? {} : { amr }) });
}
const access = (who = person(), workspaceChoice: string | null = null) => resolveApplicationAccess(who, { workspaceChoice, repository });
const lifecycle = (workspaceId: string, status: "ACTIVE" | "SUSPENDED" | "DELETION_PENDING") =>
  repository.setWorkspaceLifecycle(workspaceId, { status, reason: "test", actorUserId: "admin", at: new Date(AT * 1000).toISOString() });

beforeEach(async () => {
  repository = createMemoryRepository();
  await repository.ensureWorkspace("ws_a", "a-owner@example.com", "owner_a");
  await repository.ensureWorkspace("ws_b", "b-owner@example.com", "owner_b");
});

describe("signing out everywhere", () => {
  beforeEach(() => repository.addMember("ws_a", "member@example.com", "MEMBER", "user_1"));

  it("still counts after the old session got a new token", async () => {
    const signedIn = AT - 3600;
    const amr = [{ method: "password", timestamp: signedIn }];
    expect(await access(person({ iat: signedIn, amr }))).toMatchObject({ workspaceId: "ws_a" });

    await repository.revokeUserSessions("user_1", new Date(AT * 1000).toISOString());

    expect(await access(person({ iat: signedIn, amr }))).toEqual({ denied: "session-ended" });
    expect(await access(person({ iat: AT + 1800, amr }))).toEqual({ denied: "session-ended" });
    // Confirming a second factor later does not make the session a new one.
    expect(await access(person({ iat: AT + 1800, amr: [{ method: "totp", timestamp: AT + 1800 }, ...amr] }))).toEqual({ denied: "session-ended" });
    expect(await access(person({ iat: AT, amr: [{ method: "password", timestamp: AT }] }))).toMatchObject({ workspaceId: "ws_a" });
  });

  // Rows written before this release only say "refuse older tokens".
  it("leaves people alone who were signed out before this release and have refreshed since", async () => {
    const older: AutomationRepository = {
      ...repository,
      getSessionAccessSnapshot: async (...args) => {
        const snapshot = await repository.getSessionAccessSnapshot(...args);
        return snapshot && { ...snapshot, sessionInvalidBefore: new Date(AT * 1000).toISOString(), signInInvalidBefore: null };
      },
    };
    const refreshed = person({ iat: AT + 60, amr: [{ method: "password", timestamp: AT - 3600 }] });
    expect(await resolveApplicationAccess(refreshed, { repository: older })).toMatchObject({ workspaceId: "ws_a" });
  });

  it("falls back to the token's own time when it does not say how the person signed in", async () => {
    await repository.revokeUserSessions("user_1", new Date(AT * 1000).toISOString());
    for (const amr of [undefined, [], ["pwd"], [{ method: "password" }], "password"]) {
      expect(await access(person({ iat: AT - 1, amr }))).toEqual({ denied: "session-ended" });
      expect(await access(person({ iat: AT, amr }))).toMatchObject({ workspaceId: "ws_a" });
    }
  });
});

describe("someone in two workspaces", () => {
  beforeEach(async () => {
    await repository.addMember("ws_a", "member@example.com", "MEMBER", "user_1");
    await repository.addMember("ws_b", "member@example.com", "ADMIN", "user_1");
  });

  it("opens the one they chose, and the first one before they choose", async () => {
    expect(await access(person())).toEqual({ workspaceId: "ws_a", email: "member@example.com" });
    expect(await access(person(), "ws_b")).toEqual({ workspaceId: "ws_b", email: "member@example.com" });
  });

  it("never opens a workspace they are not in, whatever the cookie says", async () => {
    await repository.ensureWorkspace("ws_c", "c-owner@example.com", "owner_c");
    expect(await access(person(), "ws_c")).toMatchObject({ workspaceId: "ws_a" });
    await repository.removeMember("ws_b", "member@example.com");
    expect(await access(person(), "ws_b")).toMatchObject({ workspaceId: "ws_a" });
  });

  it("opens the other one while the first or the chosen one is suspended", async () => {
    await lifecycle("ws_a", "SUSPENDED");
    expect(await access(person())).toMatchObject({ workspaceId: "ws_b" });
    expect(await access(person(), "ws_a")).toMatchObject({ workspaceId: "ws_b" });
    await lifecycle("ws_b", "DELETION_PENDING");
    expect(await access(person(), "ws_b")).toEqual({ denied: "workspace-suspended" });
  });
});

describe("why the app is closed to someone", () => {
  it.each([["SUSPENDED", "workspace-suspended"], ["DELETION_PENDING", "workspace-closing"]] as const)("tells a %s workspace apart", async (status, denied) => {
    await repository.addMember("ws_a", "member@example.com", "MEMBER", "user_1");
    await lifecycle("ws_a", status);
    expect(await access()).toEqual({ denied });
  });

  it("says when a person is suspended, also when they are in no workspace", async () => {
    const suspended: AutomationRepository = {
      ...repository,
      getPlatformUserControlState: async () => ({ status: "SUSPENDED", sessionInvalidBefore: null }),
    };
    expect(await resolveApplicationAccess(person(), { repository: suspended })).toEqual({ denied: "person-suspended" });
  });

  it("says when their seat belongs to an older sign-in account, and does not take it over", async () => {
    await repository.addMember("ws_a", "member@example.com", "MEMBER", "user_old");
    expect(await access()).toEqual({ denied: "other-account" });
    expect((await repository.listMembers("ws_a")).find((member) => member.email === "member@example.com")?.userId).toBe("user_old");
  });

  it("takes the seat nobody holds yet, even beside one an older account holds", async () => {
    await repository.addMember("ws_a", "member@example.com", "MEMBER", "user_old");
    await repository.addMember("ws_b", "member@example.com", "MEMBER");
    expect(await access(person({ email: "Member@Example.com" }))).toEqual({ workspaceId: "ws_b", email: "member@example.com" });
  });

  it("says when they are in no workspace at all", async () => {
    expect(await access()).toEqual({ denied: "no-workspace" });
  });
});
