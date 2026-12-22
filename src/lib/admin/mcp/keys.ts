import "server-only";

import { createHash, randomBytes } from "node:crypto";

import type { AdminMcpKey, Prisma } from "@prisma/client";

import type { PlatformOwnerIdentity } from "@/src/lib/admin/authorization";
import { getServerEnv } from "@/src/lib/env";
import { createId } from "@/src/lib/id";
import { logger } from "@/src/lib/logger";
import { prisma } from "@/src/lib/prisma";
import { getRepository } from "@/src/lib/repository-provider";

import type { AdminKeyPrincipal, AdminMcpKeyScope } from "./principal";

const TOKEN_PREFIX = "lkadm_";
const TOKEN_PATTERN = /^lkadm_[A-Za-z0-9_-]{43}$/;
const DISPLAY_PREFIX_LENGTH = 12;
const LAST_USED_RESOLUTION_MS = 60_000;
const LIST_LIMIT = 50;

export const MCP_KEY_TTL_DAYS = [1, 7, 30, 90] as const;
export type AdminMcpKeyTtlDays = typeof MCP_KEY_TTL_DAYS[number];
export const MAX_ACTIVE_MCP_KEYS = 10;

export type AdminMcpKeySummary = {
  id: string;
  label: string;
  scope: AdminMcpKeyScope;
  tokenPrefix: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** SIGNED_OUT: the owner's sessions were ended after the key was made, and the key with them. */
  status: "ACTIVE" | "EXPIRED" | "REVOKED" | "SIGNED_OUT";
};

export type AdminMcpKeyErrorCode = "invalid_mcp_key" | "mcp_key_not_found" | "mcp_key_limit";

