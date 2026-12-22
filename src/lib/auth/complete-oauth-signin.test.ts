import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import type { AutomationRepository } from "@/src/lib/repository";
import { hashToken } from "@/src/lib/auth/tokens";
import { completeOAuthSignInResult } from "./complete-oauth-signin";

const seats = vi.hoisted(() => ({ limit: null as number | null }));
vi.mock("@/src/lib/auth/seat-limit", () => ({ teamSeatLimit: async () => seats.limit }));

const HOUR = 3_600_000;
let repository: AutomationRepository;

beforeEach(async () => {
  seats.limit = null;
  repository = createMemoryRepository();
  await repository.ensureWorkspace("ws_team", "founder@example.com", "user-founder");
});

const invite = (email: string, overrides: { raw?: string; expiresInMs?: number } = {}) => repository.createInvitation({
  workspaceId: "ws_team",
  email,
  role: "MEMBER",
  tokenHash: hashToken(overrides.raw ?? "raw-token"),
  invitedByUserId: "user-founder",
  expiresAt: new Date(Date.now() + (overrides.expiresInMs ?? HOUR)).toISOString(),
});
const signIn = (overrides: Partial<Parameters<typeof completeOAuthSignInResult>[0]> = {}) =>
  completeOAuthSignInResult({ email: "person@example.com", userId: "user-1", inviteRaw: "", repository, ...overrides });
const workspacesOf = async (userId: string) => (await repository.listWorkspaceAccess(userId)).map(({ workspaceId }) => workspaceId);

describe("a first sign-in", () => {
  it("gets one workspace of its own, also when it arrives twice at once", async () => {
    const [first, second] = await Promise.all([signIn(), signIn()]);
    expect(first).toEqual(second);
    expect(await repository.listWorkspaceAccess("user-1")).toEqual([expect.objectContaining({ role: "OWNER", email: "person@example.com" })]);
  });

  it("joins the team whose invitation the person opened instead", async () => {
    await invite("person@example.com");
    expect(await signIn({ email: "Person@Example.com", inviteRaw: "raw-token" })).toEqual({ status: "signed-in", workspaceId: "ws_team" });
    expect(await repository.listMembers("ws_team")).toHaveLength(2);
  });

  it.each([
    ["was kept in the account since its sign-up", { pendingInvite: "raw-token" }],
    ["came with a link they may not have asked for", { inviteRaw: "raw-token", askBeforeJoining: true }],
  ])("asks before joining when the invitation %s", async (_why, overrides) => {
    await invite("person@example.com");
    expect(await signIn(overrides)).toEqual({ status: "invite-waiting", inviteRaw: "raw-token" });
    expect(await workspacesOf("user-1")).toEqual([]);
    expect(await repository.listInvitations("ws_team")).toHaveLength(1);
  });

  it.each([
    ["has expired", { expiresInMs: -HOUR }, "person@example.com"],
    ["was sent to another address", {}, "work@example.com"],
  ])("creates nothing when the invitation %s, so the person can be told", async (_why, overrides, invited) => {
    await invite(invited, overrides);
    expect(await signIn({ inviteRaw: "raw-token" })).toEqual({ status: "invite-waiting", inviteRaw: "raw-token" });
    expect(await signIn({ pendingInvite: "raw-token" })).toEqual({ status: "invite-waiting", inviteRaw: "raw-token" });
    expect(await workspacesOf("user-1")).toEqual([]);
  });

  it("creates nothing when the team is full, and leaves the invitation open", async () => {
    seats.limit = 1;
    await invite("person@example.com");
    expect(await signIn({ inviteRaw: "raw-token" })).toEqual({ status: "invite-waiting", inviteRaw: "raw-token" });
    expect(await workspacesOf("user-1")).toEqual([]);
    expect(await repository.listInvitations("ws_team")).toHaveLength(1);
  });

  it("is refused by the Google and Facebook callbacks when the invitation is not for that account", async () => {
    await invite("work@example.com");
    expect(await signIn({ inviteRaw: "raw-token", refuseInvalidInvite: true })).toEqual({ status: "invite-invalid" });
    expect(await workspacesOf("user-1")).toEqual([]);
    expect((await repository.findInvitationByTokenHash(hashToken("raw-token")))?.acceptedAt).toBeUndefined();
  });
});

describe("someone who already has a workspace", () => {
  beforeEach(() => repository.ensureWorkspace("ws_own", "person@example.com"));

  it("just signs in, and holds their seat from then on", async () => {
    expect(await signIn()).toEqual({ status: "signed-in", workspaceId: "ws_own" });
    expect(await workspacesOf("user-1")).toEqual(["ws_own"]);
  });

  it("is shown the invitation they opened instead of it being ignored, and joins nothing yet", async () => {
    await invite("person@example.com");
    for (const refuseInvalidInvite of [false, true]) {
      expect(await signIn({ inviteRaw: "raw-token", refuseInvalidInvite })).toEqual({ status: "invite-waiting", inviteRaw: "raw-token" });
      expect(await signIn({ inviteRaw: "unknown", refuseInvalidInvite })).toEqual({ status: "invite-waiting", inviteRaw: "unknown" });
    }
    expect(await workspacesOf("user-1")).toEqual(["ws_own"]);
  });

  it("is not asked about an old invitation still kept in their account", async () => {
    await invite("person@example.com", { expiresInMs: -HOUR });
    expect(await signIn({ pendingInvite: "raw-token" })).toEqual({ status: "signed-in", workspaceId: "ws_own" });
  });

  it("just signs in when they open the link of an invitation they have used", async () => {
    await signIn();
    const { id } = await invite("person@example.com");
    await repository.acceptInvitation(id, new Date().toISOString(), "user-1");
    expect(await signIn({ inviteRaw: "raw-token" })).toMatchObject({ status: "signed-in" });
  });
});
