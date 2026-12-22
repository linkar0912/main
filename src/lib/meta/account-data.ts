import { Prisma, type PrismaClient } from "@prisma/client";
import type { AutomationProvider, MetaAccountMatch } from "../repository";
import { rememberChannel } from "./channel-link";

/**
 * Finding and deleting everything Linkar stores for one Instagram account or
 * Facebook Page. All of it goes by the account's own id, never through its
 * connection: that row is gone as soon as the account is disconnected, and
 * removing the app before asking for deletion is the usual order.
 *
 * Deleting runs in many short statements instead of one long transaction, so
 * that a large account cannot time out half-way. It is safe to repeat: what is
 * remembered of the account goes last, so a run that was cut off finds the
 * same workspaces again.
 */

/** Rows per statement. */
const DELETE_BATCH_SIZE = 2_000;

async function inBatches(deleteSome: () => Promise<number>): Promise<void> {
  while (await deleteSome() >= DELETE_BATCH_SIZE) {
    // A full batch means there may be more.
  }
}

/** The workspaces that hold anything of this Instagram account, connected or not. */
async function workspacesOfInstagramAccount(client: PrismaClient, igUserId: string): Promise<string[]> {
  // WebhookEvent has no index that starts with the account, so it is asked per
  // workspace; the ORDER BY follows its index and keeps the planner on it.
  const rows = await client.$queryRaw<Array<{ workspaceId: string }>>(Prisma.sql`
    SELECT DISTINCT "workspaceId" FROM (
      SELECT "workspaceId" FROM "InstagramConnection" WHERE "igUserId" = ${igUserId}
      UNION ALL SELECT "workspaceId" FROM "DisconnectedMetaAccount" WHERE "provider" = 'INSTAGRAM' AND "accountId" = ${igUserId}
      UNION ALL SELECT "workspaceId" FROM "Automation" WHERE "instagramAccountId" = ${igUserId}
      UNION ALL SELECT "workspaceId" FROM "AutomationContact" WHERE "instagramAccountId" = ${igUserId}
      UNION ALL SELECT "workspaceId" FROM "AutomationParticipant" WHERE "instagramAccountId" = ${igUserId}
      UNION ALL SELECT "workspaceId" FROM "OutboundDelivery" WHERE "instagramAccountId" = ${igUserId}
      UNION ALL SELECT "workspaceId" FROM "MessagingOptOut" WHERE "instagramAccountId" = ${igUserId}
      UNION ALL SELECT w."id" FROM "Workspace" w WHERE (
        SELECT e."id" FROM "WebhookEvent" e
        WHERE e."workspaceId" = w."id" AND e."accountId" = ${igUserId}
        ORDER BY e."workspaceId", e."accountId", e."recipientId", e."receivedAt" LIMIT 1
      ) IS NOT NULL
    ) AS found
  `);
  return rows.map((row) => row.workspaceId);
}

/**
 * The accounts or Pages behind an id from one of Meta's callbacks. Meta has two
 * ids for an Instagram account and does not say which one it sends, so both
 * count. For Facebook the id is the person who connected the Pages.
 */
export async function findMetaAccounts(
  client: PrismaClient,
  provider: AutomationProvider,
  metaId: string,
): Promise<MetaAccountMatch[]> {
  const matches = new Map<string, MetaAccountMatch>();
  if (provider === "FACEBOOK") {
    const [pages, remembered] = await Promise.all([
      client.facebookPageConnection.findMany({ where: { facebookUserId: metaId }, select: { pageId: true } }),
      client.disconnectedMetaAccount.findMany({ where: { provider, metaUserId: metaId }, select: { accountId: true } }),
    ]);
    for (const { accountId } of remembered) matches.set(accountId, { accountId, connected: false });
    for (const { pageId } of pages) matches.set(pageId, { accountId: pageId, connected: true });
    return [...matches.values()];
  }
  const [connections, remembered] = await Promise.all([
    client.instagramConnection.findMany({
      where: { OR: [{ igUserId: metaId }, { appScopedUserId: metaId }] },
      select: { igUserId: true },
    }),
    client.disconnectedMetaAccount.findMany({
      where: { provider, OR: [{ accountId: metaId }, { metaUserId: metaId }] },
      select: { accountId: true },
    }),
  ]);
  for (const { accountId } of remembered) matches.set(accountId, { accountId, connected: false });
  for (const { igUserId } of connections) matches.set(igUserId, { accountId: igUserId, connected: true });
  // Accounts disconnected before Linkar remembered them left only their data.
  if (matches.size === 0 && (await workspacesOfInstagramAccount(client, metaId)).length > 0) {
    matches.set(metaId, { accountId: metaId, connected: false });
  }
  return [...matches.values()];
}

