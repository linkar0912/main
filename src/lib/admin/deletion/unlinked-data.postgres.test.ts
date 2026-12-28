import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";

const mocks = vi.hoisted(() => ({ accounts: new Map<string, string>(), deleteUser: vi.fn(), platformOwners: [] as string[] }));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/queue", () => ({ enqueueAdminDeletion: vi.fn(async () => true), deleteQueuedWorkspaceEventsBatch: vi.fn(async () => undefined) }));
vi.mock("@/src/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./disconnect-providers", () => ({ disconnectProvidersAtMeta: vi.fn(async () => undefined) }));
vi.mock("@/src/lib/supabase/admin", () => ({
  createSupabaseAdminClient: () => ({ auth: { admin: {
    getUserById: async (id: string) => mocks.accounts.has(id)
      ? { data: { user: { id, email: mocks.accounts.get(id) } }, error: null }
      : { data: { user: null }, error: { status: 404 } },
    deleteUser: mocks.deleteUser,
  } } }),
}));

vi.mock("@/src/lib/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/src/lib/env")>();
  return { ...original, getServerEnv: () => ({ ...original.getServerEnv(), platformOwnerUserIds: mocks.platformOwners }) };
});

const url = testDatabaseUrl();
const HOUR = 3_600_000;

describe.skipIf(!url)("what no foreign key removes, on Postgres", async () => {
  if (!url) return;
  const { prisma, createPrismaRepository } = await import("@/src/lib/prisma");
  const { completeOAuthSignInResult } = await import("@/src/lib/auth/complete-oauth-signin");
  const { viewInvitation } = await import("@/src/lib/auth/invitation-view");
  const { hashToken } = await import("@/src/lib/auth/tokens");
  const { previewDeletion } = await import("./impact");
  const { processAdminDeletion } = await import("./processor");
  const { createDeletionJob } = await import("./repository");
  const store = createPrismaRepository(prisma);

  let ws: string;
  let other: string;
  let owner: string;
  let run: string;
  const address = (name: string) => `${name}-${run}@example.com`;
  /** An account at Supabase, by name. */
  const account = (name: string) => {
    const id = randomUUID();
    mocks.accounts.set(id, address(name));
    return id;
  };
  const invite = (workspaceId: string, email: string) => {
    const raw = randomUUID();
    return store.createInvitation({ workspaceId, email, role: "MEMBER", tokenHash: hashToken(raw), invitedByUserId: "user-owner", expiresAt: new Date(Date.now() + HOUR).toISOString() }).then(() => raw);
  };
  const automationWithCopies = async (workspaceId: string) => {
    const { id } = await prisma.automation.create({ data: { id: `automation_${randomUUID()}`, workspaceId, name: "Price list", status: "PAUSED", provider: "INSTAGRAM", definition: {} } });
    await store.snapshotAutomation(workspaceId, id, "user-owner");
    await store.snapshotAutomation(workspaceId, id, "user-owner");
    return id;
  };
  const remove = async (target: { kind: "WORKSPACE" | "USER"; id: string }, includeAuthUsers = false) => {
    const job = await createDeletionJob({ target, preview: await previewDeletion(target), includeAuthUsers, context: { owner: { userId: "admin", email: "admin@example.com" }, reason: "The customer asked", idempotencyKey: randomUUID() } });
    return processAdminDeletion(job.id);
  };
  const invited = async (workspaceId: string) => (await prisma.workspaceInvitation.findMany({ where: { workspaceId }, orderBy: { email: "asc" } })).map((row) => row.email);
  const named = async (workspaceId: string) => (await prisma.memberOnboarding.findMany({ where: { workspaceId }, orderBy: { email: "asc" } })).map((row) => row.email);

  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(async () => {
    mocks.accounts.clear();
    mocks.platformOwners = [];
    mocks.deleteUser.mockReset().mockResolvedValue({ error: null });
    run = randomUUID().slice(0, 8);
    [ws, other] = [`workspace_${randomUUID()}`, `workspace_${randomUUID()}`];
    owner = account("owner");
    await store.ensureWorkspace(ws, address("owner"), owner);
    await store.ensureWorkspace(other, address("neighbour"), account("neighbour"));
  });

  it("deletes a workspace's invitations and saved versions with it, and nobody else's", async () => {
    await invite(ws, address("friend"));
    await invite(other, address("friend"));
    await automationWithCopies(ws);
    await automationWithCopies(other);

    await expect(remove({ kind: "WORKSPACE", id: ws })).resolves.toEqual({ state: "COMPLETED" });

    expect(await invited(ws)).toEqual([]);
    expect(await prisma.automationVersion.count({ where: { workspaceId: ws } })).toBe(0);
    expect(await invited(other)).toEqual([address("friend")]);
    expect(await prisma.automationVersion.count({ where: { workspaceId: other } })).toBe(2);
  });

  it("deletes what is left of the people whose accounts go with their workspace", async () => {
    const [leaver, stayer] = [account("leaver"), account("stayer")];
    for (const [name, userId] of [["leaver", leaver], ["stayer", stayer]] as const) {
      await store.addMember(ws, address(name), "MEMBER", userId);
      await prisma.platformUserControl.create({ data: { userId, sessionInvalidBefore: new Date() } });
      await invite(other, address(name));
    }
    await store.addMember(other, address("stayer"), "ADMIN", stayer);

    await expect(remove({ kind: "WORKSPACE", id: ws }, true)).resolves.toEqual({ state: "COMPLETED" });

    expect(mocks.deleteUser.mock.calls.map(([id]) => id)).not.toContain(stayer);
    expect(mocks.deleteUser).toHaveBeenCalledWith(leaver, false);
    expect(await prisma.platformUserControl.findMany({ where: { userId: { in: [leaver, stayer] } }, select: { userId: true } })).toEqual([{ userId: stayer }]);
    expect(await invited(other)).toEqual([address("stayer")]);
  });

  it("keeps the account of someone of Linkar's own team who helped in a workspace its owner closed", async () => {
    const colleague = account("colleague");
    mocks.platformOwners = [colleague];
    await store.addMember(ws, address("colleague"), "MEMBER", colleague);
    const now = Date.now();
    await store.closeWorkspace({ workspaceId: ws, ownerUserId: owner, at: new Date(now).toISOString(), deleteAt: new Date(now + HOUR).toISOString() });
    await expect(remove({ kind: "WORKSPACE", id: ws }, true)).resolves.toEqual({ state: "COMPLETED" });
    expect(mocks.deleteUser.mock.calls).toEqual([[owner, false]]);
  });

  it("deletes a person's address everywhere, under an older one too, and leaves their colleagues alone", async () => {
    const person = account("person");
    // They joined under another address, and a second team added the present one by hand.
    await store.addMember(ws, address("person-old"), "MEMBER", person);
    await store.addMember(other, address("person"), "MEMBER");
    // Someone else has had the present address too, and a seat from that time.
    await store.addMember(ws, address("person"), "MEMBER", account("namesake"));
    await store.addMember(ws, address("colleague"), "MEMBER", account("colleague"));
    for (const [workspaceId, name] of [[ws, "person-old"], [ws, "person"], [other, "person"], [ws, "colleague"]] as const) {
      await store.saveMemberOnboarding(workspaceId, address(name), { displayName: "Sam" });
    }
    for (const name of ["person", "person-old", "friend"]) await invite(other, address(name));
    await prisma.platformUserControl.create({ data: { userId: person, sessionInvalidBefore: new Date() } });

    await expect(remove({ kind: "USER", id: person })).resolves.toEqual({ state: "COMPLETED" });

    const seats = await prisma.workspaceMember.findMany({ where: { workspaceId: { in: [ws, other] } }, select: { email: true }, orderBy: { email: "asc" } });
    expect(seats.map(({ email }) => email)).toEqual([address("colleague"), address("neighbour"), address("owner"), address("person")]);
    expect(await named(ws)).toEqual([address("colleague"), address("person")]);
    expect(await named(other)).toEqual([]);
    expect(await invited(other)).toEqual([address("friend")]);
    expect(await prisma.platformUserControl.count({ where: { userId: person } })).toBe(0);
    expect(mocks.deleteUser).toHaveBeenCalledWith(person, false);
  });

  it("does not delete the owner of a workspace whose seat was never linked to an account", async () => {
    const person = account("person");
    await prisma.workspaceMember.updateMany({ where: { workspaceId: ws, role: "OWNER" }, data: { userId: null, email: address("person") } });
    await expect(previewDeletion({ kind: "USER", id: person })).rejects.toMatchObject({ status: 409, code: "owner_transfer_required" });
  });

  it("deletes saved versions when Meta passes on a request to delete an account's data", async () => {
    const { deleteInstagramAccountData } = await import("@/src/lib/meta/account-data");
    const igUserId = `ig_${run}`;
    await store.upsertConnection({ workspaceId: ws, igUserId, username: "studio", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    // One for this account only, one for whichever account is connected, and one
    // the customer deleted, whose versions had stayed for the links it had sent.
    const [own, shared, deleted] = [await automationWithCopies(ws), await automationWithCopies(ws), await automationWithCopies(ws)];
    await prisma.automation.update({ where: { id: own }, data: { instagramAccountId: igUserId } });
    await store.deleteAutomation(ws, deleted);
    expect(await prisma.automationVersion.count({ where: { automationId: deleted } })).toBeGreaterThan(0);
    // The workspace's Page keeps its own.
    const page = await automationWithCopies(ws);
    await prisma.automation.update({ where: { id: page }, data: { provider: "FACEBOOK" } });
    await deleteInstagramAccountData(prisma, igUserId);
    expect((await prisma.automation.findMany({ where: { workspaceId: ws } })).map(({ id }) => id)).toEqual([page]);
    expect(new Set((await prisma.automationVersion.findMany({ where: { workspaceId: ws } })).map(({ automationId }) => automationId))).toEqual(new Set([page]));
  });

  it("deletes what came from a Page when the person who had connected it asks for that, and leaves the other Page's", async () => {
    const { deleteFacebookPageData } = await import("@/src/lib/meta/account-data");
    const [gone, stays, person] = [`page_a_${run}`, `page_b_${run}`, `fb_${run}`];
    await store.upsertFacebookPage({ workspaceId: ws, pageId: stays, pageName: "Studio", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    await prisma.disconnectedMetaAccount.create({ data: { id: randomUUID(), workspaceId: ws, provider: "FACEBOOK", accountId: gone, metaUserId: person } });
    for (const pageId of [gone, stays]) {
      const eventId = `comment_${pageId}`;
      await prisma.webhookEvent.create({ data: { id: randomUUID(), workspaceId: ws, providerEventId: eventId, eventType: "facebook.comment.created", payload: { pageId } } });
      await prisma.outboundDelivery.create({ data: { id: randomUUID(), workspaceId: ws, deliveryKey: `facebook:automation:event:${eventId}:reply`, kind: "CLASSIC_ACTION", payload: {}, state: "SENT" } });
    }

    await deleteFacebookPageData(prisma, gone, person);

    expect((await prisma.webhookEvent.findMany({ where: { workspaceId: ws } })).map(({ providerEventId }) => providerEventId)).toEqual([`comment_${stays}`]);
    expect((await prisma.outboundDelivery.findMany({ where: { workspaceId: ws } })).map(({ deliveryKey }) => deliveryKey)).toEqual([`facebook:automation:event:comment_${stays}:reply`]);
    expect(await prisma.disconnectedMetaAccount.count({ where: { workspaceId: ws } })).toBe(0);
  });

  it("lets someone in whose invitation outlived its workspace", async () => {
    const raw = await invite(ws, address("newcomer"));
    // The way deletions used to leave it.
    await prisma.workspace.delete({ where: { id: ws } });
    const newcomer = { email: address("newcomer"), userId: account("newcomer") };

    for (const invitation of [{ inviteRaw: raw }, { inviteRaw: "", pendingInvite: raw }]) {
      expect(await completeOAuthSignInResult({ ...newcomer, ...invitation, repository: store })).toEqual({ status: "invite-waiting", inviteRaw: raw });
    }
    expect(await viewInvitation({ inviteRaw: raw, email: newcomer.email, workspaces: [], repository: store })).toEqual({ state: "unusable" });
    expect(await store.startWorkspace({ workspaceId: `workspace_${randomUUID()}`, ...newcomer, unless: "owner" })).toMatchObject({ created: true });
  });
});
