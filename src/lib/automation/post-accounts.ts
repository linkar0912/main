import { getServerEnv } from "../env";
import { MetaClient } from "../meta/client";
import type { AutomationRepository, InstagramConnectionRecord } from "../repository";
import { unsealSecret } from "../security/secrets";
import { pickedPosts, postsOnAnotherAccount } from "./picked-posts";
import type { FlowDefinition } from "./types";

/** A save or a switch-on never waits longer for Instagram than this. */
const CHECK_TIMEOUT_MS = 4_000;
const POSTS_AT_ONCE = 5;

/** Why it is refused, as the routes answer it; the builder takes `mediaIds` out of what is picked. */
export type MisplacedPosts = { error: string; code: "posts_on_another_account"; mediaIds: string[] };

/**
 * The picked posts that are on another of the workspace's accounts. Comments
 * on those never reach the automation's own account, so it would look live and
 * answer nobody. Only said on Instagram's word: a post that is gone, or a
 * question Instagram doesn't answer in time, never stops anybody. Asked when
 * an automation is saved, copied or switched on, a version that was live
 * included; without an Instagram account there is nothing to ask.
 */
export async function findMisplacedPosts(
  { workspaceId, instagramAccountId, definition }: { workspaceId: string; instagramAccountId: string | null | undefined; definition: FlowDefinition },
  repository: Pick<AutomationRepository, "listConnections">,
): Promise<MisplacedPosts | null> {
  const picked = instagramAccountId ? pickedPosts(definition) : [];
  if (picked.length === 0) return null;
  const connections = await repository.listConnections(workspaceId);
  const own = connections.find((connection) => connection.igUserId === instagramAccountId);
  const others = connections.filter((connection) => connection !== own);
  const { metaTokenEncryptionKey, metaApiVersion } = getServerEnv();
  if (!own || others.length === 0 || !metaTokenEncryptionKey) return null;

  const client = new MetaClient({ apiVersion: metaApiVersion });
  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  /** null when Instagram shows this account no such post, or doesn't answer. */
  const publisher = (asking: InstagramConnectionRecord, mediaId: string) =>
    Promise.resolve()
      .then(() => client.getMediaPublisher({ igUserId: asking.igUserId, accessToken: unsealSecret(asking.accessTokenEncrypted, metaTokenEncryptionKey) }, mediaId, signal))
      .catch(() => null);

  async function otherAccountOf(mediaId: string): Promise<InstagramConnectionRecord | undefined> {
    const shown = await publisher(own!, mediaId);
    if (shown?.own) return undefined;
    // Shown, but somebody else's: another account's here, or of whoever this one made the post with.
    if (shown) return others.find((other) => other.username === shown.username);
    for (const other of others) {
      if (other.status === "CONNECTED" && (await publisher(other, mediaId))?.own) return other;
    }
    return undefined;
  }

  const accounts = new Map<string, string>();
  const waiting = [...picked];
  await Promise.all(Array.from({ length: POSTS_AT_ONCE }, async () => {
    for (let mediaId = waiting.shift(); mediaId; mediaId = waiting.shift()) {
      const other = await otherAccountOf(mediaId);
      if (other) accounts.set(mediaId, other.username);
    }
  }));
  const mediaIds = picked.filter((id) => accounts.has(id));
  if (mediaIds.length === 0) return null;
  const theirs = [...new Set(mediaIds.map((id) => accounts.get(id)!))];
  return { error: postsOnAnotherAccount(mediaIds.length, theirs, own.username, picked.length), code: "posts_on_another_account", mediaIds };
}
