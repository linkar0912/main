import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { databaseAdapter } from "@/src/lib/database-adapter";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/supabase/admin", () => ({ createSupabaseAdminClient: vi.fn() }));

const url = testDatabaseUrl();
const SECRET = "account-search-cursor-secret-at-least-32-chars";

describe.skipIf(!url)("searching accounts on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { createPrismaAdminAccountsRepository } = await import("./prisma-accounts-repository");
  // The sign-in service, which can only list everybody.
  const listUsers = vi.fn(async () => ({ data: { users: [{ id: randomUUID(), email: "asha@service.test", created_at: "2026-12-01T00:00:00Z" }] }, error: null }));
  // The database's own time zone must not change the times that are shown.
  const india = new PrismaClient({ adapter: databaseAdapter(`${url}&options=${encodeURIComponent("-c TimeZone=Asia/Kolkata")}`) });
  const repository = createPrismaAdminAccountsRepository(india, { auth: { admin: { listUsers } } } as never, SECRET);
  const emails = async (search: string, cursor?: string | null) => {
    const page = await repository.listAdminUsers({ search, limit: 2, cursor });
    return { ...page, emails: page.items.map((item) => item.email) };
  };

  // A test database has no sign-in service, so its table is made here.
  const [{ exists }] = await prisma.$queryRaw<[{ exists: boolean }]>`SELECT to_regnamespace('auth') IS NOT NULL AS "exists"`;
  const drop = () => exists ? undefined : prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "auth" CASCADE`);
  const signUps = async (accounts: { email: string; at?: string; deleted?: boolean; bannedUntil?: string; id?: string }[]) => {
    await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "auth"`);
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "auth"."users" ("id" uuid PRIMARY KEY, "email" varchar(255), "created_at" timestamptz, "last_sign_in_at" timestamptz, "deleted_at" timestamptz, "banned_until" timestamptz)`);
    for (const { email, at = "2026-12-01T00:00:00Z", deleted = false, bannedUntil = null, id = randomUUID() } of accounts) {
      await prisma.$executeRaw`
        INSERT INTO "auth"."users" ("id", "email", "created_at", "last_sign_in_at", "deleted_at", "banned_until")
        VALUES (${id}::uuid, ${email}, ${at}::timestamptz, '2026-12-20T10:00:00Z', ${deleted ? "2026-12-21T00:00:00Z" : null}::timestamptz, ${bannedUntil}::timestamptz)`;
    }
  };
  afterEach(async () => { await drop(); listUsers.mockClear(); });
  afterAll(async () => { await Promise.all([prisma.$disconnect(), india.$disconnect()]); });

  it.skipIf(exists)("asks the sign-in service where the database has no accounts to read", async () => {
    expect((await emails("asha")).emails).toEqual(["asha@service.test"]);
    await signUps([]);
    expect((await emails("asha")).emails).toEqual(["asha@service.test"]);
    expect(listUsers).toHaveBeenCalledTimes(2);
  });

  it("finds them by a part of the address and reads only the page shown", async () => {
    const [first, second] = [randomUUID(), randomUUID()].sort();
    const shop = `${randomUUID().slice(0, 8)}.test`;
    await signUps([
      { email: `old.asha@${shop}`, at: "2026-10-01T00:00:00Z" },
      // The same moment down to the millisecond: the id decides.
      { email: `b.asha@${shop}`, at: "2026-12-01T00:00:00.123456Z", id: second },
      { email: `a.asha@${shop}`, at: "2026-12-01T00:00:00.123987Z", id: first },
      { email: `new.asha@${shop}`, at: "2026-12-20T00:00:00Z", bannedUntil: "2126-01-01T00:00:00Z" },
      { email: `gone.asha@${shop}`, deleted: true },
      { email: `ravi_k@${shop}` },
    ]);
    await prisma.workspace.create({ data: { id: `ws_${shop}`, name: "Shop", slug: shop, members: { create: { id: `m_${shop}`, email: `a.asha@${shop}`, role: "OWNER", userId: first } } } });

    const page = await emails(`ASHA@${shop}`);
    expect(page.emails).toEqual([`new.asha@${shop}`, `a.asha@${shop}`]);
    expect(page.items[0]).toMatchObject({ authBannedUntil: "2126-01-01T00:00:00.000Z" });
    expect(page.items[1]).toEqual({
      id: first, email: `a.asha@${shop}`, status: "ACTIVE", workspaceCount: 1, authBannedUntil: null,
      createdAt: "2026-12-01T00:00:00.123Z", lastSignInAt: "2026-12-20T10:00:00.000Z",
    });
    const next = await emails(`asha@${shop}`, page.nextCursor);
    expect(next.emails).toEqual([`b.asha@${shop}`, `old.asha@${shop}`]);
    expect(next.nextCursor).toBeNull();
    expect(next.searchLimited).toBeUndefined();

    // An underscore is a letter here, not a wildcard, and nobody is a clear answer.
    expect((await emails(`ravi_k@${shop}`)).emails).toEqual([`ravi_k@${shop}`]);
    expect((await emails(`b_asha@${shop}`)).emails).toEqual([]);
    expect(listUsers).not.toHaveBeenCalled();
  });
});
