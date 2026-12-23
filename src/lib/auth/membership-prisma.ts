import { Prisma, type PrismaClient } from "@prisma/client";
import { createId } from "@/src/lib/id";
import type { CreateInvitationInput } from "@/src/lib/repository";
import { DEFAULT_WORKSPACE_NAME, SeatLimitError, newWorkspaceSlug, workspaceLabel, type WorkspaceMembershipStore } from "./membership";

type Transaction = Prisma.TransactionClient;

/**
 * Locks the workspace row for the rest of the transaction and returns its
 * status, or null when it is gone. Whoever counts seats holds this lock, so
 * two people never take the last one. NO KEY UPDATE lets rows that only point
 * at the workspace be written meanwhile.
 */
async function lockWorkspace(transaction: Transaction, workspaceId: string): Promise<string | null> {
  const [workspace] = await transaction.$queryRaw<Array<{ status: string }>>`
    SELECT "status"::text AS "status" FROM "Workspace" WHERE "id" = ${workspaceId} FOR NO KEY UPDATE
  `;
  return workspace?.status ?? null;
}

/** Creates the invitation, or replaces the one this address already has: its link stops working. */
export async function createInvitation(client: PrismaClient, input: CreateInvitationInput, memberLimit: number | null) {
  const email = input.email.toLowerCase();
  return client.$transaction(async (transaction) => {
    await lockWorkspace(transaction, input.workspaceId);
    if (memberLimit !== null) {
      const members = await transaction.workspaceMember.count({ where: { workspaceId: input.workspaceId } });
      const waiting = await transaction.workspaceInvitation.count({
        where: { workspaceId: input.workspaceId, email: { not: email }, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      });
      if (members + waiting >= memberLimit) throw new SeatLimitError(members + waiting, memberLimit);
    }
    const data = {
      id: createId("invitation"),
      role: input.role,
      tokenHash: input.tokenHash,
      invitedByUserId: input.invitedByUserId,
      expiresAt: new Date(input.expiresAt),
    };
    return transaction.workspaceInvitation.upsert({
      where: { workspaceId_email: { workspaceId: input.workspaceId, email } },
      create: { ...data, workspaceId: input.workspaceId, email },
      update: { ...data, acceptedAt: null, revokedAt: null, createdAt: new Date() },
    });
  });
}

/**
 * Turns an open invitation into a seat, in one transaction. Null when it was
 * used, withdrawn or has expired, or its workspace is gone or not open.
 */
export async function acceptInvitation(client: PrismaClient, id: string, nowIso: string, userId: string | undefined, memberLimit: number | null) {
  return client.$transaction(async (transaction) => {
    const invitation = await transaction.workspaceInvitation.findUnique({ where: { id } });
    if (!invitation || await lockWorkspace(transaction, invitation.workspaceId) !== "ACTIVE") return null;
    const workspaceId = invitation.workspaceId;
    const email = invitation.email.toLowerCase();
    const accepted = await transaction.workspaceInvitation.updateMany({
      where: { id, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date(nowIso) } },
      data: { acceptedAt: new Date(nowIso) },
    });
    if (accepted.count !== 1) return null;
    const seated = await transaction.workspaceMember.findFirst({
      where: { workspaceId, OR: [{ email }, ...(userId ? [{ userId }] : [])] },
      select: { id: true, userId: true },
    });
    if (!seated) {
      if (memberLimit !== null) {
        const members = await transaction.workspaceMember.count({ where: { workspaceId } });
        // Thrown, so the invitation is not marked as used.
        if (members >= memberLimit) throw new SeatLimitError(members, memberLimit);
      }
      // A caught P2002 would abort the transaction, so a seat someone else adds
      // at this moment is skipped instead.
      await transaction.workspaceMember.createMany({
        data: [{ id: createId("member"), workspaceId, email, role: invitation.role, userId }],
        skipDuplicates: true,
      });
    } else if (!seated.userId && userId) {
      await transaction.workspaceMember.update({ where: { id: seated.id }, data: { userId } });
    }
    return transaction.workspaceInvitation.findUniqueOrThrow({ where: { id } });
  });
}

/** The name, focus and used invitation of someone who is no longer in the team. */
export async function deleteMemberDetails(transaction: Transaction, workspaceId: string, email: string): Promise<void> {
  await transaction.memberOnboarding.deleteMany({ where: { workspaceId, email } });
  await transaction.workspaceInvitation.deleteMany({ where: { workspaceId, email, acceptedAt: { not: null } } });
}

/**
 * Never the owner. Their name, focus and used invitation go too, so nothing of
 * them stays behind, and their conversations count as unassigned again.
 */
export async function removeMember(client: PrismaClient, workspaceId: string, email: string): Promise<boolean> {
  return client.$transaction(async (transaction) => {
    const [removed] = await transaction.$queryRaw<Array<{ userId: string | null }>>`
      DELETE FROM "WorkspaceMember"
      WHERE "workspaceId" = ${workspaceId} AND "email" = ${email} AND "role" <> 'OWNER'
      RETURNING "userId"
    `;
    if (!removed) return false;
    await deleteMemberDetails(transaction, workspaceId, email);
    if (removed.userId) {
      await transaction.automationContact.updateMany({ where: { workspaceId, assigneeUserId: removed.userId }, data: { assigneeUserId: null } });
    }
    return true;
  });
}

const labelFields = {
  name: true,
  members: { where: { role: "OWNER" }, select: { email: true }, take: 1 },
  connections: { select: { username: true }, orderBy: [{ connectedAt: "asc" }, { id: "asc" }], take: 1 },
} satisfies Prisma.WorkspaceSelect;

