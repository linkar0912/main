import "server-only";

import type { Prisma } from "@prisma/client";
import { getServerEnv } from "@/src/lib/env";
import { prisma } from "@/src/lib/prisma";
import { AuditFilterSchema, type AUDIT_PHASES } from "./query-schema";
import { decodeAdminCursor, encodeAdminCursor } from "../cursor";
import { readAdminUserId } from "../ids";

export type AuditFilters = { actor?: string; action?: string; targetType?: string; targetId?: string; workspaceId?: string; requestId?: string; phase?: typeof AUDIT_PHASES[number]; origin?: string; mcpKeyId?: string; from?: string; to?: string; cursor?: string | null; limit?: number };

type Client = typeof prisma;
type Position = { createdAt: Date; id: string };
const olderThan = (row: Position): Prisma.AdminAuditEventWhereInput => ({ OR: [{ createdAt: { lt: row.createdAt } }, { createdAt: row.createdAt, id: { lt: row.id } }] });

async function whereFor(filter: AuditFilters, client: Client): Promise<Prisma.AdminAuditEventWhereInput> {
  const unfinished = filter.phase === "UNFINISHED" ? await unfinishedRequests(client) : undefined;
  const actorUserId = filter.actor ? readAdminUserId(filter.actor) : null;
  return {
    ...(filter.actor ? { AND: [{ OR: [{ actorEmail: { contains: filter.actor, mode: "insensitive" } }, ...(actorUserId ? [{ actorUserId }] : [])] }] } : {}),
    action: filter.action ? { contains: filter.action, mode: "insensitive" } : undefined,
    targetType: filter.targetType || undefined, targetId: filter.targetId || undefined,
    workspaceId: filter.workspaceId || undefined, requestId: unfinished ? { in: unfinished, equals: filter.requestId || undefined } : filter.requestId || undefined,
    phase: filter.phase === "UNFINISHED" ? "ATTEMPT" : filter.phase, origin: filter.origin ? { contains: filter.origin, mode: "insensitive" } : undefined,
    sessionId: filter.mcpKeyId ? `${MCP_KEY_SESSION_PREFIX}${filter.mcpKeyId}` : undefined,
    createdAt: filter.from || filter.to ? { gte: filter.from ? new Date(filter.from) : undefined, lte: filter.to ? new Date(filter.to) : undefined } : undefined,
  };
}

/** Requests that started over two minutes ago and have no result, newest first. There should be none, so 1,000 is plenty. */
async function unfinishedRequests(client: Client): Promise<string[]> {
  const settledBefore = new Date(Date.now() - 2 * 60_000);
  const rows = await client.$queryRaw<Array<{ requestId: string }>>`
    SELECT started."requestId" FROM "AdminAuditEvent" started
    WHERE started."phase" = 'ATTEMPT' AND started."createdAt" < ${settledBefore}
      AND NOT EXISTS (
        SELECT 1 FROM "AdminAuditEvent" result
        WHERE result."requestId" = started."requestId" AND result."phase" <> 'ATTEMPT'
      )
    ORDER BY started."createdAt" DESC LIMIT 1000`;
  return rows.map((row) => row.requestId);
}

// Audit rows made with an MCP key carry the key in sessionId (request-guard);
// only that key id is passed on, never a browser session's id.
const MCP_KEY_SESSION_PREFIX = "mcp_key:";
const safeSelect = { id: true, requestId: true, phase: true, actorUserId: true, actorEmail: true, action: true, targetType: true, targetId: true, workspaceId: true, reason: true, before: true, after: true, errorCode: true, origin: true, sessionId: true, createdAt: true } as const;

export async function listAdminAuditEvents(filter: AuditFilters, client = prisma, cursorSecret = getServerEnv().authSessionSecret) {
  filter = AuditFilterSchema.parse(filter);
  const limit = filter.limit ?? 50;
  const cursor = filter.cursor ? decodeAdminCursor(filter.cursor, cursorSecret) : null;
  const rows = await client.adminAuditEvent.findMany({ where: { ...await whereFor(filter, client), ...(cursor ? olderThan({ createdAt: new Date(cursor.createdAt), id: cursor.id }) : {}) }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit + 1, select: safeSelect });
  const items = rows.slice(0, limit).map(({ sessionId, ...row }) => ({ ...row, mcpKeyId: sessionId.startsWith(MCP_KEY_SESSION_PREFIX) ? sessionId.slice(MCP_KEY_SESSION_PREFIX.length) : null })); const last = items.at(-1);
  return { items, nextCursor: rows.length > limit && last ? encodeAdminCursor({ id: last.id, createdAt: last.createdAt.toISOString() }, cursorSecret) : null };
}

const EXPORT_BATCH = 1_000;
const exportSelect = { id: true, requestId: true, phase: true, actorEmail: true, action: true, targetType: true, targetId: true, workspaceId: true, reason: true, errorCode: true, origin: true, createdAt: true } as const;

/** An export of any size: how many rows it has, and the rows themselves in batches, so the whole log is never in memory. */
export async function prepareAuditExport(filter: AuditFilters, client = prisma) {
  const where = await whereFor(filter, client);
  return {
    rowCount: await client.adminAuditEvent.count({ where }),
    async *batches() {
      let last: Position | undefined;
      for (;;) {
        const rows = await client.adminAuditEvent.findMany({ where: last ? { ...where, ...olderThan(last) } : where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: EXPORT_BATCH, select: exportSelect });
        if (rows.length) yield rows;
        if (rows.length < EXPORT_BATCH) return;
        last = rows.at(-1);
      }
    },
  };
}
