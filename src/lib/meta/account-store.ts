import { Prisma, type PrismaClient } from "@prisma/client";
import { createId } from "../id";
import type { AutomationRepository, DataDeletionRequestRecord } from "../repository";
import { deleteFacebookPageData, deleteInstagramAccountData, findMetaAccounts } from "./account-data";
import { applyChannelDisconnect, facebookChannel, instagramChannel } from "./channel-link";

/** Disconnecting and deleting Instagram accounts and Facebook Pages, part of the repository. */
export type MetaAccountStore = Pick<
  AutomationRepository,
  | "deleteConnection"
  | "deleteConnectionByInstagramAccount"
  | "deleteFacebookPage"
  | "deleteFacebookPageByPageId"
  | "deleteFacebookPagesByUserId"
  | "hasHadFacebookPage"
  | "findMetaAccounts"
  | "deleteMetaAccountData"
  | "openDataDeletion"
  | "claimDataDeletion"
  | "updateDataDeletion"
  | "completeDataDeletion"
  | "listOpenDataDeletions"
  | "findDataDeletionByRequestHash"
  | "getDataDeletionRequest"
>;

function mapDeletionRequest(record: {
  confirmationCode: string;
  signedRequestHash: string;
  status: string;
  requestedAt: Date;
  completedAt: Date | null;
  provider: "INSTAGRAM" | "FACEBOOK" | null;
  metaUserId: string | null;
  accountIds: string[];
  matchedAccounts: number | null;
  attempts: number;
  lastAttemptAt: Date | null;
  lastErrorCode: string | null;
}): DataDeletionRequestRecord {
  return {
    confirmationCode: record.confirmationCode,
    signedRequestHash: record.signedRequestHash,
    status: record.status === "COMPLETED" ? "COMPLETED" : "PENDING",
    requestedAt: record.requestedAt.toISOString(),
    completedAt: record.completedAt?.toISOString(),
    provider: record.provider ?? undefined,
    metaUserId: record.metaUserId ?? undefined,
    accountIds: record.accountIds,
    matchedAccounts: record.matchedAccounts ?? undefined,
    attempts: record.attempts,
    lastAttemptAt: record.lastAttemptAt?.toISOString(),
    lastErrorCode: record.lastErrorCode ?? undefined,
  };
}

/** A disconnect touches everyone still inside a campaign, so it gets more room than most transactions. */
const DISCONNECT_TRANSACTION = { maxWait: 10_000, timeout: 60_000 } as const;

