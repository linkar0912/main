import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import type { AutomationRepository } from "@/src/lib/repository";
import { testDatabaseUrl } from "@/src/test/postgres";
import { SeatLimitError } from "./membership";
import { databaseAdapter } from "@/src/lib/database-adapter";

const url = testDatabaseUrl();
const { createPrismaRepository } = await import("@/src/lib/prisma");
// Several connections, or "at the same moment" would only mean "in a row".
const prisma = url ? new PrismaClient({ adapter: databaseAdapter(`${url}&connection_limit=10`) }) : null;
afterAll(() => prisma?.$disconnect());

const stores: Array<[string, () => AutomationRepository]> = [["in memory", () => createMemoryRepository()]];
if (prisma) stores.push(["on Postgres", () => createPrismaRepository(prisma)]);

const HOUR = 3_600_000;
const inAnHour = () => new Date(Date.now() + HOUR).toISOString();
// Fresh ids each time, so the file can run again on the same database.
const seed = Date.now().toString(36);
let count = 0;
let run = "";

describe.each(stores)("workspace membership %s", (_name, createStore) => {
  let store: AutomationRepository;
  let ws: string;
  let owner: string;
  const email = (name: string) => `${name}-${run}@example.com`;
  const user = (name: string) => `${name}-${run}`;
  const invite = (name: string, overrides: Partial<Parameters<AutomationRepository["createInvitation"]>[0]> = {}, limit: number | null = null) =>
    store.createInvitation({ workspaceId: ws, email: email(name), role: "MEMBER", tokenHash: `hash-${name}-${run}-${Math.random()}`, invitedByUserId: owner, expiresAt: inAnHour(), ...overrides }, limit);

  beforeEach(async () => {
    count += 1;
    run = `${seed}_${count}`;
    store = createStore();
    ws = `ws_a_${run}`;
    owner = user("owner");
    await store.ensureWorkspace(ws, email("owner"), owner);
  });

  describe("inviting the same address again", () => {
    it("replaces a waiting, a withdrawn, an expired and a used invitation", async () => {
      const first = await invite("sam", { tokenHash: `first-${run}` });
      const second = await invite("sam", { tokenHash: `second-${run}`, role: "ADMIN" });
      // The old link stops working, and there is still one invitation.
      expect(await store.findInvitationByTokenHash(`first-${run}`)).toBeNull();
      expect(await store.acceptInvitation(first.id, new Date().toISOString(), user("sam"))).toBeNull();
      expect(await store.listInvitations(ws)).toEqual([expect.objectContaining({ id: second.id, role: "ADMIN" })]);

      await store.revokeInvitation(ws, second.id);
      expect(await store.listInvitations(ws)).toEqual([]);
      await invite("sam", { expiresAt: new Date(Date.now() - HOUR).toISOString() });
      expect(await store.listInvitations(ws)).toEqual([]);

      const used = await invite("sam");
      expect(await store.acceptInvitation(used.id, new Date().toISOString(), user("sam"))).toMatchObject({ workspaceId: ws });
      expect(await store.removeMember(ws, email("sam"))).toBe(true);
      const again = await invite("sam");
      expect([again.acceptedAt, again.revokedAt]).toEqual([undefined, undefined]);
      expect(await store.acceptInvitation(again.id, new Date().toISOString(), user("sam"))).toMatchObject({ workspaceId: ws });
    });

    it("takes no second seat for the same address, in any capitals", async () => {
      await invite("sam", {}, 2);
      await expect(invite("sam", { email: `SAM-${run}@Example.com` }, 2)).resolves.toMatchObject({ email: email("sam") });
      await expect(invite("lee", {}, 2)).rejects.toEqual(new SeatLimitError(2, 2));
    });
  });

  describe("seats", () => {
    it("never invites more people than there are seats, however many ask at once", async () => {
      const results = await Promise.allSettled(["a", "b", "c", "d", "e", "f"].map((name) => invite(name, {}, 3)));
      expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(2);
      expect(await store.listInvitations(ws)).toHaveLength(2);
    });

    it("lets one person take the last seat, however many accept at once, and keeps the others' invitations open", async () => {
      const invitations = await Promise.all(["a", "b", "c", "d", "e"].map((name) => invite(name)));
      const results = await Promise.allSettled(invitations.map((invitation, index) =>
        store.acceptInvitation(invitation.id, new Date().toISOString(), user(`joiner-${index}`), 2)));
      expect(results.filter((result) => result.status === "fulfilled" && result.value)).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected").map((result) => (result as PromiseRejectedResult).reason)).toEqual(Array(4).fill(new SeatLimitError(2, 2)));
      expect(await store.listMembers(ws)).toHaveLength(2);
      expect(await store.listInvitations(ws)).toHaveLength(4);
    });

    it("does not count a seat twice when the person already has it", async () => {
      await store.addMember(ws, email("sam"), "MEMBER");
      const invitation = await invite("sam");
      expect(await store.acceptInvitation(invitation.id, new Date().toISOString(), user("sam"), 1)).toMatchObject({ workspaceId: ws });
      expect(await store.listWorkspaceAccess(user("sam"))).toEqual([expect.objectContaining({ workspaceId: ws, role: "MEMBER" })]);
    });
  });

  it.each(["SUSPENDED", "DELETION_PENDING"] as const)("adds nobody to a %s workspace", async (status) => {
    const invitation = await invite("sam");
    await store.setWorkspaceLifecycle(ws, { status, reason: "test", actorUserId: "admin", at: new Date().toISOString() });
    expect(await store.acceptInvitation(invitation.id, new Date().toISOString(), user("sam"))).toBeNull();
    expect(await store.listMembers(ws)).toHaveLength(1);
  });

  describe("removing a person", () => {
    it("takes their seat, name and used invitation, and leaves everyone else's", async () => {
      const invitation = await invite("sam");
      await store.acceptInvitation(invitation.id, new Date().toISOString(), user("sam"));
      await store.saveMemberOnboarding(ws, email("sam"), { displayName: "Sam", step: 2 });
      await store.saveMemberOnboarding(ws, email("owner"), { displayName: "Olive" });
      await invite("lee");

      expect(await store.removeMember(ws, email("sam").toUpperCase())).toBe(true);

      expect(await store.getSessionAccessSnapshot(user("sam"))).toBeNull();
      expect(await store.findWorkspaceIdByMemberEmail(email("sam"))).toBeNull();
      expect(await store.getMemberOnboarding(ws, email("sam"))).toBeNull();
      expect(await store.findInvitationByTokenHash(invitation.tokenHash)).toBeNull();
      expect(await store.getMemberOnboarding(ws, email("owner"))).toMatchObject({ displayName: "Olive" });
      expect(await store.listInvitations(ws)).toHaveLength(1);
      expect(await store.removeMember(ws, email("sam"))).toBe(false);
    });

    it("gives the conversations they had back to the team", async () => {
      await store.addMember(ws, email("sam"), "MEMBER", user("sam"));
      const assigned = async (person: string, to: string) => {
        const { record } = await store.touchContact(ws, "ig_1", person, new Date().toISOString());
        await store.updateContactProfile(ws, record.id, { assigneeUserId: to });
      };
      await assigned("customer-1", user("sam"));
      await assigned("customer-2", owner);
      expect(await store.removeMember(ws, email("sam"))).toBe(true);
      expect((await store.getContact(ws, "ig_1", "customer-1"))?.assigneeUserId).toBeUndefined();
      expect((await store.getContact(ws, "ig_1", "customer-2"))?.assigneeUserId).toBe(owner);
    });

    it("never removes the owner", async () => {
      expect(await store.removeMember(ws, email("owner"))).toBe(false);
      expect(await store.listMembers(ws)).toHaveLength(1);
    });
  });

  describe("handing over ownership", () => {
    const roles = async () => Object.fromEntries((await store.listMembers(ws)).map((member) => [member.userId ?? "none", member.role]));
    const memberId = async (name: string) => (await store.listMembers(ws)).find((member) => member.email === email(name))!.id;

    it("swaps the owner and a member", async () => {
      await store.addMember(ws, email("sam"), "MEMBER", user("sam"));
      expect(await store.transferOwnership(ws, owner, await memberId("sam"))).toBe(true);
      expect(await roles()).toEqual({ [owner]: "ADMIN", [user("sam")]: "OWNER" });
    });

    it("changes nothing for someone who is not the owner, has not signed in or is not in the team", async () => {
      await store.addMember(ws, email("sam"), "ADMIN", user("sam"));
      await store.addMember(ws, email("lee"), "MEMBER");
      expect(await store.transferOwnership(ws, user("sam"), await memberId("lee"))).toBe(false);
      expect(await store.transferOwnership(ws, owner, await memberId("lee"))).toBe(false);
      expect(await store.transferOwnership(ws, owner, await memberId("owner"))).toBe(false);
      expect(await store.transferOwnership(ws, owner, "member_unknown")).toBe(false);
      expect(await roles()).toEqual({ [owner]: "OWNER", [user("sam")]: "ADMIN", none: "MEMBER" });
    });

    it("leaves exactly one owner when it is asked for twice at once, or while the next owner is removed", async () => {
      await store.addMember(ws, email("sam"), "MEMBER", user("sam"));
      await store.addMember(ws, email("lee"), "MEMBER", user("lee"));
      const [sam, lee] = [await memberId("sam"), await memberId("lee")];
      await Promise.all([store.transferOwnership(ws, owner, sam), store.transferOwnership(ws, owner, lee), store.removeMember(ws, email("sam"))]);
      expect((await store.listMembers(ws)).filter((member) => member.role === "OWNER")).toHaveLength(1);
    });
  });

  describe("starting a workspace", () => {
    it("makes one for a first sign-in, however many arrive at once", async () => {
      const results = await Promise.all(Array.from({ length: 8 }, (_, index) =>
        store.startWorkspace({ workspaceId: `ws_new_${index}_${run}`, email: email("new"), userId: user("new"), unless: "member" })));
      expect(new Set(results.map(({ workspaceId }) => workspaceId)).size).toBe(1);
      expect(results.filter(({ created }) => created)).toHaveLength(1);
      expect(await store.listWorkspaceAccess(user("new"))).toEqual([
        { workspaceId: results[0].workspaceId, label: email("new"), email: email("new"), role: "OWNER", status: "ACTIVE", closedAt: null, deletionScheduledAt: null },
      ]);
    });

    it("gives someone who is only a member, or whose own is being deleted, a new one, but no second one", async () => {
      await store.addMember(ws, email("sam"), "MEMBER", user("sam"));
      const start = (workspaceId: string) => store.startWorkspace({ workspaceId, email: email("sam"), userId: user("sam"), unless: "owner" });
      expect(await start(`ws_b_${run}`)).toEqual({ workspaceId: `ws_b_${run}`, created: true });
      expect(await start(`ws_c_${run}`)).toEqual({ workspaceId: `ws_b_${run}`, created: false });
      await store.setWorkspaceLifecycle(`ws_b_${run}`, { status: "SUSPENDED", reason: "test", actorUserId: "admin", at: new Date().toISOString() });
      expect(await start(`ws_c_${run}`)).toEqual({ workspaceId: `ws_b_${run}`, created: false });
      await store.setWorkspaceLifecycle(`ws_b_${run}`, { status: "DELETION_PENDING", reason: "test", actorUserId: "admin", at: new Date().toISOString() });
      expect(await start(`ws_c_${run}`)).toEqual({ workspaceId: `ws_c_${run}`, created: true });
    });
  });

  describe("closing a workspace", () => {
    const inAWeek = () => new Date(Date.now() + 7 * 24 * HOUR).toISOString();
    const close = (deleteAt = inAWeek(), ownerUserId = owner) => store.closeWorkspace({ workspaceId: ws, ownerUserId, at: new Date().toISOString(), deleteAt });
    const reopen = (ownerUserId = owner) => store.reopenWorkspace({ workspaceId: ws, ownerUserId, at: new Date().toISOString() });
    const access = async (name: string) => (await store.listWorkspaceAccess(user(name))).find(({ workspaceId }) => workspaceId === ws);

    it("closes it at once, also for an owner who is alone in it, and opens it again as it was", async () => {
      const deleteAt = inAWeek();
      expect(await close(deleteAt)).toBe(true);
      expect(await store.getWorkspaceStatus(ws)).toBe("DELETION_PENDING");
      expect(await store.getSessionAccessSnapshot(owner, ws)).toMatchObject({ workspaceStatus: "DELETION_PENDING" });
      expect(await access("owner")).toMatchObject({ status: "DELETION_PENDING", closedAt: expect.any(String), deletionScheduledAt: deleteAt });
      // Meanwhile the same person can start the next one.
      expect(await store.startWorkspace({ workspaceId: `ws_next_${run}`, email: email("owner"), userId: owner, unless: "owner" })).toMatchObject({ created: true });

      expect(await reopen()).toBe("reopened");
      expect(await access("owner")).toMatchObject({ status: "ACTIVE", role: "OWNER", closedAt: null, deletionScheduledAt: null });
      expect(await reopen()).toBe("refused");
    });

    it("listens to nobody but its owner", async () => {
      await store.addMember(ws, email("sam"), "ADMIN", user("sam"));
      await store.ensureWorkspace(`ws_b_${run}`, email("other"), user("other"));
      for (const name of ["sam", "other", "nobody"]) expect(await close(inAWeek(), user(name)), name).toBe(false);
      expect(await store.getWorkspaceStatus(ws)).toBe("ACTIVE");
      expect(await close()).toBe(true);
      for (const name of ["sam", "other", "nobody"]) expect(await reopen(user(name)), name).toBe("refused");
      expect(await store.getWorkspaceStatus(ws)).toBe("DELETION_PENDING");
    });

    it("closes only an open workspace, and does not move the day when it is asked again", async () => {
      await store.setWorkspaceLifecycle(ws, { status: "SUSPENDED", reason: "test", actorUserId: "admin", at: new Date().toISOString() });
      expect(await close()).toBe(false);
      await store.setWorkspaceLifecycle(ws, { status: "ACTIVE", reason: "test", actorUserId: "admin", at: new Date().toISOString() });
      const deleteAt = inAWeek();
      expect(await close(deleteAt)).toBe(true);
      expect(await close(new Date(Date.now() + HOUR).toISOString())).toBe(false);
      expect(await access("owner")).toMatchObject({ deletionScheduledAt: deleteAt });
    });

    it("cannot be undone once the day has come, and undoes nothing its owner did not do", async () => {
      expect(await close(new Date(Date.now() - 1_000).toISOString())).toBe(true);
      expect(await reopen()).toBe("refused");
      await store.ensureWorkspace(`ws_b_${run}`, email("other"), user("other"));
      await store.setWorkspaceLifecycle(`ws_b_${run}`, { status: "DELETION_PENDING", reason: "test", actorUserId: "admin", at: new Date().toISOString(), deletionScheduledAt: inAWeek() });
      expect(await store.reopenWorkspace({ workspaceId: `ws_b_${run}`, ownerUserId: user("other"), at: new Date().toISOString() })).toBe("refused");
    });

    it("stays closed until its accounts are off, so that none of them is connected again and then lost", async () => {
      const account = await store.upsertConnection({ workspaceId: ws, igUserId: `ig_${run}`, username: "shop", accessTokenEncrypted: "sealed", status: "CONNECTED" });
      const page = await store.upsertFacebookPage({ workspaceId: ws, pageId: `page_${run}`, pageName: "Shop", accessTokenEncrypted: "sealed", status: "CONNECTED" });
      expect(await close()).toBe(true);
      expect(await reopen(user("nobody"))).toBe("refused");
      expect(await reopen()).toBe("disconnecting");
      await store.deleteConnection(ws, account.id);
      expect(await reopen()).toBe("disconnecting");
      expect(await store.getWorkspaceStatus(ws)).toBe("DELETION_PENDING");
      await store.deleteFacebookPage(ws, page.id);
      expect(await reopen()).toBe("reopened");
    });
  });

  describe("choosing between workspaces", () => {
    it("lists them all, named so they can be told apart, and opens the chosen one", async () => {
      await store.addMember(ws, email("sam"), "MEMBER", user("sam"));
      await store.ensureWorkspace(`ws_b_${run}`, email("sam"), user("sam"));
      expect((await store.listWorkspaceAccess(user("sam"))).map(({ label, role }) => [label, role])).toEqual([[email("owner"), "MEMBER"], [email("sam"), "OWNER"]]);

      await store.upsertConnection({ workspaceId: ws, igUserId: `ig_${run}`, username: `shop_${run}`, accessTokenEncrypted: "x", status: "CONNECTED" });
      expect(await store.getWorkspaceLabel(ws)).toBe(`@shop_${run}`);
      expect(await store.renameWorkspace(ws, "Priya's bakery")).toBe(true);
      expect(await store.getWorkspaceLabel(ws)).toBe("Priya's bakery");
      expect(await store.getWorkspaceLabel("ws_unknown")).toBeNull();
      expect(await store.renameWorkspace("ws_unknown", "Nobody's")).toBe(false);

      expect(await store.getSessionAccessSnapshot(user("sam"))).toMatchObject({ workspaceId: ws });
      expect(await store.getSessionAccessSnapshot(user("sam"), `ws_b_${run}`)).toMatchObject({ workspaceId: `ws_b_${run}` });
      expect(await store.getSessionAccessSnapshot(user("sam"), "ws_unknown")).toMatchObject({ workspaceId: ws });
      await store.setWorkspaceLifecycle(ws, { status: "SUSPENDED", reason: "test", actorUserId: "admin", at: new Date().toISOString() });
      expect(await store.getSessionAccessSnapshot(user("sam"), ws)).toMatchObject({ workspaceId: `ws_b_${run}`, workspaceStatus: "ACTIVE" });
    });

    it("claims seats added for an email before the account existed, but never someone else's", async () => {
      await store.ensureWorkspace(`ws_b_${run}`, email("other"), user("other"));
      await store.addMember(ws, email("sam"), "ADMIN");
      await store.addMember(`ws_b_${run}`, email("sam"), "MEMBER", user("older-account"));
      await store.claimSeats(user("sam"), email("sam").toUpperCase());
      await store.claimSeats(user("sam"), email("sam"));
      expect((await store.listWorkspaceAccess(user("sam"))).map(({ workspaceId }) => workspaceId)).toEqual([ws]);
      expect(await store.bindMemberUserId(`ws_b_${run}`, email("sam"), user("sam"))).toBe(false);
      expect(await store.findWorkspaceIdByMemberEmail(email("sam"))).not.toBeNull();
    });
  });

  it("remembers a sign-out everywhere for both the token and the sign-in time", async () => {
    await store.revokeUserSessions(owner, "2026-12-23T10:00:00.000Z");
    const cutoff = { sessionInvalidBefore: "2026-12-23T10:00:00.000Z", signInInvalidBefore: "2026-12-23T10:00:00.000Z" };
    expect(await store.getSessionAccessSnapshot(owner)).toMatchObject(cutoff);
    expect(await store.getApplicationAccessState(owner, ws)).toMatchObject(cutoff);
    expect(await store.getPlatformUserControlState(owner)).toMatchObject(cutoff);
  });
});
