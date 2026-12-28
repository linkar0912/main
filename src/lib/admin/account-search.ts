import "server-only";

import { Prisma } from "@prisma/client";
import { logger } from "@/src/lib/logger";
import type { prisma } from "@/src/lib/prisma";
import { containsPattern } from "@/src/lib/repository";
import type { AdminCursorValue } from "./cursor";

/** What the owner's list shows of an account, named as the sign-in service names it. */
export type AuthAccount = { id: string; email?: string; created_at: string; last_sign_in_at?: string | null; banned_until?: string | null };

/**
 * Accounts with `text` in their email address, newest first. The sign-in
 * service can only list everybody, but keeps its accounts in the same database,
 * so the search reads no more than it shows. Null when they cannot be read from
 * here (a local database has none): then the service has to be asked.
 */
export async function searchStoredAccounts(
  client: Pick<typeof prisma, "$queryRaw">,
  { text, limit, after }: { text: string; limit: number; after: AdminCursorValue | null },
): Promise<AuthAccount[] | null> {
  // Cut to milliseconds like the cursor, or a page would repeat somebody.
  const createdAt = Prisma.sql`date_trunc('milliseconds', "created_at")`;
  const id = Prisma.sql`"id"::text COLLATE "C"`;
  // Prisma reads a time with a zone as if the database's own zone were UTC.
  const utc = (time: Prisma.Sql) => Prisma.sql`(${time} AT TIME ZONE 'UTC')`;
  try {
    const [rows, [{ readable }]] = await Promise.all([
      client.$queryRaw<{ id: string; email: string; createdAt: Date; lastSignInAt: Date | null; bannedUntil: Date | null }[]>(Prisma.sql`
        SELECT "id"::text AS "id", "email", ${utc(createdAt)} AS "createdAt",
          ${utc(Prisma.sql`"last_sign_in_at"`)} AS "lastSignInAt", ${utc(Prisma.sql`"banned_until"`)} AS "bannedUntil"
        FROM "auth"."users"
        WHERE "deleted_at" IS NULL AND "email" ILIKE ${containsPattern(text)}
          ${after ? Prisma.sql`AND (${createdAt} < ${after.createdAt}::timestamptz OR (${createdAt} = ${after.createdAt}::timestamptz AND ${id} > ${after.id}))` : Prisma.empty}
        ORDER BY ${createdAt} DESC, ${id}
        LIMIT ${limit}
      `),
      // Row level security hides the rows without an error, and somebody is always signed up.
      client.$queryRaw<[{ readable: boolean }]>(Prisma.sql`SELECT EXISTS (SELECT 1 FROM "auth"."users") AS "readable"`),
    ]);
    if (!readable) return null;
    return rows.map((row) => ({
      id: row.id, email: row.email, created_at: row.createdAt.toISOString(), last_sign_in_at: row.lastSignInAt?.toISOString() ?? null, banned_until: row.bannedUntil?.toISOString() ?? null,
    }));
  } catch (error) {
    logger.warn("Accounts could not be searched in the database, asking the sign-in service", { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
