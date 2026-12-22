import type { Prisma } from "@prisma/client";
import { createId } from "../id";
import type { AutomationProvider } from "../repository";

/** An Instagram account (its igUserId) or a Facebook Page (its page id) in one workspace. */
export type MetaChannel = {
  workspaceId: string;
  provider: AutomationProvider;
  accountId: string;
  /**
   * The id Meta's callbacks may use for it instead: Instagram's app-scoped id,
   * or the Facebook user who connected the Page.
   */
  metaUserId?: string | null;
};

export function instagramChannel(row: { workspaceId: string; igUserId: string; appScopedUserId?: string | null }): MetaChannel {
  return { workspaceId: row.workspaceId, provider: "INSTAGRAM", accountId: row.igUserId, metaUserId: row.appScopedUserId };
}

export function facebookChannel(row: { workspaceId: string; pageId: string; facebookUserId?: string | null }): MetaChannel {
  return { workspaceId: row.workspaceId, provider: "FACEBOOK", accountId: row.pageId, metaUserId: row.facebookUserId };
}

function pinnedTo(channel: MetaChannel): Prisma.AutomationWhereInput {
  return {
    workspaceId: channel.workspaceId,
    provider: channel.provider,
    ...(channel.provider === "FACEBOOK"
      ? { facebookPageId: channel.accountId }
      : { instagramAccountId: channel.accountId }),
  };
}

/** Keeps which workspace an account belonged to, so a later deletion request still finds the data. */
export async function rememberChannel(
  transaction: Prisma.TransactionClient,
  channel: MetaChannel,
  at = new Date(),
): Promise<void> {
  const { workspaceId, provider, accountId, metaUserId } = channel;
  await transaction.disconnectedMetaAccount.upsert({
    where: { workspaceId_provider_accountId: { workspaceId, provider, accountId } },
    create: { id: createId("meta_account"), workspaceId, provider, accountId, metaUserId: metaUserId ?? null, disconnectedAt: at },
    update: { disconnectedAt: at, ...(metaUserId ? { metaUserId } : {}) },
  });
}

/**
 * Everything that goes with taking an Instagram account or a Facebook Page off
 * its workspace, besides the connection row itself. Call it in the transaction
 * that deletes that row, whoever asked for it: the customer, Linkar's owner,
 * or Meta.
 *
 * Automations that were on are paused as `channel_disconnected` and keep their
 * account, so that connecting the same one again brings them back
 * (src/lib/automation/channel-return.ts). What the customer had switched off,
 * and drafts, stay as they are. People who were half-way through a campaign
 * are closed, because Linkar can no longer answer them. Returns how many
 * automations it paused.
 */
export async function applyChannelDisconnect(
  transaction: Prisma.TransactionClient,
  channel: MetaChannel,
  at = new Date(),
): Promise<number> {
  await rememberChannel(transaction, channel, at);
  if (channel.provider === "INSTAGRAM") {
    await transaction.automationParticipant.updateMany({
      where: {
        workspaceId: channel.workspaceId,
        instagramAccountId: channel.accountId,
        state: { notIn: ["LINK_SENT", "EXPIRED", "FAILED"] },
      },
      data: { state: "EXPIRED", finalDeliveryError: "Instagram account disconnected" },
    });
  }
  const paused = await transaction.automation.updateMany({
    where: { ...pinnedTo(channel), status: "ACTIVE" },
    data: { status: "PAUSED", pausedAt: at, pausedReason: "channel_disconnected", version: { increment: 1 } },
  });
  return paused.count;
}
