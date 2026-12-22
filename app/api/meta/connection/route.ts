import { getRepository } from "@/src/lib/repository-provider";
import { getValidatedSession } from "@/src/lib/auth/session";
import { requireManager } from "@/src/lib/auth/require-role";
import { answerAfterDisconnect } from "@/src/lib/billing/freed-accounts";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import { MetaClient } from "@/src/lib/meta/client";
import { clearProfilePictureCache, loadProfilePictureUrl } from "@/src/lib/meta/profile-picture";
import { unsealSecret } from "@/src/lib/security/secrets";
import { measureServerOperation } from "@/src/lib/server-timing";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const session = await getValidatedSession(request);
  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const env = getServerEnv();
  const connections = await measureServerOperation(
    "instagram.connections.repository",
    () => getRepository().listConnections(session.workspaceId),
  );
  // The avatar is fetched live from Meta for each connection; any failure degrades
  // to null so the UI can fall back to the Instagram glyph.
  const data = await measureServerOperation(
    "instagram.connections.avatars",
    () => Promise.all(
      connections.map(async ({ id, igUserId, username, status, connectedAt, planLimitedAt, accessTokenEncrypted }) => ({
        id,
        igUserId,
        username,
        status,
        connectedAt,
        ...(planLimitedAt ? { planLimited: true } : {}),
        profilePictureUrl: await loadProfilePictureUrl(env, igUserId, accessTokenEncrypted),
      })),
    ),
  );
  return Response.json({ data });
}


export async function DELETE(request: Request) {
  const guard = await requireManager(request);
  if (!guard.ok) return guard.error;
  const { session } = guard;
  const env = getServerEnv();
  if (!env.metaTokenEncryptionKey) return Response.json({ error: "Token encryption is not configured" }, { status: 503 });
  const body = await request.json().catch(() => ({})) as { id?: unknown };
  if (typeof body.id !== "string") return Response.json({ error: "Connection ID is required" }, { status: 400 });
  const connection = (await getRepository().listConnections(session.workspaceId)).find((item) => item.id === body.id);
  if (!connection) return Response.json({ error: "Connection not found" }, { status: 404 });

  let remoteUnsubscribed = true;
  try {
    const client = new MetaClient({ apiVersion: env.metaApiVersion });
    await client.unsubscribeFromWebhooks({
      igUserId: connection.igUserId,
      accessToken: unsealSecret(connection.accessTokenEncrypted, env.metaTokenEncryptionKey),
    });
  } catch (error) {
    remoteUnsubscribed = false;
    logger.warn("Remote webhook unsubscribe failed during disconnect", {
      connectionId: connection.id,
      igUserId: connection.igUserId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await getRepository().expireParticipantsByInstagramAccount(connection.igUserId, "Instagram account disconnected");
  try {
    await getRepository().deleteConnection(session.workspaceId, connection.id);
  } catch (error) {
    // Participants are already expired at this point (by design - see the test
    // "expires participants before deleting the connection record"), so a
    // failure here leaves the connection row showing CONNECTED with automations
    // that will never fire again. Surface that clearly instead of letting an
    // unhandled exception fall through as an opaque 500 with no diagnostic
    // trail and no signal to the caller that a retry is needed.
    logger.warn("Connection row survives as CONNECTED after its participants were already expired", {
      connectionId: connection.id,
      igUserId: connection.igUserId,
      workspaceId: session.workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return Response.json({ error: "Disconnected the account's automations, but could not remove the connection. Try disconnecting again." }, { status: 500 });
  }
  clearProfilePictureCache(connection.igUserId);
  await answerAfterDisconnect(session.workspaceId);
  return Response.json({ disconnected: true, remoteUnsubscribed });
}
