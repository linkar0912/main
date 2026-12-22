import "server-only";

import { prisma } from "@/src/lib/prisma";
import type { AdminIntegrationProvider } from "./types";

/** A connected account as the audit log keeps it, with its workspace. Its access never leaves the database. */
export async function integrationAuditSnapshot(provider: AdminIntegrationProvider, id: string) {
  if (provider === "instagram") {
    const row = await prisma.instagramConnection.findUnique({ where: { id }, select: { workspaceId: true, igUserId: true, username: true, status: true, tokenExpiresAt: true, version: true } });
    return row ? { workspaceId: row.workspaceId, record: { accountName: `@${row.username}`, accountId: row.igUserId, status: row.status, accessEndsAt: row.tokenExpiresAt, version: row.version } } : null;
  }
  const row = await prisma.facebookPageConnection.findUnique({ where: { id }, select: { workspaceId: true, pageId: true, pageName: true, status: true, tokenExpiresAt: true, version: true } });
  return row ? { workspaceId: row.workspaceId, record: { accountName: row.pageName, accountId: row.pageId, status: row.status, accessEndsAt: row.tokenExpiresAt, version: row.version } } : null;
}