export class AdminMcpKeyError extends Error {
  constructor(
    public readonly status: 401 | 404 | 409,
    public readonly code: AdminMcpKeyErrorCode,
  ) {
    super(code);
    this.name = "AdminMcpKeyError";
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// One rule for signing in, the limit and the Security page: a key works until
// it is revoked, expires, or its owner's sessions end.
function keyStatus(row: Pick<AdminMcpKey, "revokedAt" | "expiresAt" | "createdAt">, now: Date, sessionsEndedAt: Date | null): AdminMcpKeySummary["status"] {
  if (row.revokedAt) return "REVOKED";
  if (row.expiresAt.getTime() <= now.getTime()) return "EXPIRED";
  return sessionsEndedAt && row.createdAt.getTime() < sessionsEndedAt.getTime() ? "SIGNED_OUT" : "ACTIVE";
}

function working(ownerUserId: string, now: Date, sessionsEndedAt: Date | null): Prisma.AdminMcpKeyWhereInput {
  return { ownerUserId, revokedAt: null, expiresAt: { gt: now }, ...(sessionsEndedAt ? { createdAt: { gte: sessionsEndedAt } } : {}) };
}

async function sessionsEndedAt(ownerUserId: string): Promise<Date | null> {
  const { sessionInvalidBefore } = await getRepository().getPlatformUserControlState(ownerUserId.toLowerCase());
  return sessionInvalidBefore ? new Date(sessionInvalidBefore) : null;
}

function summarize(row: AdminMcpKey, now: Date, endedAt: Date | null): AdminMcpKeySummary {
  return {
    id: row.id,
    label: row.label,
    scope: row.scope,
    tokenPrefix: row.tokenPrefix,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    status: keyStatus(row, now, endedAt),
  };
}

export async function mintAdminMcpKey(
  input: { owner: PlatformOwnerIdentity; label: string; scope: AdminMcpKeyScope; ttlDays: AdminMcpKeyTtlDays },
  now = new Date(),
): Promise<{ key: AdminMcpKeySummary; token: string }> {
  // A soft cap: two simultaneous mints can both pass it, which only lets an
  // owner hold one extra key.
  const endedAt = await sessionsEndedAt(input.owner.userId);
  const active = await prisma.adminMcpKey.count({ where: working(input.owner.userId, now, endedAt) });
  if (active >= MAX_ACTIVE_MCP_KEYS) throw new AdminMcpKeyError(409, "mcp_key_limit");

  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const row = await prisma.adminMcpKey.create({
    data: {
      id: createId("mcpkey"),
      ownerUserId: input.owner.userId,
      ownerEmail: input.owner.email,
      label: input.label,
      scope: input.scope,
      tokenHash: sha256(token),
      tokenPrefix: token.slice(0, DISPLAY_PREFIX_LENGTH),
      expiresAt: new Date(now.getTime() + input.ttlDays * 86_400_000),
    },
  });
  return { key: summarize(row, now, endedAt), token };
}

export async function listAdminMcpKeys(ownerUserId: string, now = new Date()): Promise<AdminMcpKeySummary[]> {
  const endedAt = await sessionsEndedAt(ownerUserId);
  // A key that still works is always listed, however many came after it:
  // this page is the only place to revoke it.
  const [recent, alive] = await Promise.all([
    prisma.adminMcpKey.findMany({ where: { ownerUserId }, orderBy: { createdAt: "desc" }, take: LIST_LIMIT }),
    prisma.adminMcpKey.findMany({ where: working(ownerUserId, now, endedAt), orderBy: { createdAt: "desc" } }),
  ]);
  const rows = [...recent, ...alive.filter((key) => !recent.some((other) => other.id === key.id))];
  return rows.map((row) => summarize(row, now, endedAt));
}

export async function revokeAdminMcpKey(
  input: { id: string; ownerUserId: string },
  now = new Date(),
): Promise<AdminMcpKeySummary> {
  const row = await prisma.adminMcpKey.findUnique({ where: { id: input.id } });
  if (!row || row.ownerUserId !== input.ownerUserId) throw new AdminMcpKeyError(404, "mcp_key_not_found");
  if (row.revokedAt) return summarize(row, now, null);
  return summarize(await prisma.adminMcpKey.update({ where: { id: row.id }, data: { revokedAt: now } }), now, null);
}

/**
 * Every failure is the same 401 so a caller cannot tell a revoked key from a
 * mistyped one. The owner checks repeat the console's on every request: a key
 * stops working as soon as its owner leaves the allowlist, is suspended, or
 * signs out everywhere.
 */
export async function authenticateAdminMcpKey(token: string, now = new Date()): Promise<AdminKeyPrincipal> {
  const invalid = () => new AdminMcpKeyError(401, "invalid_mcp_key");
  if (!TOKEN_PATTERN.test(token)) throw invalid();

  const row = await prisma.adminMcpKey.findUnique({ where: { tokenHash: sha256(token) } });
  if (!row || keyStatus(row, now, null) !== "ACTIVE") throw invalid();

  const ownerUserId = row.ownerUserId.toLowerCase();
  if (!getServerEnv().platformOwnerUserIds.includes(ownerUserId)) throw invalid();
  const control = await getRepository().getPlatformUserControlState(ownerUserId);
  if (control.status !== "ACTIVE") throw invalid();
  if (keyStatus(row, now, control.sessionInvalidBefore ? new Date(control.sessionInvalidBefore) : null) !== "ACTIVE") throw invalid();

  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() >= LAST_USED_RESOLUTION_MS) {
    try {
      await prisma.adminMcpKey.updateMany({ where: { id: row.id, revokedAt: null }, data: { lastUsedAt: now } });
    } catch (error) {
      logger.warn("Could not record MCP key use", { keyId: row.id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  return {
    keyId: row.id,
    label: row.label,
    scope: row.scope,
    expiresAt: row.expiresAt.toISOString(),
    owner: { userId: ownerUserId, email: row.ownerEmail, sessionId: `mcp_key:${row.id}`, aal: "aal2" },
  };
}
