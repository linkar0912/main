import "server-only";

import { getServerEnv } from "@/src/lib/env";
import { unsubscribeFacebookPageFromWebhooks } from "@/src/lib/facebook/oauth";
import { logger } from "@/src/lib/logger";
import { MetaClient } from "@/src/lib/meta/client";
import { deleteQueuedWorkspaceEventsBatch } from "@/src/lib/queue";
import { getRepository } from "@/src/lib/repository-provider";
import { unsealSecret } from "@/src/lib/security/secrets";

const TRIES = 3;

/** True when Meta gave no clear answer, so asking again can help. A refusal is final. */
function noClearAnswer(error: unknown): boolean {
  return typeof error === "object" && error !== null && "retryable" in error && error.retryable === true;
}

type Account = { provider: "instagram" | "facebook"; accountId: string; accessTokenEncrypted: string };

async function unsubscribe({ provider, accountId, accessTokenEncrypted }: Account): Promise<void> {
  const env = getServerEnv();
  const key = provider === "instagram" ? env.metaTokenEncryptionKey : env.facebookTokenEncryptionKey;
  if (!key) throw new Error("token_encryption_not_configured");
  const accessToken = unsealSecret(accessTokenEncrypted, key);
  if (provider === "instagram") {
    await new MetaClient({ apiVersion: env.metaApiVersion }).unsubscribeFromWebhooks({ igUserId: accountId, accessToken });
  } else if (!await unsubscribeFacebookPageFromWebhooks(accountId, accessToken, env.facebookApiVersion, undefined, env.facebookAppSecret)) {
    throw new Error("unsubscribe_not_confirmed");
  }
}

/**
 * Asks Meta to stop sending the events of every Instagram account and Facebook
 * Page these workspaces still have. Call it right before their rows go: the
 * access that is needed to ask goes with them.
 *
 * It never stops the deletion. A customer's access may have ended long ago, and
 * Linkar throws away events for an account that no workspace has.
 */
export async function disconnectProvidersAtMeta(workspaceIds: readonly string[], { waitMs = 2_000 } = {}): Promise<void> {
  const repository = getRepository();
  const accounts = (await Promise.all(workspaceIds.map(async (workspaceId): Promise<Account[]> => {
    const [connections, pages] = await Promise.all([repository.listConnections(workspaceId), repository.listFacebookPages(workspaceId)]);
    return [
      ...connections.map(({ igUserId, accessTokenEncrypted }) => ({ provider: "instagram" as const, accountId: igUserId, accessTokenEncrypted })),
      ...pages.map(({ pageId, accessTokenEncrypted }) => ({ provider: "facebook" as const, accountId: pageId, accessTokenEncrypted })),
    ];
  }))).flat();
  if (accounts.length === 0) return;

  for (const account of accounts) {
    for (let tried = 1; ; tried += 1) {
      try {
        await unsubscribe(account);
        break;
      } catch (error) {
        if (noClearAnswer(error) && tried < TRIES) {
          await new Promise((resolve) => setTimeout(resolve, waitMs * tried));
          continue;
        }
        logger.warn("Meta did not confirm that it stops sending an account's events; the workspace is deleted all the same", {
          provider: account.provider,
          accountId: account.accountId,
          error: error instanceof Error ? error.name : "unknown_error",
        });
        break;
      }
    }
  }
  // Events that came in after the job first emptied the queue.
  await deleteQueuedWorkspaceEventsBatch([...workspaceIds, ...accounts.map(({ accountId }) => accountId)]).catch((error: unknown) => {
    logger.warn("Could not empty the queue of a deleted workspace's events", { error: error instanceof Error ? error.message : "unknown_error" });
  });
}
