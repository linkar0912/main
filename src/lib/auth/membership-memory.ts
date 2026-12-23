import { createId } from "@/src/lib/id";
import type { FacebookPageConnectionRecord, InstagramConnectionRecord, MemberRecord, WorkspaceStatus } from "@/src/lib/repository";
import { DEFAULT_WORKSPACE_NAME, workspaceLabel, type WorkspaceMembershipStore } from "./membership";

export type MemoryWorkspace = {
  name?: string;
  status: WorkspaceStatus;
  suspendedAt?: string;
  suspendedReason?: string;
  suspendedByUserId?: string;
  deletionScheduledAt?: string;
  closedAt?: string;
  closedByUserId?: string;
};

type Tables = {
  /** Keyed by `${workspaceId}:${lowercased email}`. */
  members: Map<string, MemberRecord>;
  workspaces: Map<string, MemoryWorkspace>;
  connections: Map<string, InstagramConnectionRecord>;
  facebookPages: Map<string, FacebookPageConnectionRecord>;
};

/** The in-memory twin of membership-prisma.ts. */
export function memoryMembershipStore({ members, workspaces, connections, facebookPages }: Tables): WorkspaceMembershipStore {
  const inWorkspace = (workspaceId: string) => [...members.values()].filter((member) => member.workspaceId === workspaceId);
  const labelOf = (workspaceId: string) => workspaceLabel({
    name: workspaces.get(workspaceId)?.name ?? DEFAULT_WORKSPACE_NAME,
    instagramUsername: [...connections.values()]
      .filter((connection) => connection.workspaceId === workspaceId)
      .sort((a, b) => a.connectedAt.localeCompare(b.connectedAt) || a.id.localeCompare(b.id))[0]?.username,
    ownerEmail: inWorkspace(workspaceId).find((member) => member.role === "OWNER")?.email,
  });
  const isOwner = (workspaceId: string, userId: string) => inWorkspace(workspaceId).some((member) => member.userId === userId && member.role === "OWNER");
  const byWorkspaceId = (a: MemberRecord, b: MemberRecord) => a.workspaceId.localeCompare(b.workspaceId) || a.id.localeCompare(b.id);
  const keyOf = (member: MemberRecord) => `${member.workspaceId}:${member.email}`;

  return {
    async listWorkspaceAccess(userId) {
      return [...members.values()]
        .filter((member) => member.userId === userId && workspaces.has(member.workspaceId))
        .sort(byWorkspaceId)
        .map(({ workspaceId, email, role }) => {
          const workspace = workspaces.get(workspaceId)!;
          return {
            workspaceId,
            label: labelOf(workspaceId),
            email,
            role,
            status: workspace.status,
            closedAt: workspace.closedAt ?? null,
            deletionScheduledAt: workspace.deletionScheduledAt ?? null,
          };
        });
    },

    async claimSeats(userId, email) {
      for (const member of [...members.values()]) {
        if (member.email !== email.trim().toLowerCase() || member.userId) continue;
        if (inWorkspace(member.workspaceId).some((other) => other.userId === userId)) continue;
        members.set(keyOf(member), { ...member, userId });
      }
    },

    async getWorkspaceLabel(workspaceId) {
      return workspaces.has(workspaceId) ? labelOf(workspaceId) : null;
    },

    async renameWorkspace(workspaceId, name) {
      const workspace = workspaces.get(workspaceId);
      if (!workspace) return false;
      workspaces.set(workspaceId, { ...workspace, name });
      return true;
    },

    async startWorkspace({ workspaceId, email, userId, unless }) {
      const existing = [...members.values()]
        .filter((member) => member.userId === userId
          && (unless === "member" || (member.role === "OWNER" && workspaces.get(member.workspaceId)?.status !== "DELETION_PENDING")))
        .sort(byWorkspaceId)[0];
      if (existing) return { workspaceId: existing.workspaceId, created: false };
      workspaces.set(workspaceId, { status: "ACTIVE" });
      const owner: MemberRecord = { id: createId("member"), workspaceId, email: email.toLowerCase(), role: "OWNER", userId };
      members.set(keyOf(owner), owner);
      return { workspaceId, created: true };
    },

    async transferOwnership(workspaceId, fromUserId, toMemberId) {
      if (workspaces.get(workspaceId)?.status !== "ACTIVE") return false;
      const next = inWorkspace(workspaceId).find((member) => member.id === toMemberId && member.userId && member.role !== "OWNER");
      const owner = inWorkspace(workspaceId).find((member) => member.userId === fromUserId && member.role === "OWNER");
      if (!next || !owner) return false;
      members.set(keyOf(owner), { ...owner, role: "ADMIN" });
      members.set(keyOf(next), { ...next, role: "OWNER" });
      return true;
    },

    async closeWorkspace({ workspaceId, ownerUserId, at, deleteAt }) {
      const workspace = workspaces.get(workspaceId);
      if (workspace?.status !== "ACTIVE" || !isOwner(workspaceId, ownerUserId)) return false;
      workspaces.set(workspaceId, { name: workspace.name, status: "DELETION_PENDING", closedAt: at, closedByUserId: ownerUserId, deletionScheduledAt: deleteAt });
      return true;
    },

    async reopenWorkspace({ workspaceId, ownerUserId, at }) {
      const workspace = workspaces.get(workspaceId);
      if (workspace?.status !== "DELETION_PENDING" || !workspace.closedAt || !isOwner(workspaceId, ownerUserId)) return "refused";
      if (!workspace.deletionScheduledAt || workspace.deletionScheduledAt <= at) return "refused";
      if ([...connections.values(), ...facebookPages.values()].some((account) => account.workspaceId === workspaceId)) return "disconnecting";
      workspaces.set(workspaceId, { name: workspace.name, status: "ACTIVE" });
      return "reopened";
    },
  };
}