/**
 * Deletes these sent messages. Their monthly usage still counts, so the plan's
 * numbers stay right, but no longer says which message it was for: the key
 * holds the ids of people and comments.
 */
async function deleteDeliveries(client: PrismaClient, where: Prisma.Sql): Promise<void> {
  await inBatches(async () => {
    const [row] = await client.$queryRaw<Array<{ deleted: bigint }>>(Prisma.sql`
      WITH batch AS (
        SELECT d."id", d."deliveryKey" FROM "OutboundDelivery" d WHERE ${where} LIMIT ${DELETE_BATCH_SIZE}
      ), usage AS (
        UPDATE "WorkspaceUsageReservation" r SET "deliveryKey" = 'deleted:' || gen_random_uuid()
        FROM batch WHERE r."deliveryKey" = batch."deliveryKey"
      ), deleted AS (
        DELETE FROM "OutboundDelivery" d USING batch WHERE d."id" = batch."id" RETURNING 1
      )
      SELECT COUNT(*) AS "deleted" FROM deleted
    `);
    return Number(row?.deleted ?? 0);
  });
}

/** Deletes these automations with their run history, saved versions and sent messages. */
async function deleteAutomations(client: PrismaClient, where: Prisma.AutomationWhereInput): Promise<void> {
  const automations = await client.automation.findMany({ where, select: { id: true } });
  if (automations.length === 0) return;
  const ids = automations.map((automation) => automation.id);
  await deleteDeliveries(client, Prisma.sql`d."automationId" IN (${Prisma.join(ids)})`);
  await inBatches(() => client.$executeRaw(Prisma.sql`
    DELETE FROM "AutomationExecution" WHERE "id" IN (
      SELECT "id" FROM "AutomationExecution" WHERE "automationId" IN (${Prisma.join(ids)}) LIMIT ${DELETE_BATCH_SIZE}
    )
  `));
  // Versions have no foreign key, so they go before the automations that lead to them.
  await client.automationVersion.deleteMany({ where: { automationId: { in: ids } } });
  await client.automation.deleteMany({ where: { id: { in: ids } } });
}

