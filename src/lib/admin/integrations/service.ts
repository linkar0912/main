import "server-only";

import { z } from "zod";
import { MetaClient } from "@/src/lib/meta/client";
import { refreshInstagramToken } from "@/src/lib/meta/oauth";
import { readFacebookPageWebhookSubscription, subscribeFacebookPageToWebhooks, unsubscribeFacebookPageFromWebhooks } from "@/src/lib/facebook/oauth";
import { getServerEnv } from "@/src/lib/env";
import { pauseColumnsFor } from "@/src/lib/automation/pause-reason";
import { prisma } from "@/src/lib/prisma";
import { sealSecret, unsealSecret } from "@/src/lib/security/secrets";
import { AdminWorkspaceError } from "../workspace-service";
import { expiryBucket } from "./repository";
import type { AdminIntegrationDetail, AdminIntegrationProvider } from "./types";
import type { ParticipantState } from "@/src/lib/repository";

const EXPECTED = { instagram: ["comments", "messages"], facebook: ["feed"] } as const;
/**
 * Campaign participants still mid-flow, the same list expireStaleParticipants
 * sweeps. A disconnect expires only these; finished LINK_SENT and FAILED
 * history keeps its state, so the campaign's funnel counts stay right.
 */
const OPEN_PARTICIPANT_STATES: ParticipantState[] = ["COMMENT_MATCHED", "OPENING_SENT", "OPTED_IN", "FOLLOW_REQUIRED", "FOLLOW_VERIFIED"];
/** A large account can have many participant rows; give the disconnect room, but never wait long for a connection. */
const DISCONNECT_TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 60_000 } as const;
export const IntegrationActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["refresh_token", "mark_expired", "repair_subscription", "prepare_disconnect"]), version: z.number().int().positive() }).strict(),
  z.object({ action: z.literal("disconnect"), version: z.number().int().positive(), challengeToken: z.string().min(16), confirmation: z.string().min(1).max(300) }).strict(),
]);

async function rawConnection(provider: AdminIntegrationProvider, id: string) {
  if (provider === "instagram") { const r = await prisma.instagramConnection.findUnique({ where: { id }, include: { workspace: { select: { id: true, name: true, members: { select: { userId: true } } } } } }); return r ? { provider, id: r.id, workspace: r.workspace, accountId: r.igUserId, accountName: `@${r.username}`, status: r.status, version: r.version, tokenExpiresAt: r.tokenExpiresAt, connectedAt: r.connectedAt, accessTokenEncrypted: r.accessTokenEncrypted } as const : null; }
  const r = await prisma.facebookPageConnection.findUnique({ where: { id }, include: { workspace: { select: { id: true, name: true, members: { select: { userId: true } } } } } }); return r ? { provider, id: r.id, workspace: r.workspace, accountId: r.pageId, accountName: r.pageName, status: r.status, version: r.version, tokenExpiresAt: r.tokenExpiresAt, connectedAt: r.connectedAt, accessTokenEncrypted: r.accessTokenEncrypted } as const : null;
}
function protect(record: NonNullable<Awaited<ReturnType<typeof rawConnection>>>) { const owners = new Set(getServerEnv().platformOwnerUserIds); if (record.workspace.members.some((member) => member.userId && owners.has(member.userId.toLowerCase()))) throw new AdminWorkspaceError(403, "owner_workspace_protected"); }
function encryptionKey(provider: AdminIntegrationProvider): string { const env = getServerEnv(); const key = provider === "instagram" ? env.metaTokenEncryptionKey : env.facebookTokenEncryptionKey ?? env.metaTokenEncryptionKey; if (!key) throw new AdminWorkspaceError(503, "integration_key_unavailable"); return key; }
/** Meta answered, and will give the same answer next time: the account's access has ended or was taken away. */
function refusedByMeta(error: unknown): boolean { return typeof error === "object" && error !== null && "retryable" in error && error.retryable === false; }
function providerError(error?: unknown): AdminWorkspaceError {
  if (error instanceof AdminWorkspaceError) return error;
  return new AdminWorkspaceError(503, "provider_unavailable", refusedByMeta(error)
    ? "Meta no longer accepts this account's access. Nothing was changed. The customer has to connect the account again."
    : "Meta did not answer, so nothing was changed. Try again in a few minutes.");
}
function subscriptionRefused(): AdminWorkspaceError { return new AdminWorkspaceError(503, "provider_unavailable", "Meta did not turn the events on again. Nothing was changed. Try again, or ask the customer to connect the account again."); }
function accessToken(record: NonNullable<Awaited<ReturnType<typeof rawConnection>>>): string {
  const key = encryptionKey(record.provider);
  try { return unsealSecret(record.accessTokenEncrypted, key); } catch { throw new AdminWorkspaceError(409, "account_access_unreadable", "The access saved for this account can't be read any more. Nothing was changed. The customer has to connect the account again."); }
}

