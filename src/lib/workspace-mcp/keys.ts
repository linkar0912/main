import "server-only";

import { createHash, randomBytes } from "node:crypto";

import type { WorkspaceMcpKey } from "@prisma/client";

import { resolveApplicationAccess } from "@/src/lib/auth/application-access";
import { sessionHasEnded, type SessionCutoff } from "@/src/lib/auth/session-cutoff";
import { createId } from "@/src/lib/id";
import { logger } from "@/src/lib/logger";
import { prisma } from "@/src/lib/prisma";
import { getRepository } from "@/src/lib/repository-provider";

import type { WorkspaceKeyPrincipal } from "./principal";

const TOKEN_PREFIX = "lkapp_";
const TOKEN_PATTERN = /^lkapp_[A-Za-z0-9_-]{43}$/;
const DISPLAY_PREFIX_LENGTH = 12;
const LAST_USED_RESOLUTION_MS = 60_000;
/** Ended keys that the list still shows, newest first. */
const ENDED_SHOWN = 20;

export const WORKSPACE_KEY_DAYS = [30, 90, 365] as const;
export type WorkspaceKeyDays = typeof WORKSPACE_KEY_DAYS[number];
/** Working keys one person can have in one workspace. */
export const MAX_KEYS_PER_MEMBER = 10;

export type WorkspaceKeySummary = {
  id: string;
  label: string;
  canWrite: boolean;
  tokenPrefix: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  /** SIGNED_OUT: its owner's sessions were ended after the key was made, and the key with them. */
  status: "ACTIVE" | "EXPIRED" | "REVOKED" | "SIGNED_OUT";
  owner: { email: string; you: boolean };
};

export type WorkspaceKeyErrorCode = "invalid_key" | "key_not_found" | "key_limit";

export class WorkspaceKeyError extends Error {
  constructor(
    public readonly status: 401 | 404 | 409,
    public readonly code: WorkspaceKeyErrorCode,
  ) {
    super(code);
    this.name = "WorkspaceKeyError";
  }
}

type KeyWithMember = WorkspaceMcpKey & { member: { userId: string | null; email: string } };
const MEMBER = { member: { select: { userId: true, email: true } } } as const;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** A key begins when it is made, like a session at sign-in, so "sign out everywhere" ends both. */
function keyTimes(row: Pick<WorkspaceMcpKey, "createdAt">) {
  const madeAt = row.createdAt.getTime() / 1_000;
  return { issuedAt: madeAt, signedInAt: madeAt };
}

function keyStatus(row: Pick<WorkspaceMcpKey, "revokedAt" | "expiresAt" | "createdAt">, now: Date, cutoff: SessionCutoff | null): WorkspaceKeySummary["status"] {
  if (row.revokedAt) return "REVOKED";
  if (row.expiresAt.getTime() <= now.getTime()) return "EXPIRED";
  return cutoff && sessionHasEnded(keyTimes(row), cutoff) ? "SIGNED_OUT" : "ACTIVE";
}

/** When each of these people's sessions were last ended. */
async function cutoffsOf(userIds: (string | null)[]): Promise<Map<string, SessionCutoff>> {
  const people = [...new Set(userIds.filter((id): id is string => id !== null))];
  const states = await Promise.all(people.map(async (userId) => [userId, await getRepository().getPlatformUserControlState(userId)] as const));
  return new Map(states);
}

function summarize(row: KeyWithMember, viewerUserId: string, now: Date, cutoffs: Map<string, SessionCutoff>): WorkspaceKeySummary {
  return {
    id: row.id,
    label: row.label,
    canWrite: row.canWrite,
    tokenPrefix: row.tokenPrefix,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    status: keyStatus(row, now, cutoffs.get(row.member.userId ?? "") ?? null),
    owner: { email: row.member.email, you: row.member.userId === viewerUserId },
  };
}

type Person = { workspaceId: string; userId: string };