function labelOf(workspace: Prisma.WorkspaceGetPayload<{ select: typeof labelFields }>): string {
  return workspaceLabel({
    name: workspace.name,
    instagramUsername: workspace.connections[0]?.username,
    ownerEmail: workspace.members[0]?.email,
  });
}

export function newWorkspace(workspaceId: string, email: string, userId?: string): Prisma.WorkspaceCreateInput {
  return {
    id: workspaceId,
    name: DEFAULT_WORKSPACE_NAME,
    slug: newWorkspaceSlug(workspaceId),
    members: { create: { id: createId("member"), email, role: "OWNER", userId } },
    entitlement: { create: { plan: { connect: { key: "free" } } } },
  };
}

export function prismaMembershipStore(client: PrismaClient): WorkspaceMembershipStore {
  return {
    async listWorkspaceAccess(userId) {
      const seats = await client.workspaceMember.findMany({
        where: { userId },
        orderBy: [{ workspaceId: "asc" }, { id: "asc" }],
        select: {
          email: true,
          role: true,
          workspace: { select: { id: true, status: true, closedAt: true, deletionScheduledAt: true, ...labelFields } },
        },
      });
      return seats.map(({ email, role, workspace }) => ({
        workspaceId: workspace.id,
        label: labelOf(workspace),
        email,
        role: role as "OWNER" | "ADMIN" | "MEMBER",
        status: workspace.status,
        closedAt: workspace.closedAt?.toISOString() ?? null,
        deletionScheduledAt: workspace.deletionScheduledAt?.toISOString() ?? null,
      }));
    },

    async claimSeats(userId, email) {
      try {
        await client.workspaceMember.updateMany({
          where: { email: email.trim().toLowerCase(), userId: null, workspace: { members: { none: { userId } } } },
          data: { userId },
        });
      } catch (error) {
        // Another request claimed the same seat first.
        if ((error as { code?: string }).code !== "P2002") throw error;
      }
    },

    async getWorkspaceLabel(workspaceId) {
      const workspace = await client.workspace.findUnique({ where: { id: workspaceId }, select: labelFields });
      return workspace ? labelOf(workspace) : null;
    },

    async renameWorkspace(workspaceId, name) {
      const renamed = await client.workspace.updateMany({ where: { id: workspaceId }, data: { name, version: { increment: 1 } } });
      return renamed.count === 1;
    },

    async startWorkspace({ workspaceId, email, userId, unless }) {
      return client.$transaction(async (transaction) => {
        // Held until the commit, so the second of two parallel sign-ins sees
        // the workspace the first one made.
        await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`linkar:start-workspace:${userId}`}, 0))`;
        const existing = await transaction.workspaceMember.findFirst({
          where: unless === "member" ? { userId } : { userId, role: "OWNER", workspace: { status: { not: "DELETION_PENDING" } } },
          orderBy: [{ workspaceId: "asc" }],
          select: { workspaceId: true },
        });
        if (existing) return { workspaceId: existing.workspaceId, created: false };
        await transaction.workspace.create({ data: newWorkspace(workspaceId, email.toLowerCase(), userId) });
        return { workspaceId, created: true };
      });
    },

    async transferOwnership(workspaceId, fromUserId, toMemberId) {
      return client.$transaction(async (transaction) => {
        if (await lockWorkspace(transaction, workspaceId) !== "ACTIVE") return false;
        // FOR UPDATE: someone being removed at this moment cannot become the owner.
        const [next] = await transaction.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "WorkspaceMember"
          WHERE "id" = ${toMemberId} AND "workspaceId" = ${workspaceId} AND "userId" IS NOT NULL AND "role" <> 'OWNER'
          FOR UPDATE
        `;
        if (!next) return false;
        const stepped = await transaction.workspaceMember.updateMany({ where: { workspaceId, userId: fromUserId, role: "OWNER" }, data: { role: "ADMIN" } });
        if (stepped.count !== 1) return false;
        await transaction.workspaceMember.update({ where: { id: next.id }, data: { role: "OWNER" } });
        return true;
      });
    },

    async closeWorkspace({ workspaceId, ownerUserId, at, deleteAt }) {
      return client.$transaction(async (transaction) => {
        if (await lockWorkspace(transaction, workspaceId) !== "ACTIVE") return false;
        const closed = await transaction.workspace.updateMany({
          where: { id: workspaceId, deletionScheduledAt: null, members: { some: { userId: ownerUserId, role: "OWNER" } } },
          data: { status: "DELETION_PENDING", closedAt: new Date(at), closedByUserId: ownerUserId, deletionScheduledAt: new Date(deleteAt), version: { increment: 1 } },
        });
        return closed.count === 1;
      });
    },

    async reopenWorkspace({ workspaceId, ownerUserId, at }) {
      return client.$transaction(async (transaction) => {
        if (await lockWorkspace(transaction, workspaceId) !== "DELETION_PENDING") return "refused";
        // Linkar's own team can begin the deletion before the day has come.
        const begun = await transaction.adminDeletionJob.count({
          where: { targetKind: "WORKSPACE", targetId: workspaceId, state: { in: ["QUEUED", "RUNNING", "CANCELLING"] } },
        });
        if (begun) return "refused";
        const theirs: Prisma.WorkspaceWhereInput = {
          id: workspaceId, closedAt: { not: null }, deletionScheduledAt: { gt: new Date(at) }, members: { some: { userId: ownerUserId, role: "OWNER" } },
        };
        const reopened = await transaction.workspace.updateMany({
          where: { ...theirs, connections: { none: {} }, facebookPages: { none: {} } },
          data: { status: "ACTIVE", closedAt: null, closedByUserId: null, deletionScheduledAt: null, version: { increment: 1 } },
        });
        if (reopened.count === 1) return "reopened";
        return await transaction.workspace.count({ where: theirs }) === 1 ? "disconnecting" : "refused";
      });
    },
  };
}
