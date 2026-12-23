import type { MetaConnection, MetaMedia } from "../meta/types";
import type { AutomationRepository } from "../repository";
import { underlyingRepository } from "./delivery-timing";

/** A post's id, type, link and publishing time stay the same; its caption may change now and then. */
const REMEMBER_POST_MS = 10 * 60 * 1_000;
const MAX_REMEMBERED_POSTS = 1_000;

type RememberedPost = { readAt: number; post: Promise<MetaMedia> };

/** Kept per database, like the runner's workspace hints. */
const postsByRepository = new WeakMap<AutomationRepository, Map<string, RememberedPost>>();

/**
 * Reads a post from Meta, or hands back what an earlier comment on it read,
 * so a post that gets a hundred comments is looked up once. A failed read is
 * not remembered: the next comment asks again.
 */
export function readPost(
  repository: AutomationRepository,
  client: { getMedia(connection: MetaConnection, mediaId: string): Promise<MetaMedia> },
  connection: MetaConnection,
  mediaId: string,
): Promise<MetaMedia> {
  const base = underlyingRepository(repository);
  let posts = postsByRepository.get(base);
  if (!posts) {
    posts = new Map();
    postsByRepository.set(base, posts);
  }
  const key = `${connection.igUserId}:${mediaId}`;
  const remembered = posts.get(key);
  if (remembered && Date.now() - remembered.readAt < REMEMBER_POST_MS) return remembered.post;

  const reading: RememberedPost = { readAt: Date.now(), post: client.getMedia(connection, mediaId) };
  posts.delete(key);
  if (posts.size >= MAX_REMEMBERED_POSTS) {
    const oldest = posts.keys().next().value;
    if (oldest !== undefined) posts.delete(oldest);
  }
  posts.set(key, reading);
  const known = posts;
  reading.post.catch(() => {
    if (known.get(key) === reading) known.delete(key);
  });
  return reading.post;
}