export async function mintWorkspaceKey(
  input: Person & { label: string; canWrite: boolean; days: WorkspaceKeyDays },
  now = new Date(),
): Promise<{ key: WorkspaceKeySummary; token: string }> {
  const member = await prisma.workspaceMember.findFirst({ where: { workspaceId: input.workspaceId, userId: input.userId }, select: { id: true } });
  if (!member) throw new WorkspaceKeyError(404, "key_not_found");
  // A soft cap: two made in the same moment can both pass it, which only lets
  // somebody hold one key more.
  const [mine, cutoffs] = await Promise.all([
    prisma.workspaceMcpKey.findMany({ where: { memberId: member.id, revokedAt: null, expiresAt: { gt: now } }, select: { createdAt: true, expiresAt: true, revokedAt: true } }),
    cutoffsOf([input.userId]),
  ]);
  const working = mine.filter((row) => keyStatus(row, now, cutoffs.get(input.userId) ?? null) === "ACTIVE");
  if (working.length >= MAX_KEYS_PER_MEMBER) throw new WorkspaceKeyError(409, "key_limit");

  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const row = await prisma.workspaceMcpKey.create({
    data: {
      id: createId("key"),
      workspaceId: input.workspaceId,
      memberId: member.id,
      label: input.label,
      canWrite: input.canWrite,
      tokenHash: sha256(token),
      tokenPrefix: token.slice(0, DISPLAY_PREFIX_LENGTH),
      createdAt: now,
      expiresAt: new Date(now.getTime() + input.days * 86_400_000),
    },
    include: MEMBER,
  });
  return { key: summarize(row, input.userId, now, cutoffs), token };
}

/** `everyone`: for an owner or admin, who also sees and ends the keys of the others. */
export async function listWorkspaceKeys(viewer: Person & { everyone: boolean }, now = new Date()): Promise<WorkspaceKeySummary[]> {
  const where = { workspaceId: viewer.workspaceId, ...(viewer.everyone ? {} : { member: { userId: viewer.userId } }) };
  // A key that still works is always listed, however many came after it: this
  // page is the only place to end it.
  const [alive, ended] = await Promise.all([
    prisma.workspaceMcpKey.findMany({ where: { ...where, revokedAt: null, expiresAt: { gt: now } }, orderBy: { createdAt: "desc" }, include: MEMBER }),
    prisma.workspaceMcpKey.findMany({ where: { ...where, OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: now } }] }, orderBy: { createdAt: "desc" }, take: ENDED_SHOWN, include: MEMBER }),
  ]);
  const rows = [...alive, ...ended];
  const cutoffs = await cutoffsOf(rows.map((row) => row.member.userId));
  return rows.map((row) => summarize(row, viewer.userId, now, cutoffs));
}

export async function revokeWorkspaceKey(viewer: Person & { everyone: boolean; id: string }, now = new Date()): Promise<WorkspaceKeySummary> {
  const row = await prisma.workspaceMcpKey.findFirst({ where: { id: viewer.id, workspaceId: viewer.workspaceId }, include: MEMBER });
  if (!row || !(viewer.everyone || row.member.userId === viewer.userId)) throw new WorkspaceKeyError(404, "key_not_found");
  const ended = row.revokedAt ? row : await prisma.workspaceMcpKey.update({ where: { id: row.id }, data: { revokedAt: now }, include: MEMBER });
  return summarize(ended, viewer.userId, now, new Map());
}

/** A new password ends a person's other sessions, and so what was made in them. */
export async function endKeysOfPerson(userId: string, now = new Date()): Promise<void> {
  await prisma.workspaceMcpKey.updateMany({ where: { member: { userId }, revokedAt: null, expiresAt: { gt: now } }, data: { revokedAt: now } });
}

/**
 * Every failure is the same 401, so that a caller cannot tell an ended key
 * from a mistyped one. The rules of a session are checked again on every
 * request: a key stops working as soon as its member leaves the workspace, is
 * suspended or signs out everywhere, and while the workspace is closed.
 */
export async function authenticateWorkspaceKey(token: string, now = new Date()): Promise<WorkspaceKeyPrincipal> {
  const invalid = () => new WorkspaceKeyError(401, "invalid_key");
  if (!TOKEN_PATTERN.test(token)) throw invalid();

  const row = await prisma.workspaceMcpKey.findUnique({ where: { tokenHash: sha256(token) }, include: MEMBER });
  if (!row || !row.member.userId || keyStatus(row, now, null) !== "ACTIVE") throw invalid();

  const person = { userId: row.member.userId, email: row.member.email, ...keyTimes(row) };
  const [access, role] = await Promise.all([
    resolveApplicationAccess(person, { workspaceChoice: row.workspaceId }),
    getRepository().getMemberRole(row.workspaceId, row.member.email),
  ]);
  if (access.denied || access.workspaceId !== row.workspaceId || !role) throw invalid();

  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() >= LAST_USED_RESOLUTION_MS) {
    try {
      await prisma.workspaceMcpKey.updateMany({ where: { id: row.id, revokedAt: null }, data: { lastUsedAt: now } });
    } catch (error) {
      logger.warn("Could not record the use of a workspace key", { keyId: row.id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  return {
    keyId: row.id,
    label: row.label,
    canWrite: row.canWrite,
    expiresAt: row.expiresAt.toISOString(),
    userId: row.member.userId,
    email: access.email,
    workspaceId: row.workspaceId,
    role,
  };
}
