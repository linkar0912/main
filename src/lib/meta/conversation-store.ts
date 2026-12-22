import { Prisma, type AutomationContact, type PrismaClient } from "@prisma/client";
import { createId } from "../id";
import type { AutomationContactRecord, AutomationRepository } from "../repository";

/** What an account's conversations are made of, part of the repository. */
export type ConversationStore = Pick<AutomationRepository, "recordInboundEvent">;

/** An ISO time for a column without a time zone, whatever the session's own zone is. */
const utc = (iso: string) => Prisma.sql`(CAST(${new Date(iso).toISOString()} AS timestamptz) AT TIME ZONE 'UTC')`;
const nowUtc = Prisma.sql`(NOW() AT TIME ZONE 'UTC')`;

/** The workspace of an account, unless it is switched off or the account was disconnected. */
const workspaceOf = (instagramAccountId: string) => Prisma.sql`
  SELECT connection."workspaceId"
  FROM "InstagramConnection" connection
  JOIN "Workspace" workspace ON workspace."id" = connection."workspaceId"
  WHERE connection."igUserId" = ${instagramAccountId}
    AND connection."status" <> 'DISCONNECTED'
    AND workspace."status" = 'ACTIVE'
`;

export function createConversationStore(
  client: PrismaClient,
  mapContact: (row: AutomationContact) => AutomationContactRecord,
): ConversationStore {
  return {
    async recordInboundEvent({ instagramAccountId, contact, ...event }) {
      const recipientId = typeof event.payload.recipientId === "string" ? event.payload.recipientId : null;
      const seenAt = contact ? utc(contact.seenAt) : Prisma.empty;
      const seen = Prisma.sql`
        "lastSeenAt" = GREATEST(person."lastSeenAt", ${seenAt}),
        "createdAt" = LEAST(person."createdAt", ${seenAt}),
        "inboxStatus" = 'OPEN',
        "updatedAt" = ${nowUtc}
      `;
      // One statement, so the message and the person who wrote it are there
      // together. The triggers that keep the inbox's times run at its end and
      // see both, whichever was written first. Somebody known is updated, not
      // inserted again: an insert would look through their whole history.
      const [row] = await client.$queryRaw<Array<AutomationContact & { accountWorkspaceId: string; created: boolean | null; unsent: boolean }>>(Prisma.sql`
        WITH account AS (${workspaceOf(instagramAccountId)}),
        stored AS (
          INSERT INTO "WebhookEvent" ("id", "workspaceId", "providerEventId", "eventType", "accountId", "recipientId", "receivedAt", "payload")
          SELECT ${createId("wevent")}, account."workspaceId", ${event.providerEventId}, ${event.eventType}, ${instagramAccountId}, ${recipientId},
                 ${utc(event.receivedAt)}, CAST(${JSON.stringify(event.payload)} AS jsonb)
          FROM account
          ON CONFLICT ("workspaceId", "providerEventId") DO NOTHING
        )
        ${contact ? Prisma.sql`,
        known AS (
          UPDATE "AutomationContact" person SET ${seen}
          FROM account
          WHERE person."workspaceId" = account."workspaceId"
            AND person."instagramAccountId" = ${instagramAccountId}
            AND person."igScopedUserId" = ${contact.igScopedUserId}
          RETURNING person.*, FALSE AS "created"
        ),
        added AS (
          INSERT INTO "AutomationContact" AS person ("id", "workspaceId", "instagramAccountId", "igScopedUserId", "createdAt", "lastSeenAt", "updatedAt")
          SELECT ${createId("contact")}, account."workspaceId", ${instagramAccountId}, ${contact.igScopedUserId}, ${seenAt}, ${seenAt}, ${nowUtc}
          FROM account
          WHERE NOT EXISTS (SELECT 1 FROM known)
          ON CONFLICT ("workspaceId", "instagramAccountId", "igScopedUserId") DO UPDATE SET ${seen}
          RETURNING person.*, (xmax = 0) AS "created"
        ),
        person AS (SELECT * FROM known UNION ALL SELECT * FROM added)` : Prisma.empty}
        SELECT account."workspaceId" AS "accountWorkspaceId",
               ${contact ? Prisma.sql`person.*,` : Prisma.empty}
               EXISTS (
                 SELECT 1 FROM "WebhookEvent" earlier
                 WHERE earlier."workspaceId" = account."workspaceId"
                   AND earlier."providerEventId" = ${event.providerEventId}
                   AND earlier."payload"->>'unsent' = 'true'
               ) AS "unsent"
        FROM account ${contact ? Prisma.sql`CROSS JOIN person` : Prisma.empty}
      `);
      if (!row) return null;
      return {
        workspaceId: row.accountWorkspaceId,
        unsent: row.unsent,
        ...(contact ? { contact: { created: row.created === true, record: mapContact(row) } } : {}),
      };
    },
  };
}