async function subscriptionFields(record: NonNullable<Awaited<ReturnType<typeof rawConnection>>>): Promise<string[]> { const token = accessToken(record); const env = getServerEnv(); try { if (record.provider === "instagram") return await new MetaClient({ apiVersion: env.metaApiVersion }).getSubscribedFields({ igUserId: record.accountId, accessToken: token }); if (!env.facebookAppId) throw new AdminWorkspaceError(503, "provider_unavailable", "The Facebook app is not set up on this server."); return await readFacebookPageWebhookSubscription(record.accountId, token, env.facebookApiVersion, env.facebookAppId, undefined, env.facebookAppSecret); } catch (error) { throw providerError(error); } }

/**
 * Asks Meta to stop sending this account's events. False when Meta will never
 * confirm it, because the access has ended or can't be read: that must not keep
 * the account connected here. An outage is different: it throws, so the owner
 * can try again while Linkar still holds the access it needs to ask.
 */
async function unsubscribeAtMeta(record: NonNullable<Awaited<ReturnType<typeof rawConnection>>>): Promise<boolean> {
  const env = getServerEnv();
  let token: string;
  try { token = accessToken(record); } catch (error) {
    if ((error as AdminWorkspaceError).code === "account_access_unreadable") return false;
    throw error;
  }
  try {
    if (record.provider === "facebook") return await unsubscribeFacebookPageFromWebhooks(record.accountId, token, env.facebookApiVersion, undefined, env.facebookAppSecret);
    await new MetaClient({ apiVersion: env.metaApiVersion }).unsubscribeFromWebhooks({ igUserId: record.accountId, accessToken: token });
    return true;
  } catch (error) {
    if (refusedByMeta(error)) return false;
    throw providerError(error);
  }
}

/**
 * Removes the account and switches off what was live on it. Automations keep
 * their account, and the reason brings exactly these back when it returns
 * (src/lib/automation/channel-return.ts).
 */
async function disconnect(record: NonNullable<Awaited<ReturnType<typeof rawConnection>>>, version: number): Promise<number> {
  const workspaceId = record.workspace.id;
  return prisma.$transaction(async (tx) => {
    const where = { id: record.id, version };
    const removed = record.provider === "instagram"
      ? await tx.instagramConnection.deleteMany({ where })
      : await tx.facebookPageConnection.deleteMany({ where });
    if (removed.count !== 1) throw new AdminWorkspaceError(409, "stale_version");
    const paused = await tx.automation.updateMany({
      where: { workspaceId, status: "ACTIVE", ...(record.provider === "instagram" ? { instagramAccountId: record.accountId } : { facebookPageId: record.accountId }) },
      data: { status: "PAUSED", ...pauseColumnsFor("PAUSED", "channel_disconnected", new Date()), version: { increment: 1 } },
    });
    if (record.provider === "instagram") {
      await tx.automationParticipant.updateMany({ where: { workspaceId, instagramAccountId: record.accountId, state: { in: OPEN_PARTICIPANT_STATES } }, data: { state: "EXPIRED" } });
    }
    return paused.count;
  }, DISCONNECT_TRANSACTION_OPTIONS);
}