export function createMetaAccountStore(client: PrismaClient): MetaAccountStore {
  async function disconnectInstagram(where: Prisma.InstagramConnectionWhereInput): Promise<number> {
    return client.$transaction(async (transaction) => {
      const connections = await transaction.instagramConnection.findMany({ where });
      for (const connection of connections) await applyChannelDisconnect(transaction, instagramChannel(connection));
      const removed = await transaction.instagramConnection.deleteMany({ where: { id: { in: connections.map(({ id }) => id) } } });
      return removed.count;
    }, DISCONNECT_TRANSACTION);
  }

  async function disconnectFacebook(where: Prisma.FacebookPageConnectionWhereInput): Promise<number> {
    return client.$transaction(async (transaction) => {
      const pages = await transaction.facebookPageConnection.findMany({ where });
      for (const page of pages) await applyChannelDisconnect(transaction, facebookChannel(page));
      const removed = await transaction.facebookPageConnection.deleteMany({ where: { id: { in: pages.map(({ id }) => id) } } });
      return removed.count;
    }, DISCONNECT_TRANSACTION);
  }

  return {
    async deleteConnection(workspaceId, id) {
      return (await disconnectInstagram({ workspaceId, id })) > 0;
    },

    async deleteConnectionByInstagramAccount(igUserId) {
      await disconnectInstagram({ igUserId });
    },

    async deleteFacebookPage(workspaceId, id) {
      return (await disconnectFacebook({ workspaceId, id })) > 0;
    },

    async deleteFacebookPageByPageId(pageId) {
      await disconnectFacebook({ pageId });
    },

    async deleteFacebookPagesByUserId(facebookUserId) {
      await disconnectFacebook({ facebookUserId });
    },

    async hasHadFacebookPage(workspaceId) {
      const traces = await Promise.all([
        client.facebookPageConnection.findFirst({ where: { workspaceId }, select: { id: true } }),
        client.disconnectedMetaAccount.findFirst({ where: { workspaceId, provider: "FACEBOOK" }, select: { id: true } }),
        client.automation.findFirst({ where: { workspaceId, provider: "FACEBOOK" }, select: { id: true } }),
      ]);
      return traces.some(Boolean);
    },

    async findMetaAccounts(provider, metaId) {
      return findMetaAccounts(client, provider, metaId);
    },

    async deleteMetaAccountData(provider, accountId, metaUserId) {
      if (provider === "FACEBOOK") await deleteFacebookPageData(client, accountId, metaUserId);
      else await deleteInstagramAccountData(client, accountId);
    },

    async openDataDeletion({ provider, metaUserId, confirmationCode, signedRequestHash }) {
      try {
        return mapDeletionRequest(await client.dataDeletionRequest.create({
          data: { id: createId("deletion"), confirmationCode, signedRequestHash, status: "PENDING", provider, metaUserId },
        }));
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
        // Meta sent the same signed request again: the first one stands. One
        // left open by a release that did not note who asked learns it now.
        await client.dataDeletionRequest.updateMany({
          where: { signedRequestHash, status: "PENDING", provider: null },
          data: { provider, metaUserId },
        });
        const existing = await client.dataDeletionRequest.findUnique({ where: { signedRequestHash } });
        if (!existing) throw error;
        return mapDeletionRequest(existing);
      }
    },

    async claimDataDeletion(confirmationCode, at, staleBefore) {
      const claimed = await client.dataDeletionRequest.updateMany({
        where: {
          confirmationCode,
          status: "PENDING",
          provider: { not: null },
          // Free: never tried, or its last attempt ended in an error, or
          // whoever was at it is long gone.
          OR: [
            { lastAttemptAt: null },
            { lastErrorCode: { not: null } },
            { lastAttemptAt: { lt: new Date(staleBefore) } },
          ],
        },
        data: { attempts: { increment: 1 }, lastAttemptAt: new Date(at), lastErrorCode: null },
      });
      if (claimed.count === 0) return null;
      return mapDeletionRequest(await client.dataDeletionRequest.findUniqueOrThrow({ where: { confirmationCode } }));
    },

    async updateDataDeletion(confirmationCode, { accountIds, lastErrorCode }) {
      await client.dataDeletionRequest.updateMany({
        where: { confirmationCode, status: "PENDING" },
        data: {
          ...(accountIds ? { accountIds, matchedAccounts: accountIds.length } : {}),
          ...(lastErrorCode ? { lastErrorCode } : {}),
        },
      });
    },

    async completeDataDeletion(confirmationCode) {
      return mapDeletionRequest(await client.dataDeletionRequest.update({
        where: { confirmationCode },
        data: { status: "COMPLETED", completedAt: new Date(), metaUserId: null, accountIds: [], lastErrorCode: null },
      }));
    },

    async listOpenDataDeletions(limit) {
      const records = await client.dataDeletionRequest.findMany({
        where: { status: "PENDING" },
        orderBy: [{ requestedAt: "asc" }, { id: "asc" }],
        take: limit,
      });
      return records.map(mapDeletionRequest);
    },

    async findDataDeletionByRequestHash(signedRequestHash) {
      const record = await client.dataDeletionRequest.findUnique({ where: { signedRequestHash } });
      return record ? mapDeletionRequest(record) : null;
    },

    async getDataDeletionRequest(confirmationCode) {
      const record = await client.dataDeletionRequest.findUnique({ where: { confirmationCode } });
      return record ? mapDeletionRequest(record) : null;
    },
  };
}
