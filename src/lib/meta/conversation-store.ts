import { Prisma, type AutomationContact, type PrismaClient } from "@prisma/client";
import { createId } from "../id";
import type { AutomationContactRecord, AutomationRepository } from "../repository";
import { allColumns } from "../sql-columns";
import { unsentPayload } from "./unsent-messages";

/** What an account's conversations are made of, part of the repository. */
export type ConversationStore = Pick<
  AutomationRepository,
  "recordInboundEvent" | "findConversationWorkspace" | "recordSentMessage" | "forgetMessage"
>;

/** An ISO time for a column without a time zone, whatever the session's own zone is. */
const utc = (iso: string) => Prisma.sql`(CAST(${new Date(iso).toISOString()} AS timestamptz) AT TIME ZONE 'UTC')`;
const nowUtc = Prisma.sql`(NOW() AT TIME ZONE 'UTC')`;

/** The workspace of an account, unless it is switched off or the account was disconnected. */
const workspaceOf = (instagramAccountId: string, evenSwitchedOff = false) => Prisma.sql`
  SELECT connection."workspaceId"
  FROM "InstagramConnection" connection
  JOIN "Workspace" workspace ON workspace."id" = connection."workspaceId"
  WHERE connection."igUserId" = ${instagramAccountId}
    AND connection."status" <> 'DISCONNECTED'
    ${evenSwitchedOff ? Prisma.empty : Prisma.sql`AND workspace."status" = 'ACTIVE'`}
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
          RETURNING ${allColumns(Prisma.AutomationContactScalarFieldEnum, "person")}, FALSE AS "created"
        ),
        added AS (
          INSERT INTO "AutomationContact" AS person ("id", "workspaceId", "instagramAccountId", "igScopedUserId", "createdAt", "lastSeenAt", "updatedAt")
          SELECT ${createId("contact")}, account."workspaceId", ${instagramAccountId}, ${contact.igScopedUserId}, ${seenAt}, ${seenAt}, ${nowUtc}
          FROM account
          WHERE NOT EXISTS (SELECT 1 FROM known)
          ON CONFLICT ("workspaceId", "instagramAccountId", "igScopedUserId") DO UPDATE SET ${seen}
          RETURNING ${allColumns(Prisma.AutomationContactScalarFieldEnum, "person")}, (xmax = 0) AS "created"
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

    async findConversationWorkspace(instagramAccountId, evenSwitchedOff) {
      const [row] = await client.$queryRaw<Array<{ workspaceId: string }>>(workspaceOf(instagramAccountId, evenSwitchedOff));
      return row?.workspaceId ?? null;
    },

    async recordSentMessage({ providerMessageId, sentAt, ...delivery }) {
      const at = new Date(sentAt);
      const [, sent] = await client.$transaction([
        client.outboundDelivery.createMany({
          data: [{ id: createId("delivery"), ...delivery, payload: delivery.payload as Prisma.InputJsonValue, createdAt: at }],
          skipDuplicates: true,
        }),
        // On its own, because the trigger that moves the conversation on waits
        // for a delivery to become SENT.
        client.outboundDelivery.updateMany({
          where: { deliveryKey: delivery.deliveryKey, state: { in: ["PENDING", "UNKNOWN"] } },
          data: { state: "SENT", resultCode: "DELIVERED", lastError: null, providerMessageId, sentAt: at, version: { increment: 1 } },
        }),
        ...(delivery.kind === "MANUAL_INBOX" ? [client.automationContact.updateMany({
          where: {
            workspaceId: delivery.workspaceId, instagramAccountId: delivery.instagramAccountId, igScopedUserId: delivery.recipientId,
            OR: [{ inboxLastReadAt: null }, { inboxLastReadAt: { lt: at } }],
          },
          data: { inboxLastReadAt: at },
        })] : []),
      ]);
      return sent.count === 1;
    },

    async forgetMessage(message) {
      const payload = unsentPayload(message);
      if (message.byAccount) {
        await client.outboundDelivery.updateMany({
          where: { providerMessageId: message.messageId, instagramAccountId: message.accountId }, data: { payload },
        });
        return;
      }
      await client.$transaction([
        client.$executeRaw(Prisma.sql`
          INSERT INTO "WebhookEvent" ("id", "workspaceId", "providerEventId", "eventType", "accountId", "recipientId", "receivedAt", "payload")
          SELECT ${createId("wevent")}, connection."workspaceId", ${message.messageId}, 'message.received', ${message.accountId}, ${message.personId},
                 -- Taking back a message Linkar does not have is not writing: it stays before their last one.
                 LEAST(${utc(new Date(message.timestamp).toISOString())}, (
                   SELECT person."lastInboundAt" - INTERVAL '1 millisecond' FROM "AutomationContact" person
                   WHERE person."workspaceId" = connection."workspaceId"
                     AND person."instagramAccountId" = ${message.accountId} AND person."igScopedUserId" = ${message.personId}
                 )), CAST(${JSON.stringify(payload)} AS jsonb)
          FROM "InstagramConnection" connection
          WHERE connection."igUserId" = ${message.accountId}
          ON CONFLICT ("workspaceId", "providerEventId") DO UPDATE SET "payload" = EXCLUDED."payload"
        `),
        // The list shows the latest message, and its trigger only looks at new
        // ones. A second statement, so it also sees a message that was being
        // stored while the first one waited for it.
        client.$executeRaw(Prisma.sql`
          UPDATE "AutomationContact" person
          SET "lastInboundPreview" = public.linkar_inbound_preview(latest."payload", latest."eventType")
          FROM (
            SELECT event."workspaceId", event."payload", event."eventType"
            FROM "InstagramConnection" connection
            JOIN "WebhookEvent" event ON event."workspaceId" = connection."workspaceId"
            WHERE connection."igUserId" = ${message.accountId}
              AND event."accountId" = ${message.accountId}
              AND event."recipientId" = ${message.personId}
              AND event."eventType" IN ('message.received', 'quick_reply.received', 'postback.received', 'story_mention.received')
            ORDER BY event."receivedAt" DESC, event."id" DESC
            LIMIT 1
          ) latest
          WHERE person."workspaceId" = latest."workspaceId"
            AND person."instagramAccountId" = ${message.accountId}
            AND person."igScopedUserId" = ${message.personId}
        `),
      ]);
    },
  };
}
