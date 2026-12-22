import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";

type Account = { id: string; email: string; email_confirmed_at?: string };
const mocks = vi.hoisted(() => ({
  accounts: new Map<string, { id: string; email: string; email_confirmed_at?: string }>(),
  // Something that happens while Supabase is changing the address.
  meanwhile: null as null | (() => Promise<unknown>),
  updates: [] as unknown[],
}));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/src/lib/supabase/admin", () => ({
  createSupabaseAdminClient: () => ({ auth: { admin: {
    getUserById: async (id: string) => mocks.accounts.has(id)
      ? { data: { user: { ...mocks.accounts.get(id) } }, error: null }
      : { data: { user: null }, error: { status: 404 } },
    updateUserById: async (id: string, change: { email: string; email_confirm: boolean }) => {
      mocks.updates.push(change);
      const happening = mocks.meanwhile;
      mocks.meanwhile = null;
      await happening?.();
      const account = mocks.accounts.get(id)!;
      account.email = change.email;
      if (change.email_confirm) account.email_confirmed_at = new Date().toISOString();
      return { data: { user: { ...account } }, error: null };
    },
  } } }),
}));

const url = testDatabaseUrl();

describe.skipIf(!url)("a person's address and seats, on Postgres", async () => {
  if (!url) return;
  const { prisma, createPrismaRepository } = await import("@/src/lib/prisma");
  const { changeAdminUserMembership, updateAdminUser } = await import("./user-service");
  const { changeAdminWorkspaceMember } = await import("./workspace-service");
  const store = createPrismaRepository(prisma);

  let ws: string;
  let other: string;
  let person: Account;
  let run: string;
  const address = (name: string) => `${name}-${run}@example.com`;
  const account = (name: string): Account => {
    const user = { id: randomUUID(), email: address(name), email_confirmed_at: "2026-01-01T00:00:00Z" };
    mocks.accounts.set(user.id, user);
    return user;
  };
  const seats = (workspaceId: string) => prisma.workspaceMember.findMany({ where: { workspaceId, role: { not: "OWNER" } }, select: { userId: true, email: true, role: true }, orderBy: { email: "asc" } });

  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(async () => {
    mocks.accounts.clear();
    mocks.updates = [];
    mocks.meanwhile = null;
    run = randomUUID().slice(0, 8);
    [ws, other] = [`workspace_${randomUUID()}`, `workspace_${randomUUID()}`];
    await store.ensureWorkspace(ws, address("owner"), randomUUID());
    await store.ensureWorkspace(other, address("neighbour"), randomUUID());
    await store.renameWorkspace(ws, "Priya's bakery");
    person = account("old");
  });

  it("changes the address in every workspace, and keeps what they told Linkar", async () => {
    for (const workspaceId of [ws, other]) await store.addMember(workspaceId, person.email, "MEMBER", person.id);
    await store.saveMemberOnboarding(ws, person.email, { displayName: "Sam" });

    await expect(updateAdminUser(person.id, { email: ` ${address("New")} ` })).resolves.toMatchObject({ email: address("new"), confirmed: true });

    expect(mocks.accounts.get(person.id)?.email).toBe(address("new"));
    for (const workspaceId of [ws, other]) expect(await seats(workspaceId)).toEqual([{ userId: person.id, email: address("new"), role: "MEMBER" }]);
    expect(await store.getMemberOnboarding(ws, address("new"))).toMatchObject({ displayName: "Sam" });
    expect(await store.getMemberOnboarding(ws, address("old"))).toBeNull();
  });

  it.each([["kept for them by hand", undefined], ["of someone else", randomUUID()]])("changes nothing when the new address already has a seat %s, and says where", async (_case, userId) => {
    await store.addMember(ws, person.email, "MEMBER", person.id);
    await store.addMember(ws, address("new"), "MEMBER", userId);

    await expect(updateAdminUser(person.id, { email: address("new") })).rejects.toMatchObject({ status: 409, code: "email_has_seat", publicMessage: expect.stringContaining("Priya's bakery") });

    expect(mocks.updates).toEqual([]);
    expect(await seats(ws)).toHaveLength(2);
  });

  it("puts the old address back when Linkar's own half fails", async () => {
    await store.addMember(ws, person.email, "MEMBER", person.id);
    mocks.meanwhile = () => store.addMember(ws, address("new"), "MEMBER");

    await expect(updateAdminUser(person.id, { email: address("new") })).rejects.toMatchObject({ status: 409, code: "email_has_seat" });

    expect(mocks.accounts.get(person.id)?.email).toBe(address("old"));
    expect(mocks.updates).toHaveLength(2);
    expect(await seats(ws)).toContainEqual({ userId: person.id, email: address("old"), role: "MEMBER" });
  });

  it("answers for someone who is not there", async () => {
    await expect(updateAdminUser(randomUUID(), { email: address("new") })).rejects.toMatchObject({ status: 404, code: "user_not_found" });
    expect(mocks.updates).toEqual([]);
  });

  const add = {
    "from the person's page": (workspaceId: string, role: "ADMIN" | "MEMBER") => changeAdminUserMembership(person.id, { action: "ADD", workspaceId, role }),
    "from the workspace's page": (workspaceId: string, role: "ADMIN" | "MEMBER") => changeAdminWorkspaceMember(workspaceId, { action: "ADD", userId: person.id, role }),
  };
  it.each(Object.entries(add))("gives a person the seat that was kept for their address, %s", async (_case, addTo) => {
    await store.addMember(ws, person.email, "MEMBER");
    await expect(addTo(ws, "ADMIN")).resolves.toMatchObject({ role: "ADMIN" });
    expect(await seats(ws)).toEqual([{ userId: person.id, email: person.email, role: "ADMIN" }]);
    // A workspace without one gives them a new seat, and nobody gets two.
    await expect(addTo(other, "MEMBER")).resolves.toMatchObject({ role: "MEMBER" });
    await expect(addTo(other, "MEMBER")).rejects.toMatchObject({ status: 409, code: "member_exists" });
  });

  it.each(Object.entries(add))("says so when the seat with their address belongs to another account, %s", async (_case, addTo) => {
    await store.addMember(ws, person.email, "MEMBER", randomUUID());
    await expect(addTo(ws, "MEMBER")).rejects.toMatchObject({ status: 409, code: "email_has_seat", publicMessage: expect.any(String) });
    // An owner whose seat was never linked is not turned into something less.
    await prisma.workspaceMember.updateMany({ where: { workspaceId: other, role: "OWNER" }, data: { userId: null, email: person.email } });
    await expect(addTo(other, "MEMBER")).rejects.toMatchObject({ status: 409 });
    expect(await prisma.workspaceMember.findFirst({ where: { workspaceId: other, role: "OWNER" } })).toMatchObject({ email: person.email });
  });
});
