import { findInvitation } from "@/src/lib/auth/invitations";
import type { WorkspaceAccessRecord } from "@/src/lib/auth/membership";
import type { AutomationRepository, MemberRole } from "@/src/lib/repository";

/** What a signed-in person can do with an invitation link they opened. */
export type InvitationView =
  | { state: "open"; label: string; role: MemberRole; invitedBy: string | null }
  | { state: "joined"; label: string }
  | { state: "expired"; label: string }
  /** Nothing more is said about it: the link may have been passed on. */
  | { state: "other-email" }
  /** Unknown, withdrawn, used, replaced by a newer one, or its workspace is not open. */
  | { state: "unusable" };

export async function viewInvitation({ inviteRaw, email, workspaces, repository, now = new Date() }: {
  inviteRaw: string;
  email: string;
  /** The person's own (listWorkspaceAccess). */
  workspaces: readonly WorkspaceAccessRecord[];
  repository: Pick<AutomationRepository, "findInvitationByTokenHash" | "getWorkspaceStatus" | "getWorkspaceLabel" | "listMembers">;
  now?: Date;
}): Promise<InvitationView> {
  const invitation = await findInvitation(inviteRaw, repository);
  if (!invitation) return { state: "unusable" };
  if (invitation.email.toLowerCase() !== email.trim().toLowerCase()) return { state: "other-email" };
  const joined = workspaces.find(({ workspaceId }) => workspaceId === invitation.workspaceId);
  if (joined) return { state: "joined", label: joined.label };
  if (invitation.acceptedAt || invitation.revokedAt || await repository.getWorkspaceStatus(invitation.workspaceId) !== "ACTIVE") {
    return { state: "unusable" };
  }
  const [label, members] = await Promise.all([
    repository.getWorkspaceLabel(invitation.workspaceId),
    repository.listMembers(invitation.workspaceId),
  ]);
  if (!label) return { state: "unusable" };
  if (invitation.expiresAt <= now.toISOString()) return { state: "expired", label };
  return {
    state: "open",
    label,
    role: invitation.role,
    invitedBy: members.find(({ userId }) => userId === invitation.invitedByUserId)?.email ?? null,
  };
}