export async function deleteInstagramAccountData(client: PrismaClient, igUserId: string): Promise<void> {
  const workspaceIds = await workspacesOfInstagramAccount(client, igUserId);
  if (workspaceIds.length === 0) return;
  for (const workspaceId of workspaceIds) {
    await rememberChannel(client, { workspaceId, provider: "INSTAGRAM", accountId: igUserId });
  }
  // First, so that nothing new is stored while the rest is deleted.
  await client.instagramConnection.deleteMany({ where: { igUserId } });

  const workspaces = Prisma.join(workspaceIds);
  // Runs of automations that answer for every account say nothing about the
  // account, so they are found through their event, message or person.
  await client.$executeRaw(Prisma.sql`
    DELETE FROM "AutomationExecution" AS execution
    USING "WebhookEvent" AS event
    WHERE event."workspaceId" IN (${workspaces})
      AND event."accountId" = ${igUserId}
      AND execution."workspaceId" = event."workspaceId"
      AND execution."externalEventId" = event."providerEventId"
  `);
  await client.$executeRaw(Prisma.sql`
    DELETE FROM "AutomationExecution" AS execution
    USING "OutboundDelivery" AS delivery
    WHERE delivery."instagramAccountId" = ${igUserId}
      AND delivery."providerMessageId" IS NOT NULL
      AND execution."workspaceId" = delivery."workspaceId"
      AND execution."providerMessageId" = delivery."providerMessageId"
  `);
  await client.$executeRaw(Prisma.sql`
    DELETE FROM "AutomationExecution" AS execution
    USING "AutomationContact" AS contact
    WHERE contact."instagramAccountId" = ${igUserId}
      AND execution."workspaceId" = contact."workspaceId"
      AND execution."providerRecipientId" = contact."igScopedUserId"
  `);
  for (const workspaceId of workspaceIds) {
    await inBatches(() => client.$executeRaw(Prisma.sql`
      DELETE FROM "WebhookEvent" WHERE "id" IN (
        SELECT "id" FROM "WebhookEvent"
        WHERE "workspaceId" = ${workspaceId} AND "accountId" = ${igUserId}
        LIMIT ${DELETE_BATCH_SIZE}
      )
    `));
  }
  // Lead emails and lead webhooks carry no account. Their key names the
  // contact: lead:<contact id>:… or lead:<automation id>:<person>:…
  for (const isTheContact of [
    Prisma.sql`c."id" = split_part(d."deliveryKey", ':', 2)`,
    Prisma.sql`c."igScopedUserId" = split_part(d."deliveryKey", ':', 3)`,
  ]) {
    await deleteDeliveries(client, Prisma.sql`
      d."workspaceId" IN (${workspaces}) AND d."kind" IN ('LEAD_EMAIL', 'LEAD_WEBHOOK') AND EXISTS (
        SELECT 1 FROM "AutomationContact" c
        WHERE c."workspaceId" = d."workspaceId" AND c."instagramAccountId" = ${igUserId} AND ${isTheContact}
      )
    `);
  }
  await deleteDeliveries(client, Prisma.sql`d."instagramAccountId" = ${igUserId}`);
  await inBatches(() => client.$executeRaw(Prisma.sql`
    DELETE FROM "AutomationParticipant" WHERE "id" IN (
      SELECT "id" FROM "AutomationParticipant" WHERE "instagramAccountId" = ${igUserId} LIMIT ${DELETE_BATCH_SIZE}
    )
  `));
  // Contacts take their sequence enrollments with them.
  await inBatches(() => client.$executeRaw(Prisma.sql`
    DELETE FROM "AutomationContact" WHERE "id" IN (
      SELECT "id" FROM "AutomationContact" WHERE "instagramAccountId" = ${igUserId} LIMIT ${DELETE_BATCH_SIZE}
    )
  `));
  await client.messagingOptOut.deleteMany({ where: { instagramAccountId: igUserId } });
  // Automations set to this account can never run again.
  await deleteAutomations(client, { instagramAccountId: igUserId });
  await client.automationVersion.deleteMany({ where: { workspaceId: { in: workspaceIds }, instagramAccountId: igUserId } });

  for (const workspaceId of workspaceIds) await deleteSharedInstagramData(client, workspaceId, igUserId);
  await client.disconnectedMetaAccount.deleteMany({ where: { provider: "INSTAGRAM", accountId: igUserId } });
}

/**
 * Sequences, broadcasts and automations without an account of their own belong
 * to every Instagram account in the workspace. They go with the last one, and
 * stay while another account, connected or not, still has something here. The
 * workspace's Facebook Page keeps everything.
 */
