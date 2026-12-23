import { Prisma } from "@prisma/client";
import type { ContactFilter } from "./contact-filter";

/** A moment for a column without a time zone, whatever the database's own zone is. */
const utc = (iso: string) => Prisma.sql`(CAST(${iso} AS timestamptz) AT TIME ZONE 'UTC')`;

/** WHERE conditions on "AutomationContact" c, none without a filter; mirrors contactMatchesFilter. */
export function contactFilterSql(filter: ContactFilter | undefined): Prisma.Sql[] {
  const { tag, optedOut, hasEmail, automationId, lastSeenFrom, lastSeenBefore, firstSeenFrom, firstSeenBefore } = filter ?? {};
  return [
    ...(tag === undefined ? [] : [Prisma.sql`${tag} = ANY(c."tags")`]),
    ...(optedOut === undefined ? [] : [optedOut ? Prisma.sql`c."suppressedAt" IS NOT NULL` : Prisma.sql`c."suppressedAt" IS NULL`]),
    ...(hasEmail === undefined ? [] : [hasEmail ? Prisma.sql`COALESCE(c."email", '') <> ''` : Prisma.sql`COALESCE(c."email", '') = ''`]),
    ...(automationId === undefined ? [] : [Prisma.sql`(c."emailCapturedBy" = ${automationId} OR c."sourceAutomationId" = ${automationId})`]),
    ...(lastSeenFrom === undefined ? [] : [Prisma.sql`c."lastSeenAt" >= ${utc(lastSeenFrom)}`]),
    ...(lastSeenBefore === undefined ? [] : [Prisma.sql`c."lastSeenAt" < ${utc(lastSeenBefore)}`]),
    ...(firstSeenFrom === undefined ? [] : [Prisma.sql`c."createdAt" >= ${utc(firstSeenFrom)}`]),
    ...(firstSeenBefore === undefined ? [] : [Prisma.sql`c."createdAt" < ${utc(firstSeenBefore)}`]),
  ];
}