export async function loadAdminIntegration(provider: AdminIntegrationProvider, id: string): Promise<AdminIntegrationDetail> { const record = await rawConnection(provider, id); if (!record) throw new AdminWorkspaceError(404, "integration_not_found"); let fields: string[] = []; let unavailable = false; try { fields = await subscriptionFields(record); } catch { unavailable = true; } const missing = EXPECTED[provider].filter((field) => !fields.includes(field)); return { id, provider, workspace: { id: record.workspace.id, name: record.workspace.name }, accountId: record.accountId, accountName: record.accountName, status: record.status, version: record.version, tokenExpiry: expiryBucket(record.tokenExpiresAt), tokenExpiresAt: record.tokenExpiresAt?.toISOString() ?? null, connectedAt: record.connectedAt.toISOString(), subscriptionHealth: unavailable ? "unavailable" : missing.length ? "drifted" : "healthy", subscribedFields: fields, missingFields: [...missing], checkedAt: new Date().toISOString(), allowedActions: provider === "instagram" ? ["refresh_token", "mark_expired", "repair_subscription", "disconnect"] : ["mark_expired", "repair_subscription", "disconnect"], ...(unavailable ? { safeErrorCode: "PROVIDER_UNAVAILABLE" } : {}) };
}

export async function executeAdminIntegration(provider: AdminIntegrationProvider, id: string, action: "refresh_token" | "mark_expired" | "repair_subscription" | "disconnect", version: number) { const record = await rawConnection(provider, id); if (!record) throw new AdminWorkspaceError(404, "integration_not_found"); protect(record); const env = getServerEnv();
  if (record.version !== version) throw new AdminWorkspaceError(409, "stale_version");
  if (action === "mark_expired") {
    const result = provider === "instagram"
      ? await prisma.instagramConnection.updateMany({
        where: { id, version },
        data: { status: "EXPIRED", version: { increment: 1 } },
      })
      : await prisma.facebookPageConnection.updateMany({
        where: { id, version },
        data: { status: "EXPIRED", version: { increment: 1 } },
      });
    if (result.count !== 1) throw new AdminWorkspaceError(409, "stale_version");
    return { id, provider, action, version: version + 1 };
  }
  if (action === "refresh_token" && provider !== "instagram") throw new AdminWorkspaceError(400, "action_not_allowed");
  // Provider calls run first and the row changes only after Meta confirms, in
  // one compare-and-set on the version read above. A failed or timed-out call
  // leaves status and version exactly as they were.
  if (action === "refresh_token") {
    let refreshed: Awaited<ReturnType<typeof refreshInstagramToken>>;
    try { refreshed = await refreshInstagramToken(accessToken(record)); } catch (error) { throw providerError(error); }
    const expiresAt = refreshed.expiresIn ? new Date(Date.now() + refreshed.expiresIn * 1000) : record.tokenExpiresAt;
    const result = await prisma.instagramConnection.updateMany({ where: { id, version }, data: { accessTokenEncrypted: sealSecret(refreshed.accessToken, encryptionKey(provider)), tokenExpiresAt: expiresAt, status: "CONNECTED", version: { increment: 1 } } });
    if (result.count !== 1) throw new AdminWorkspaceError(409, "stale_version");
    return { id, provider, action, version: version + 1, tokenExpiry: expiryBucket(expiresAt) };
  }
  if (action === "repair_subscription") {
    const token = accessToken(record);
    const current = await subscriptionFields(record);
    const missing = EXPECTED[provider].filter((field) => !current.includes(field));
    if (!missing.length) return { id, provider, action, repairedFields: missing, version };
    try {
      if (provider === "instagram") { const result = await new MetaClient({ apiVersion: env.metaApiVersion }).subscribeToWebhooks({ igUserId: record.accountId, accessToken: token }); if (!result.fields.length) throw subscriptionRefused(); }
      else { const result = await subscribeFacebookPageToWebhooks(record.accountId, token, env.facebookApiVersion, undefined, env.facebookAppSecret); if (!result.subscribed) throw subscriptionRefused(); }
    } catch (error) { throw providerError(error); }
    const result = provider === "instagram"
      ? await prisma.instagramConnection.updateMany({ where: { id, version }, data: { version: { increment: 1 } } })
      : await prisma.facebookPageConnection.updateMany({ where: { id, version }, data: { version: { increment: 1 } } });
    if (result.count !== 1) throw new AdminWorkspaceError(409, "stale_version");
    return { id, provider, action, repairedFields: missing, version: version + 1 };
  }
  const metaConfirmed = await unsubscribeAtMeta(record);
  return { id, provider, action, disconnected: true, metaConfirmed, pausedAutomations: await disconnect(record, version) };
}
