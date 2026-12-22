import "server-only";

import { deleteMemberDetails } from "@/src/lib/auth/membership-prisma";
import { createSupabaseAdminClient } from "@/src/lib/supabase/admin";
import { getServerEnv } from "@/src/lib/env";
import type { PauseReason } from "@/src/lib/automation/pause-reason";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { createId } from "@/src/lib/id";
import { releaseContactsOfRemovedMembers } from "@/src/lib/contact-owners";
import { prisma } from "@/src/lib/prisma";
import { Prisma } from "@prisma/client";
import type { MemberRole } from "@/src/lib/repository";

export class AdminWorkspaceError extends Error {
  /**
   * `publicMessage` is an optional plain sentence for the operator, written on
   * purpose for display (never provider or database text). The route sends it
   * as `message` next to the code.
   */
  constructor(public readonly status: number, public readonly code: string, public readonly publicMessage?: string) {
    super(code);
    this.name = "AdminWorkspaceError";
  }
}

function slugValue(value: string): string {
  const slug = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(slug)) {
    throw new AdminWorkspaceError(422, "invalid_slug");
  }
  return slug;
}

async function targetUser(userId: string) {
  const result = await createSupabaseAdminClient().auth.admin.getUserById(userId);
  if (result.error && result.error.status !== 404) throw new AdminWorkspaceError(502, "auth_provider_unavailable");
  if (result.error || !result.data.user?.email) throw new AdminWorkspaceError(404, "user_not_found");
  return { id: result.data.user.id, email: result.data.user.email.toLowerCase() };
}

function translateConflict(error: unknown): never {
  if ((error as { code?: string }).code === "P2002") throw new AdminWorkspaceError(409, "slug_conflict");
  throw error;
}

export async function createAdminWorkspace(input: { name: string; slug: string; ownerUserId: string }) {
  const name = input.name.trim();
  if (!name || name.length > 120) throw new AdminWorkspaceError(422, "invalid_name");
  const slug = slugValue(input.slug);
  const owner = await targetUser(input.ownerUserId);
  try {
    return await prisma.workspace.create({
      data: {
        id: createId("workspace"),
        name,
        slug,
        members: { create: { id: createId("member"), userId: owner.id, email: owner.email, role: "OWNER" } },
        entitlement: { create: { plan: { connect: { key: "free" } } } },
      },
      select: { id: true, name: true, slug: true, status: true, version: true, createdAt: true, updatedAt: true },
    });
  } catch (error) {
    return translateConflict(error);
  }
}

export async function updateAdminWorkspace(workspaceId: string, input: { name?: string; slug?: string; version: number }) {
  const data: { name?: string; slug?: string; version: { increment: number } } = { version: { increment: 1 } };
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name || name.length > 120) throw new AdminWorkspaceError(422, "invalid_name");
    data.name = name;
  }
  if (input.slug !== undefined) data.slug = slugValue(input.slug);
  try {
    const changed = await prisma.workspace.updateMany({ where: { id: workspaceId, version: input.version }, data });
    if (changed.count !== 1) {
      const exists = await prisma.workspace.count({ where: { id: workspaceId } });
      throw new AdminWorkspaceError(exists ? 409 : 404, exists ? "stale_version" : "workspace_not_found");
    }
    return prisma.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: { id: true, name: true, slug: true, status: true, version: true, createdAt: true, updatedAt: true },
    });
  } catch (error) {
    if (error instanceof AdminWorkspaceError) throw error;
    return translateConflict(error);
  }
}

function protectPlatformOwner(userId: string | null | undefined): void {
  if (userId && getServerEnv().platformOwnerUserIds.includes(userId.toLowerCase())) {
    throw new AdminWorkspaceError(403, "platform_owner_protected");
  }
}

/** Rejects any admin command that targets an allowlisted platform owner. */
export function assertUserTargetAllowed(userId: string): void {
  protectPlatformOwner(userId);
}

type MembershipClient = Pick<Prisma.TransactionClient, "workspace" | "workspaceMember">;

/**
 * Shared guard for every admin membership command, whether it arrives from the
 * workspace page or the user page: the workspace must exist and must not be
 * queued for deletion, and a platform owner's membership is never changed.
 */
export async function assertMembershipChangeAllowed(client: MembershipClient, workspaceId: string, userId: string): Promise<void> {
  protectPlatformOwner(userId);
  const workspace = await client.workspace.findUnique({ where: { id: workspaceId }, select: { status: true, deletionScheduledAt: true } });
  if (!workspace) throw new AdminWorkspaceError(404, "workspace_not_found");
  if (workspace.deletionScheduledAt || workspace.status === "DELETION_PENDING") throw new AdminWorkspaceError(409, "deletion_in_progress");
}