async function deleteSharedInstagramData(client: PrismaClient, workspaceId: string, igUserId: string): Promise<void> {
  const others = await Promise.all([
    client.instagramConnection.count({ where: { workspaceId } }),
    client.disconnectedMetaAccount.count({ where: { workspaceId, provider: "INSTAGRAM", accountId: { not: igUserId } } }),
    client.automation.count({ where: { workspaceId, provider: "INSTAGRAM", instagramAccountId: { not: null } } }),
    client.automationContact.count({ where: { workspaceId } }),
    client.automationParticipant.count({ where: { workspaceId } }),
  ]);
  if (others.some((count) => count > 0)) return;
  await deleteAutomations(client, { workspaceId, provider: "INSTAGRAM" });
  // Automations the customer deleted earlier left their versions, which the
  // links in delivered messages need. Old versions name no channel.
  await client.$executeRaw(Prisma.sql`
    DELETE FROM "AutomationVersion" AS version
    WHERE version."workspaceId" = ${workspaceId} AND version."facebookPageId" IS NULL
      AND (version."provider" = 'INSTAGRAM' OR version."provider" IS NULL)
      AND NOT EXISTS (SELECT 1 FROM "Automation" automation WHERE automation."id" = version."automationId")
  `);
  await client.webhookEvent.deleteMany({ where: { workspaceId, NOT: { eventType: { startsWith: "facebook." } } } });
  await client.automationSequence.deleteMany({ where: { workspaceId } });
  await client.broadcast.deleteMany({ where: { workspaceId } });
}

/**
 * What came from the time this person had the Page connected; their connection
 * itself is off by now, which left its record behind. Somebody else may have
 * connected the same Page since: that connection and its workspace stay as
 * they are.
 */
export async function deleteFacebookPageData(client: PrismaClient, pageId: string, facebookUserId: string): Promise<void> {
  const theirs = { provider: "FACEBOOK", accountId: pageId, metaUserId: facebookUserId } as const;
  const [remembered, connectedNow] = await Promise.all([
    client.disconnectedMetaAccount.findMany({ where: theirs, select: { workspaceId: true } }),
    client.facebookPageConnection.findUnique({ where: { pageId }, select: { workspaceId: true } }),
  ]);
  const workspaceIds = remembered.map((row) => row.workspaceId).filter((id) => id !== connectedNow?.workspaceId);

  for (const workspaceId of workspaceIds) {
    // A comment event keeps its Page in the payload only, and a reply names
    // the comment event in its key: facebook:<automation id>:event:<event id>:reply
    const pageEvents = Prisma.sql`
      e."workspaceId" = ${workspaceId} AND e."eventType" LIKE 'facebook.%' AND e."payload"->>'pageId' = ${pageId}
    `;
    await deleteDeliveries(client, Prisma.sql`
      d."workspaceId" = ${workspaceId} AND d."deliveryKey" LIKE 'facebook:%' AND EXISTS (
        SELECT 1 FROM "WebhookEvent" e WHERE ${pageEvents} AND e."providerEventId" = split_part(d."deliveryKey", ':', 4)
      )
    `);
    await inBatches(() => client.$executeRaw(Prisma.sql`
      DELETE FROM "WebhookEvent" WHERE "id" IN (SELECT e."id" FROM "WebhookEvent" e WHERE ${pageEvents} LIMIT ${DELETE_BATCH_SIZE})
    `));
  }
  // Takes the record of who was already answered with it.
  await deleteAutomations(client, { workspaceId: { in: workspaceIds }, facebookPageId: pageId });
  await client.automationVersion.deleteMany({ where: { workspaceId: { in: workspaceIds }, facebookPageId: pageId } });
  for (const workspaceId of workspaceIds) {
    // Replies of automations that were removed long ago name no Page any more.
    // Once no other Page has anything here, they can only have been this one's.
    const others = await Promise.all([
      client.facebookPageConnection.count({ where: { workspaceId } }),
      client.disconnectedMetaAccount.count({ where: { workspaceId, provider: "FACEBOOK", accountId: { not: pageId } } }),
      client.automation.count({ where: { workspaceId, facebookPageId: { not: null } } }),
    ]);
    if (others.some((count) => count > 0)) continue;
    await deleteDeliveries(client, Prisma.sql`d."workspaceId" = ${workspaceId} AND d."deliveryKey" LIKE 'facebook:%'`);
  }
  await client.disconnectedMetaAccount.deleteMany({ where: theirs });
}
