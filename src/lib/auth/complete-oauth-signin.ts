import { createId } from "@/src/lib/id";
import type { AutomationRepository, InvitationRecord } from "@/src/lib/repository";
import { findInvitation, resolveInvitation } from "@/src/lib/auth/invitations";
import { SeatLimitError } from "@/src/lib/auth/membership";
import { teamSeatLimit } from "@/src/lib/auth/seat-limit";

type CompleteOAuthSignInParams = {
  email: string;
  userId: string;
  /** The invitation this sign-in was opened with; "" for none. */
  inviteRaw: string;
  /**
   * One kept in the account since its sign-up (pendingInviteFromUser). It only
   * counts for a first sign-in, and the person is asked before they join:
   * nothing says that they are the one who signed up with it.
   */
  pendingInvite?: string;
  /** Ask before joining with `inviteRaw` too, for the same reason. */
  askBeforeJoining?: boolean;
  /**
   * For the OAuth callbacks: turns away a brand-new account that arrived with
   * an invite that does not resolve for its email (sent to another address,
   * expired, revoked or already used). That is what happens when an invited
   * teammate signs in with a personal Google or Facebook account, and they
   * can then pick the right one.
   */
  refuseInvalidInvite?: boolean;
  repository: Pick<
    AutomationRepository,
    "findWorkspaceIdByMemberEmail" | "findWorkspaceIdByMemberUserId" | "listWorkspaceMembershipsByUserId" | "bindMemberUserId" |
    "findInvitationByTokenHash" | "getWorkspaceStatus" | "startWorkspace" | "acceptInvitation"
  >;
};

export type OAuthSignInResult =
  | { status: "signed-in"; workspaceId: string }
  /**
   * Signed in, but the invitation needs a decision or an explanation first,
   * which the workspaces page gives. Nothing was accepted or created.
   */
  | { status: "invite-waiting"; inviteRaw: string }
  | { status: "invite-invalid" };

/** The workspace this account is in already, if any. */
async function existingWorkspace({ email, userId, repository }: CompleteOAuthSignInParams): Promise<string | null> {
  const stableWorkspaceId = await repository.findWorkspaceIdByMemberUserId(userId);
  if (stableWorkspaceId) return stableWorkspaceId;
  const workspaceId = await repository.findWorkspaceIdByMemberEmail(email.toLowerCase());
  if (workspaceId) await repository.bindMemberUserId(workspaceId, email.toLowerCase(), userId);
  return workspaceId;
}

async function accept(invitation: InvitationRecord, { userId, repository }: CompleteOAuthSignInParams): Promise<string | null> {
  try {
    const accepted = await repository.acceptInvitation(
      invitation.id,
      new Date().toISOString(),
      userId,
      await teamSeatLimit(invitation.workspaceId),
    );
    // Null when a second request of the same sign-in got there first.
    return accepted?.workspaceId ?? await repository.findWorkspaceIdByMemberUserId(userId);
  } catch (error) {
    if (error instanceof SeatLimitError) return null;
    throw error;
  }
}

/**
 * Shared by every sign-in path once the email is verified. A returning person
 * just signs in. A first sign-in joins the team whose invitation the person
 * opened, or gets a workspace of its own. An invitation is never ignored
 * without a word: when it cannot simply be accepted (the person already has a
 * workspace, it has expired, or they have not opened it themselves) the caller
 * sends them to the workspaces page, before anything is created.
 */
export async function completeOAuthSignInResult(params: CompleteOAuthSignInParams): Promise<OAuthSignInResult> {
  const { userId, inviteRaw, repository } = params;
  const email = params.email.toLowerCase();
  const workspaceId = await existingWorkspace(params);
  if (workspaceId) {
    if (!inviteRaw) return { status: "signed-in", workspaceId };
    // Opening the link of an invitation they have used before is just a sign-in.
    const invitation = await findInvitation(inviteRaw, repository);
    const joined = invitation?.acceptedAt
      && (await repository.listWorkspaceMembershipsByUserId(userId)).some((seat) => seat.workspaceId === invitation.workspaceId);
    return joined ? { status: "signed-in", workspaceId } : { status: "invite-waiting", inviteRaw };
  }

  const invite = inviteRaw || params.pendingInvite || "";
  if (invite && (!inviteRaw || params.askBeforeJoining)) return { status: "invite-waiting", inviteRaw: invite };
  const resolution = await resolveInvitation({ inviteRaw: invite, email, repository });
  if (resolution.status === "none") {
    const started = await repository.startWorkspace({ workspaceId: createId("workspace"), email, userId, unless: "member" });
    return { status: "signed-in", workspaceId: started.workspaceId };
  }
  if (resolution.status === "valid") {
    const joinedId = await accept(resolution.invitation, params);
    if (joinedId) return { status: "signed-in", workspaceId: joinedId };
  } else if (params.refuseInvalidInvite) return { status: "invite-invalid" };
  return { status: "invite-waiting", inviteRaw: invite };
}