const SEAT = { workspaceId: true, userId: true, email: true, role: true } as const;

/**
 * Gives someone a seat. One that a teammate kept for their address, before they
 * had an account, becomes theirs. An owner's seat is never handed out this way.
 */
export async function addAdminMember(transaction: Prisma.TransactionClient, input: { workspaceId: string; userId: string; email: string; role: MemberRole }) {
  const { workspaceId, userId, role } = input;
  const email = input.email.toLowerCase();
  const kept = await transaction.workspaceMember.findFirst({ where: { workspaceId, email }, select: { id: true, ...SEAT } });
  if (!kept) return transaction.workspaceMember.create({ data: { id: createId("member"), workspaceId, userId, email, role }, select: SEAT });
  if (kept.userId === userId) throw new AdminWorkspaceError(409, "member_exists");
  if (kept.role === "OWNER") throw new AdminWorkspaceError(409, "email_has_seat", `${email} is already the owner of this workspace.`);
  if (kept.userId) throw new AdminWorkspaceError(409, "email_has_seat", `The seat for ${email} in this workspace belongs to an earlier account. Remove it in the workspace first.`);
  return transaction.workspaceMember.update({ where: { id: kept.id }, data: { userId, role }, select: SEAT });
}

export function translateMembershipConflict(error: unknown): never {
  const code = (error as { code?: string }).code;
  if (code === "P2002") throw new AdminWorkspaceError(409, "member_exists");
  if (code === "P2034") throw new AdminWorkspaceError(409, "ownership_conflict");
  throw error;
}

