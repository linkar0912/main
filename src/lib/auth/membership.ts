import type { MemberRole, WorkspaceStatus } from "@/src/lib/repository";

/** What every workspace is called until its owner names it. */
export const DEFAULT_WORKSPACE_NAME = "Linkar workspace";
export const WORKSPACE_NAME_MAX = 80;
/** For so long after closing a workspace its owner can undo that. Then its data is deleted. */
export const CLOSED_WORKSPACE_DAYS = 7;

/** One of a person's workspaces, for choosing between them. */
export type WorkspaceAccessRecord = {
  workspaceId: string;
  /** What people call it (workspaceLabel). */
  label: string;
  /** The email their seat is under. */
  email: string;
  role: MemberRole;
  status: WorkspaceStatus;
  /** Set when its owner closed it from Settings. */
  closedAt: string | null;
  /** When the data of a closed workspace goes. */
  deletionScheduledAt: string | null;
};

export type StartWorkspaceInput = {
  /** Used when a workspace has to be made. */
  workspaceId: string;
  email: string;
  userId: string;
  /**
   * "member": only for someone who is in no workspace yet (a first sign-in).
   * "owner": for someone who owns none that is open or suspended.
   */
  unless: "member" | "owner";
};

/** The plan has no seat left. `used` counts members and open invitations. */
export class SeatLimitError extends Error {
  constructor(public readonly used: number, public readonly limit: number) {
    super("limit_reached");
    this.name = "SeatLimitError";
  }
}

export interface WorkspaceMembershipStore {
  /** Every workspace the person is in, the one they open by default first. */
  listWorkspaceAccess(userId: string): Promise<WorkspaceAccessRecord[]>;
  /** Takes the seats that were added for this (verified) email before the person had an account. */
  claimSeats(userId: string, email: string): Promise<void>;
  getWorkspaceLabel(workspaceId: string): Promise<string | null>;
  renameWorkspace(workspaceId: string, name: string): Promise<boolean>;
  /**
   * A new workspace, or the one `unless` finds. One at a time per person, so
   * a double click never makes two.
   */
  startWorkspace(input: StartWorkspaceInput): Promise<{ workspaceId: string; created: boolean }>;
  /** Swaps the owner with a member who has signed in; the old owner becomes an admin. */
  transferOwnership(workspaceId: string, fromUserId: string, toMemberId: string): Promise<boolean>;
  /** Closes an open workspace for its owner: nothing in it runs any more, and from `deleteAt` on its data goes. */
  closeWorkspace(input: { workspaceId: string; ownerUserId: string; at: string; deleteAt: string }): Promise<boolean>;
  /**
   * Undoes closeWorkspace for its owner, as long as its deletion has not begun.
   * Not while its accounts are still being taken off ("disconnecting"): one
   * that is connected again meanwhile would go with them.
   */
  reopenWorkspace(input: { workspaceId: string; ownerUserId: string; at: string }): Promise<"reopened" | "disconnecting" | "refused">;
}

/**
 * Its own name; until it has one, its first Instagram account or its owner,
 * so two workspaces with the default name can be told apart.
 */
export function workspaceLabel(workspace: { name: string; instagramUsername?: string; ownerEmail?: string }): string {
  const name = workspace.name.trim();
  if (name && name !== DEFAULT_WORKSPACE_NAME) return name;
  if (workspace.instagramUsername) return `@${workspace.instagramUsername}`;
  return workspace.ownerEmail || DEFAULT_WORKSPACE_NAME;
}

/** Whether someone typed a workspace's label to confirm. Capitals and extra spaces do not matter. */
export function isWorkspaceLabel(typed: string, label: string): boolean {
  const plain = (text: string) => text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  return plain(typed) === plain(label);
}

export function newWorkspaceSlug(workspaceId: string): string {
  return `linkar-${workspaceId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)}`;
}
