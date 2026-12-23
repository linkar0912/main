import { randomUUID } from "node:crypto";

import type { PrismaClient } from "@prisma/client";

import type { MetaConnection, MetaMedia, MetaMediaPage } from "@/src/lib/meta/types";
import { sealSecret } from "@/src/lib/security/secrets";
import { createTestInstagramAccount } from "./console-fixtures";

/**
 * Stands in for Instagram's list of an account's posts, newest first. In the
 * test file:
 *
 *   vi.mock("@/src/lib/meta/client", async (importActual) => ({
 *     ...(await importActual<typeof import("@/src/lib/meta/client")>()),
 *     MetaClient: (await import("@/src/test/instagram-posts")).FakeMetaClient,
 *   }));
 *
 * It goes on after a certain post, as Instagram's cursors do, and names a next
 * page even behind the last post.
 */
export const instagram = {
  posts: new Map<string, MetaMedia[]>(),
  /** Every page that was asked for. */
  asked: [] as { account: string; after?: string; limit?: number }[],
  /** Called before each page; may throw what Instagram would answer. */
  beforePage: null as null | ((page: number) => void),
  reset() {
    this.asked = [];
    this.beforePage = null;
  },
};

const ENCRYPTION_KEY = "5".repeat(64);
const MAX_PAGE = 50;

/** What the client throws. Loaded only when needed: the mock of that module waits for this one. */
async function refusal(message: string, status: number): Promise<Error> {
  const { MetaApiError } = await import("@/src/lib/meta/client");
  return new MetaApiError(message, status);
}

export class FakeMetaClient {
  async listMedia(connection: MetaConnection, after?: string, limit = 25): Promise<MetaMediaPage> {
    instagram.asked.push({ account: connection.igUserId, after, limit });
    instagram.beforePage?.(instagram.asked.length);
    if (connection.accessToken !== `token of ${connection.igUserId}`) throw await refusal("wrong token", 401);
    const posts = instagram.posts.get(connection.igUserId) ?? [];
    const start = after === undefined ? 0 : posts.findIndex(({ id }) => `after-${id}` === after) + 1;
    const data = posts.slice(start, start + Math.min(limit, MAX_PAGE));
    return { data, ...(data.length > 0 ? { after: `after-${data.at(-1)!.id}` } : {}) };
  }

  /** Who published a post: named only to the account that did. */
  async getMediaPublisher(connection: MetaConnection, mediaId: string): Promise<{ own: boolean }> {
    if (!(instagram.posts.get(connection.igUserId) ?? []).some(({ id }) => id === mediaId)) throw await refusal("not found", 400);
    return { own: true };
  }
}

/** Call before anything reads the environment. */
export function useTestTokenKey(): void {
  process.env.META_TOKEN_ENCRYPTION_KEY = ENCRYPTION_KEY;
}

/** A connected account with these posts, the first one the newest. */
export async function connectTestAccount(prisma: PrismaClient, workspaceId: string, username: string, posts: MetaMedia[] = []): Promise<string> {
  const igUserId = `ig_${randomUUID()}`;
  await createTestInstagramAccount(prisma, workspaceId, { igUserId, username, accessTokenEncrypted: sealSecret(`token of ${igUserId}`, ENCRYPTION_KEY) });
  instagram.posts.set(igUserId, posts);
  return igUserId;
}

/** A reel; `age` in days. */
export function reel(id: string, caption?: string, age = 0): MetaMedia {
  return {
    id, ...(caption === undefined ? {} : { caption }), mediaType: "VIDEO", mediaProductType: "REELS",
    permalink: `https://www.instagram.com/reel/${id}/`,
    mediaUrl: `https://cdn.example/${id}.mp4`, thumbnailUrl: `https://cdn.example/${id}.jpg`,
    timestamp: new Date(Date.UTC(2026, 11, 20) - age * 86_400_000).toISOString().replace(/\.\d+Z$/, "+0000"),
  };
}

export function photo(id: string, caption?: string, age = 0): MetaMedia {
  return { ...reel(id, caption, age), mediaType: "IMAGE", mediaProductType: "FEED", permalink: `https://www.instagram.com/p/${id}/` };
}