export async function changeAdminWorkspaceMember(workspaceId: string, input: {
  action: "ADD" | "CHANGE_ROLE" | "TRANSFER_OWNERSHIP";
  userId: string;
  role?: Exclude<MemberRole, "OWNER">;
}) {
  protectPlatformOwner(input.userId);
  const user = await targetUser(input.userId);
  try {
    return await prisma.$transaction(async (transaction) => {
      await assertMembershipChangeAllowed(transaction, workspaceId, user.id);
      if (input.action === "ADD") {
        if (!input.role) throw new AdminWorkspaceError(422, "role_required");
        return addAdminMember(transaction, { workspaceId, userId: user.id, email: user.email, role: input.role });
      }
      const member = await transaction.workspaceMember.findFirst({ where: { workspaceId, userId: user.id } });
      if (!member) throw new AdminWorkspaceError(404, "member_not_found");
      if (input.action === "CHANGE_ROLE") {
        if (member.role === "OWNER") throw new AdminWorkspaceError(409, "owner_transfer_required");
        if (!input.role) throw new AdminWorkspaceError(422, "role_required");
        const changed = await transaction.workspaceMember.updateMany({ where: { id: member.id, role: { not: "OWNER" } }, data: { role: input.role } });
        if (changed.count !== 1) throw new AdminWorkspaceError(409, "owner_transfer_required");
        return transaction.workspaceMember.findUniqueOrThrow({ where: { id: member.id }, select: { userId: true, email: true, role: true } });
      }
      const currentOwner = await transaction.workspaceMember.findFirst({ where: { workspaceId, role: "OWNER" } });
      if (!currentOwner) throw new AdminWorkspaceError(409, "workspace_owner_missing");
      protectPlatformOwner(currentOwner.userId);
      if (currentOwner.id === member.id) return { userId: member.userId, email: member.email, role: member.role };
      await transaction.workspaceMember.update({ where: { id: currentOwner.id }, data: { role: "ADMIN" } });
      return transaction.workspaceMember.update({ where: { id: member.id }, data: { role: "OWNER" }, select: { userId: true, email: true, role: true } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof AdminWorkspaceError) throw error;
    return translateMembershipConflict(error);
  }
}

export async function removeAdminWorkspaceMember(workspaceId: string, userId: string) {
  return prisma.$transaction(async (transaction) => {
    await assertMembershipChangeAllowed(transaction, workspaceId, userId);
    const member = await transaction.workspaceMember.findFirst({ where: { workspaceId, userId } });
    if (!member) throw new AdminWorkspaceError(404, "member_not_found");
    if (member.role === "OWNER") throw new AdminWorkspaceError(409, "owner_transfer_required");
    await deleteMemberDetails(transaction, workspaceId, member.email);
    const removed = await transaction.workspaceMember.deleteMany({ where: { id: member.id, role: { not: "OWNER" } } });
    if (removed.count !== 1) throw new AdminWorkspaceError(409, "owner_transfer_required");
    await releaseContactsOfRemovedMembers(transaction, workspaceId);
    return { removed: true, userId };
  });
}

/** Why a command matched no workspace: it is gone, somebody changed it, or its state does not allow the command. */
async function refuseUnchanged(client: Pick<Prisma.TransactionClient, "workspace">, workspaceId: string, version: number): Promise<never> {
  const workspace = await client.workspace.findUnique({ where: { id: workspaceId }, select: { version: true, deletionScheduledAt: true } });
  if (!workspace) throw new AdminWorkspaceError(404, "workspace_not_found");
  if (workspace.version !== version) throw new AdminWorkspaceError(409, "stale_version");
  throw new AdminWorkspaceError(409, workspace.deletionScheduledAt ? "deletion_in_progress" : "workspace_inactive");
}

export async function setAdminWorkspaceLifecycle(workspaceId: string, input: {
  action: "SUSPEND" | "RESTORE";
  version: number;
  reason: string;
  actorUserId: string;
  /** Runs once the workspace is known to be one that may be suspended; when it throws, nothing changes. */
  beforeSuspending?: () => Promise<void>;
}) {
  if (input.action === "SUSPEND") {
    const protectedMember = await prisma.workspaceMember.findFirst({
      where: { workspaceId, userId: { in: getServerEnv().platformOwnerUserIds } },
      select: { userId: true },
    });
    protectPlatformOwner(protectedMember?.userId);
    if (input.beforeSuspending && await prisma.workspace.count({ where: { id: workspaceId, version: input.version, deletionScheduledAt: null, status: "ACTIVE" } })) await input.beforeSuspending();
  }
  const status = input.action === "SUSPEND" ? "SUSPENDED" : "ACTIVE";
  const changed = await prisma.workspace.updateMany({
    where: { id: workspaceId, version: input.version, deletionScheduledAt: null, status: { in: ["ACTIVE", "SUSPENDED"] } },
    data: {
      status,
      version: { increment: 1 },
      suspendedAt: status === "SUSPENDED" ? new Date() : null,
      suspendedReason: status === "SUSPENDED" ? input.reason : null,
      suspendedByUserId: status === "SUSPENDED" ? input.actorUserId : null,
    },
  });
  if (changed.count !== 1) return refuseUnchanged(prisma, workspaceId, input.version);
  return prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { id: true, status: true, version: true, updatedAt: true } });
}

// Audit JSON arrays are capped at 100 entries, so paused automations are
// recorded in nested chunks.
const AUDIT_CHUNK = 100;
export const PAUSE_ALL_AUDIT_ACTION = "workspace.automations.pause_all";
export const RESUME_AUDIT_ACTION = "workspace.automations.resume_paused";

function chunked<T>(values: T[]): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += AUDIT_CHUNK) chunks.push(values.slice(index, index + AUDIT_CHUNK));
  return chunks;
}

// Pause-all is the per-workspace kill switch, used mid-incident. It pauses
// every automation in one statement, so its cost does not grow with the
// number of automations, and it gets more than Prisma's 5 s default.
const BULK_AUTOMATION_TRANSACTION = { maxWait: 5_000, timeout: 15_000 } as const;

const PAUSED_FROM_CONSOLE: PauseReason = "workspace_paused";

function byId(left: { id: string }, right: { id: string }): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export async function pauseAdminWorkspaceAutomations(workspaceId: string, version: number) {
  const protectedMember = await prisma.workspaceMember.findFirst({ where: { workspaceId, userId: { in: getServerEnv().platformOwnerUserIds } }, select: { userId: true } });
  protectPlatformOwner(protectedMember?.userId);
  return prisma.$transaction(async (transaction) => {
    const workspace = await transaction.workspace.updateMany({
      where: { id: workspaceId, version },
      data: { version: { increment: 1 } },
    });
    if (workspace.count !== 1) return refuseUnchanged(transaction, workspaceId, version);
    // RETURNING gives each automation's version after the pause. The order of
    // returned rows is not defined, so sort for a stable audit record.
    const paused = (await transaction.$queryRaw<Array<{ id: string; version: number }>>`
      UPDATE "Automation"
      SET "status" = 'PAUSED', "pausedAt" = (NOW() AT TIME ZONE 'UTC'), "pausedReason" = ${PAUSED_FROM_CONSOLE}, "version" = "version" + 1, "updatedAt" = (NOW() AT TIME ZONE 'UTC')
      WHERE "workspaceId" = ${workspaceId} AND "status" = 'ACTIVE'
      RETURNING "id", "version"
    `).sort(byId);
    return { paused: paused.length, automationIds: chunked(paused.map((item) => `${item.id}@${item.version}`)), version: version + 1 };
  }, BULK_AUTOMATION_TRANSACTION);
}

