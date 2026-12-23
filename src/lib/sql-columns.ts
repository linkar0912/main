import { Prisma } from "@prisma/client";

/**
 * Every column of a table by name, for raw SQL that returns whole rows:
 * `allColumns(Prisma.AutomationContactScalarFieldEnum)`. With `*`, the next
 * release that adds a column breaks the statements this one has prepared while
 * it is still running ("cached plan must not change result type"), until their
 * connections are replaced minutes later.
 */
export function allColumns(columns: Record<string, string>, table?: string): Prisma.Sql {
  return Prisma.raw(Object.values(columns).map((name) => `${table ? `${table}.` : ""}"${name}"`).join(", "));
}
