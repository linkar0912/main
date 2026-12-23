import { getValidatedSession } from "@/src/lib/auth/session";
import { getServerEnv } from "@/src/lib/env";
import { MetaApiError, MetaClient } from "@/src/lib/meta/client";
import { META_ERROR_REASONS, isMetaRateLimit } from "@/src/lib/meta/errors";
import type { MetaMedia } from "@/src/lib/meta/types";
import { getRepository } from "@/src/lib/repository-provider";
import { logger } from "@/src/lib/logger";
import { unsealSecret } from "@/src/lib/security/secrets";

export const runtime = "nodejs";

const MAX_CURSOR_LENGTH = 500;
const MAX_POSTS_PER_PAGE = 50;

export async function GET(request: Request) {
  const session = await getValidatedSession(request);
  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const env = getServerEnv();
  if (!env.metaTokenEncryptionKey) {
    return Response.json({ error: "Token encryption is not configured" }, { status: 503 });
  }

  const params = new URL(request.url).searchParams;
  const accountId = params.get("accountId");
  const after = params.get("after") ?? undefined;
  if (after !== undefined && (!after.trim() || after.length > MAX_CURSOR_LENGTH)) {
    return Response.json({ error: "Invalid cursor" }, { status: 400 });
  }
  const limit = params.get("limit");
  if (limit !== null && !(/^\d{1,2}$/.test(limit) && Number(limit) >= 1 && Number(limit) <= MAX_POSTS_PER_PAGE)) {
    return Response.json({ error: `Limit must be a whole number from 1 to ${MAX_POSTS_PER_PAGE}` }, { status: 400 });
  }

  try {
    const repository = getRepository();
    // An automation only hears about its own account's posts, so another
    // account never stands in for the one that was asked for.
    const connection = (await repository.listConnections(session.workspaceId))
      .find((item) => item.status === "CONNECTED" && (!accountId || item.igUserId === accountId));
    if (!connection) {
      return Response.json({ error: accountId ? "That Instagram account is not connected to this workspace" : "Connect Instagram first" }, { status: 409 });
    }

    const client = new MetaClient({ apiVersion: env.metaApiVersion });
    const page = await client.listMedia({
      igUserId: connection.igUserId,
      accessToken: unsealSecret(connection.accessTokenEncrypted, env.metaTokenEncryptionKey),
    }, after, ...(limit === null ? [] : [Number(limit)]));

    return Response.json({
      data: page.data.map(toPublicMedia),
      paging: { after: page.after },
    });
  } catch (error) {
    logger.warn("Could not load Instagram media", {
      workspaceId: session.workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return mapMediaError(error);
  }
}

function toPublicMedia(media: MetaMedia): MetaMedia {
  const {
    id,
    caption,
    mediaType,
    mediaProductType,
    permalink,
    mediaUrl,
    thumbnailUrl,
    timestamp,
  } = media;
  return {
    id,
    ...(caption === undefined ? {} : { caption }),
    mediaType,
    ...(mediaProductType === undefined ? {} : { mediaProductType }),
    permalink,
    ...(mediaUrl === undefined ? {} : { mediaUrl }),
    ...(thumbnailUrl === undefined ? {} : { thumbnailUrl }),
    timestamp,
  };
}

/** The reasons a customer can do something about; the rest stays in the log. */
const REASONS_TO_SHOW: readonly string[] = [META_ERROR_REASONS.tokenExpired, META_ERROR_REASONS.permissionMissing];

function mapMediaError(error: unknown): Response {
  if (error instanceof MetaApiError) {
    if (REASONS_TO_SHOW.includes(error.message)) return Response.json({ error: error.message }, { status: 502 });
    if (isMetaRateLimit(error)) {
      return Response.json({ error: "Instagram is limiting how often your posts can be loaded. Try again in a few minutes." }, { status: 429 });
    }
  }
  return Response.json({ error: "Instagram did not send your posts. Try again in a moment." }, { status: 502 });
}