function pausedEntries(after: unknown): Array<{ id: string; version: number }> {
  const chunks = after && typeof after === "object" && "automationIds" in after ? (after as { automationIds?: unknown }).automationIds : undefined;
  if (!Array.isArray(chunks)) return [];
  return chunks.flat().flatMap((entry) => {
    const match = typeof entry === "string" ? /^(.+)@(\d+)$/.exec(entry) : null;
    return match ? [{ id: match[1], version: Number(match[2]) }] : [];
  });
}

/**
 * Automations paused before the reason was stored with them. Only the audit
 * log can tell those from what the customer switched off: every pause since
 * the last resume, each entry being "<id>@<version after the pause>".
 */
async function pausedWithoutReason(workspaceId: string) {
  const event = { targetType: "workspace", targetId: workspaceId, phase: "SUCCESS" } as const;
  const lastResume = await prisma.adminAuditEvent.findFirst({ where: { ...event, action: RESUME_AUDIT_ACTION }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  const pauses = await prisma.adminAuditEvent.findMany({
    where: { ...event, action: PAUSE_ALL_AUDIT_ACTION, ...(lastResume ? { createdAt: { gt: lastResume.createdAt } } : {}) },
    orderBy: { createdAt: "desc" }, take: 100, select: { after: true },
  });
  return pauses.flatMap((pause) => pausedEntries(pause.after));
}

/**
 * Switches on again what was paused from the console, however often Pause was
 * pressed, and nothing the customer switched off. One whose account is gone
 * waits for that account, and one the plan has no room for, or whose account it
 * has no room for, waits for the plan (src/lib/automation/pause-reason.ts),
 * oldest first.
 */
export async function resumeAdminWorkspaceAutomations(workspaceId: string, version: number) {
  const protectedMember = await prisma.workspaceMember.findFirst({ where: { workspaceId, userId: { in: getServerEnv().platformOwnerUserIds } }, select: { userId: true } });
  protectPlatformOwner(protectedMember?.userId);
  if (!await prisma.workspace.count({ where: { id: workspaceId } })) throw new AdminWorkspaceError(404, "workspace_not_found");
  const older = await pausedWithoutReason(workspaceId);
  getEntitlementService().invalidateWorkspace(workspaceId);
  const { automationLimit } = await getEntitlementService().getEffectiveEntitlements(workspaceId);
  return prisma.$transaction(async (transaction) => {
    const workspace = await transaction.workspace.updateMany({
      where: { id: workspaceId, version, status: "ACTIVE", deletionScheduledAt: null },
      data: { version: { increment: 1 } },
    });
    if (workspace.count !== 1) return refuseUnchanged(transaction, workspaceId, version);
    const live = await transaction.automation.count({ where: { workspaceId, status: "ACTIVE" } });
    const room = automationLimit === null ? Number.MAX_SAFE_INTEGER : Math.max(0, automationLimit - live);
    const rows = (await transaction.$queryRaw<Array<{ id: string; pausedReason: PauseReason | null }>>`
      WITH paused AS (
        SELECT automation."id", automation."version", automation."createdAt",
          CASE automation."provider" WHEN 'FACEBOOK' THEN page."id" IS NOT NULL ELSE automation."instagramAccountId" IS NULL OR account."id" IS NOT NULL END AS "connected",
          page."planLimitedAt" IS NULL AND account."planLimitedAt" IS NULL AS "answers"
        FROM "Automation" AS automation
        LEFT JOIN "FacebookPageConnection" AS page ON automation."provider" = 'FACEBOOK'
          AND page."workspaceId" = automation."workspaceId" AND page."pageId" = automation."facebookPageId" AND page."status" <> 'DISCONNECTED'
        LEFT JOIN "InstagramConnection" AS account ON automation."provider" <> 'FACEBOOK'
          AND account."workspaceId" = automation."workspaceId" AND account."igUserId" = automation."instagramAccountId" AND account."status" <> 'DISCONNECTED'
        WHERE automation."workspaceId" = ${workspaceId} AND automation."status" = 'PAUSED' AND automation."archivedAt" IS NULL
          AND (automation."pausedReason" = ${PAUSED_FROM_CONSOLE} OR (automation."pausedReason" IS NULL AND EXISTS (
            SELECT 1 FROM unnest(${older.map((entry) => entry.id)}::text[], ${older.map((entry) => entry.version)}::integer[]) AS entry("id", "version")
            WHERE entry."id" = automation."id" AND entry."version" = automation."version"
          )))
      ), placed AS (
        SELECT "id", "version", "connected",
          "answers" AND ROW_NUMBER() OVER (PARTITION BY "connected" AND "answers" ORDER BY "createdAt", "id") <= ${room} AS "fits"
        FROM paused
      )
      UPDATE "Automation" AS automation SET
        "status" = CASE WHEN placed."connected" AND placed."fits" THEN 'ACTIVE' ELSE automation."status" END,
        "pausedReason" = CASE WHEN NOT placed."connected" THEN 'channel_disconnected' WHEN NOT placed."fits" THEN 'plan_limit' END,
        "pausedAt" = CASE WHEN placed."connected" AND placed."fits" THEN NULL ELSE automation."pausedAt" END,
        "version" = automation."version" + 1,
        "updatedAt" = (NOW() AT TIME ZONE 'UTC')
      FROM placed
      WHERE automation."id" = placed."id" AND automation."version" = placed."version"
      RETURNING automation."id", automation."pausedReason"
    `).sort(byId);
    if (!rows.length) throw new AdminWorkspaceError(409, "nothing_to_resume", "Nothing here is paused from the console. What the customer switched off themselves stays off.");
    const ids = (reason: PauseReason | null) => rows.filter((row) => row.pausedReason === reason).map((row) => row.id);
    const resumed = ids(null);
    return {
      resumed: resumed.length, overPlanLimit: ids("plan_limit").length, accountDisconnected: ids("channel_disconnected").length,
      automationIds: chunked(resumed), stillPausedIds: chunked([...ids("plan_limit"), ...ids("channel_disconnected")]), version: version + 1,
    };
  }, BULK_AUTOMATION_TRANSACTION);
}

function formulaSafe(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  const escaped = /^[=+\-@\t\r\n]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(escaped) ? `"${escaped.replace(/"/g, '""')}"` : escaped;
}

/** Largest export served in one response; bigger tenants need an offline export. */
export const WORKSPACE_EXPORT_ROW_LIMIT = 50_000;

export async function loadSafeWorkspaceExport(workspaceId: string) {
  // Each relation reads at most one row past the cap, so an oversized tenant
  // is rejected without loading it into memory.
  const take = WORKSPACE_EXPORT_ROW_LIMIT + 1;
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: {
      id: true, name: true, slug: true, status: true, createdAt: true, updatedAt: true,
      members: { select: { userId: true, email: true, role: true }, orderBy: { id: "asc" }, take },
      automations: { select: { id: true, name: true, status: true, createdAt: true, updatedAt: true }, orderBy: { id: "asc" }, take },
      contacts: { select: { id: true, email: true, leadStatus: true, tags: true, createdAt: true, updatedAt: true }, orderBy: { id: "asc" }, take },
    },
  });
  if (!workspace) throw new AdminWorkspaceError(404, "workspace_not_found");
  const rows = 1 + workspace.members.length + workspace.automations.length + workspace.contacts.length;
  if (rows > WORKSPACE_EXPORT_ROW_LIMIT) throw new AdminWorkspaceError(422, "export_too_large");
  return workspace;
}

export function workspaceExportCsv(data: Awaited<ReturnType<typeof loadSafeWorkspaceExport>>): string {
  const rows = [["type", "id", "name_or_email", "status_or_role", "created_at"]];
  rows.push(["workspace", data.id, data.name, data.status, data.createdAt.toISOString()]);
  for (const member of data.members) rows.push(["member", member.userId ?? "", member.email, member.role, ""]);
  for (const automation of data.automations) rows.push(["automation", automation.id, automation.name, automation.status, automation.createdAt.toISOString()]);
  for (const contact of data.contacts) rows.push(["contact", contact.id, contact.email ?? "", contact.leadStatus, contact.createdAt.toISOString()]);
  return `${rows.map((row) => row.map(formulaSafe).join(",")).join("\n")}\n`;
}
