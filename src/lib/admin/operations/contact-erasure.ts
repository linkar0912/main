import "server-only";

import { randomUUID } from "node:crypto";
import { Prisma, type AutomationContact } from "@prisma/client";

import { deliveryKeys } from "@/src/lib/automation/outbound-delivery";
import { prisma } from "@/src/lib/prisma";
import { AdminWorkspaceError } from "../workspace-service";
import type { AdminOperationEffect } from "./types";

/**
 * Deleting a contact removes the person, not only their row: what they wrote,
 * what was written to them, and every note of their Instagram id. Rows that
 * count in the customer's reports stay, without anything that names the
 * person. A person who said STOP stays on the shared list of people nobody
 * writes to.
 */

type Contact = Pick<AutomationContact, "id" | "workspaceId" | "instagramAccountId" | "igScopedUserId" | "suppressedAt">;

/** Campaign conversations that would still send something. */
const OPEN_CONVERSATION = ["COMMENT_MATCHED", "OPENING_SENT", "OPTED_IN", "FOLLOW_REQUIRED", "FOLLOW_VERIFIED"] as const;

/** Their campaign conversations. One whose first message never went out only knows their comment. */
async function conversationsOf(client: Prisma.TransactionClient, contact: Contact): Promise<string[]> {
  const { workspaceId, instagramAccountId, igScopedUserId } = contact;
  const rows = await client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id" FROM "AutomationParticipant"
    WHERE "workspaceId" = ${workspaceId} AND "instagramAccountId" = ${instagramAccountId} AND (
      "igScopedUserId" = ${igScopedUserId}
      OR "sourceCommentId" IN (
        SELECT "providerEventId" FROM "WebhookEvent"
        WHERE "workspaceId" = ${workspaceId} AND "accountId" = ${instagramAccountId} AND "recipientId" = ${igScopedUserId}
      )
    )
  `);
  return rows.map(({ id }) => id);
}

/** Messages to the person, and the emails and webhooks that told the customer about them. */
function sendsOf(contact: Contact, conversations: string[]): Prisma.Sql {
  const { workspaceId, instagramAccountId, igScopedUserId } = contact;
  // A campaign answers a comment before it knows the person's id.
  const firstAnswers = conversations.flatMap((id) => ["public_reply", "opening_reply"].map((action) => deliveryKeys.campaignAction(id, action)));
  // lead:<contact id>:… or lead:<automation id>:<person>:…
  return Prisma.sql`d."workspaceId" = ${workspaceId} AND (
    (d."instagramAccountId" = ${instagramAccountId} AND d."recipientId" = ${igScopedUserId})
    OR d."deliveryKey" = ANY(${firstAnswers}::text[])
    OR (d."kind" IN ('LEAD_EMAIL', 'LEAD_WEBHOOK') AND (
      split_part(d."deliveryKey", ':', 2) = ${contact.id} OR split_part(d."deliveryKey", ':', 3) = ${igScopedUserId}
    ))
  )`;
}

/** A send that would still find the person, so their row can't go yet. */
async function sendUnderWay(client: typeof prisma, contact: Contact): Promise<string | null> {
  const waiting = await client.outboundDelivery.findMany({
    where: {
      workspaceId: contact.workspaceId,
      instagramAccountId: contact.instagramAccountId,
      recipientId: contact.igScopedUserId,
      OR: [
        { state: "CLAIMED", claimExpiresAt: { gt: new Date() } },
        { broadcastId: { not: null }, OR: [{ state: { in: ["PENDING", "CLAIMED"] } }, { state: "FAILED", retryable: true }] },
      ],
    },
    select: { broadcastId: true, state: true, claimExpiresAt: true },
  });
  const ids = waiting.flatMap((send) => send.broadcastId ?? []);
  const broadcast = ids.length ? await client.broadcast.findFirst({ where: { id: { in: ids }, status: { in: ["PENDING", "RUNNING"] } }, select: { name: true } }) : null;
  if (broadcast) return `The broadcast “${broadcast.name}” is still being sent to this person. Cancel it, or delete the contact when it has finished.`;
  if (waiting.some((send) => send.state === "CLAIMED" && send.claimExpiresAt && send.claimExpiresAt > new Date())) return "A message to this person is being sent right now. Try again in a minute.";
  return null;
}

async function hasOptedOut(client: Prisma.TransactionClient, contact: Contact): Promise<boolean> {
  if (contact.suppressedAt) return true;
  const { workspaceId, instagramAccountId, igScopedUserId } = contact;
  return await client.messagingOptOut.count({ where: { workspaceId, instagramAccountId, igScopedUserId } }) > 0;
}

function many(count: number, one: string, more: string): string {
  return `${count.toLocaleString("en-IN")} ${count === 1 ? one : more}`;
}

/** What goes and what stays, for the dialog. */
export async function contactDeletionEffect(contact: Contact, client: typeof prisma = prisma): Promise<AdminOperationEffect> {
  const underWay = await sendUnderWay(client, contact);
  if (underWay) return { lines: [underWay], refused: true };
  const theirSends = sendsOf(contact, await conversationsOf(client, contact));
  const [events, [sends], sequences, optedOut] = await Promise.all([
    client.webhookEvent.count({ where: { workspaceId: contact.workspaceId, accountId: contact.instagramAccountId, recipientId: contact.igScopedUserId } }),
    client.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT COUNT(*)::int AS "count" FROM "OutboundDelivery" d WHERE ${theirSends}`),
    client.sequenceEnrollment.count({ where: { contactId: contact.id, workspaceId: contact.workspaceId } }),
    hasOptedOut(client, contact),
  ]);
  const goes = [
    "the contact with its name, email, answers, notes and tags",
    ...(events ? [many(events, "message or comment from this person", "messages and comments from this person")] : []),
    ...(sends.count ? [`the text of ${many(sends.count, "message", "messages")} to or about them`] : []),
    ...(sequences ? [`their place in ${many(sequences, "sequence", "sequences")}`] : []),
  ];
  return { lines: [
    `Goes for good: ${goes.join("; ")}.`,
    "Stays: the totals in reports, and Instagram's ids of the comments and messages so nothing is answered twice. Neither names the person.",
    optedOut
      ? "Stays: that they asked not to be messaged. Nothing is sent to them unless they ask for messages again."
      : "They have not opted out. If they comment or write again, automations answer them like a new person.",
    "Not touched: the chat in Instagram, and what the customer already received by email, webhook or export.",
  ] };
}

export async function deleteContactAndData(contact: Contact & { version: number }) {
  const underWay = await sendUnderWay(prisma, contact);
  if (underWay) throw new AdminWorkspaceError(409, "contact_being_messaged", underWay);
  const { workspaceId, instagramAccountId, igScopedUserId } = contact;
  // Reports count people, so the rows that stay share one name that leads nowhere.
  const nobody = `deleted:${randomUUID()}`;
  return prisma.$transaction(async (transaction) => {
    const optedOut = await hasOptedOut(transaction, contact);
    // Takes the person's place in sequences with it.
    const { count } = await transaction.automationContact.deleteMany({ where: { id: contact.id, version: contact.version } });
    if (count !== 1) throw new AdminWorkspaceError(409, "stale_version");
    if (optedOut) {
      await transaction.messagingOptOut.createMany({
        data: [{ id: `optout_${randomUUID()}`, workspaceId, instagramAccountId, igScopedUserId, source: "contact_deleted", optedOutAt: contact.suppressedAt ?? new Date() }],
        skipDuplicates: true,
      });
    }
    const conversations = await conversationsOf(transaction, contact);
    const events = await transaction.$queryRaw<Array<{ providerEventId: string }>>(Prisma.sql`
      DELETE FROM "WebhookEvent"
      WHERE "workspaceId" = ${workspaceId} AND "accountId" = ${instagramAccountId} AND "recipientId" = ${igScopedUserId}
      RETURNING "providerEventId"
    `);
    const theirSends = sendsOf(contact, conversations);
    // A key that holds the person's id gets a new one, and the month's usage
    // keeps pointing at it. Other keys stay: the link in a campaign message
    // that was delivered is found through its key.
    const messages = await transaction.$executeRaw(Prisma.sql`
      WITH theirs AS (
        SELECT d."id", d."deliveryKey" AS "oldKey", CASE
          WHEN strpos(d."deliveryKey", ${igScopedUserId}) > 0 OR strpos(d."deliveryKey", ${contact.id}) > 0 THEN 'deleted:' || gen_random_uuid()
          ELSE d."deliveryKey"
        END AS "newKey"
        FROM "OutboundDelivery" d WHERE ${theirSends}
      ), usage AS (
        UPDATE "WorkspaceUsageReservation" r SET "deliveryKey" = theirs."newKey"
        FROM theirs WHERE r."deliveryKey" = theirs."oldKey" AND theirs."newKey" <> theirs."oldKey"
      )
      UPDATE "OutboundDelivery" d SET
        "deliveryKey" = theirs."newKey",
        "recipientId" = ${nobody},
        "payload" = '{}'::jsonb,
        "providerMessageId" = NULL,
        "lastError" = NULL,
        "state" = CASE d."state" WHEN 'PENDING' THEN 'FAILED' WHEN 'CLAIMED' THEN 'UNKNOWN' ELSE d."state" END,
        "resultCode" = CASE d."state" WHEN 'PENDING' THEN 'SUPPRESSED' WHEN 'CLAIMED' THEN 'AMBIGUOUS' ELSE d."resultCode" END,
        "retryable" = FALSE,
        "claimOwner" = NULL,
        "claimExpiresAt" = NULL,
        "version" = d."version" + 1
      FROM theirs WHERE d."id" = theirs."id"
    `);
    // Contacts are rebuilt from these rows, so the person would come back.
    await transaction.$executeRaw(Prisma.sql`
      UPDATE "AutomationParticipant" SET
        "igScopedUserId" = NULL,
        "username" = NULL,
        "oncePerPersonKey" = NULL,
        "publicReplyProviderId" = NULL,
        "openingProviderId" = NULL,
        "finalProviderId" = NULL,
        "pausedReason" = NULL,
        "state" = CASE WHEN "state"::text IN (${Prisma.join([...OPEN_CONVERSATION])}) THEN 'EXPIRED' ELSE "state" END
      WHERE "id" = ANY(${conversations}::text[])
    `);
    // A welcome is filed under the person (replyId in automation/turn-order.ts).
    await transaction.$executeRaw(Prisma.sql`
      UPDATE "AutomationExecution" SET
        "dedupeKey" = CASE
          WHEN strpos("dedupeKey", ${igScopedUserId}) > 0 OR strpos("dedupeKey", ${contact.id}) > 0 THEN 'deleted:' || gen_random_uuid()
          ELSE "dedupeKey"
        END,
        "providerRecipientId" = CASE WHEN "providerRecipientId" IS NOT NULL THEN ${nobody} END,
        "providerMessageId" = NULL
      WHERE "workspaceId" = ${workspaceId} AND (
        "providerRecipientId" = ${igScopedUserId}
        OR "externalEventId" = ANY(${events.map((event) => event.providerEventId)}::text[])
        OR "dedupeKey" IN (
          SELECT automation."id" || ':first-contact:' || person."id"
          FROM "Automation" automation, unnest(ARRAY[${contact.id}, ${igScopedUserId}]::text[]) AS person("id")
          WHERE automation."workspaceId" = ${workspaceId}
        )
      )
    `);
    return { eventsRemoved: events.length, messagesEmptied: messages, optOutKept: optedOut };
  }, { maxWait: 5_000, timeout: 60_000 });
}
