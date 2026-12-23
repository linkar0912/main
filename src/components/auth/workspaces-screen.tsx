import { MarketingFooter } from "@/src/components/marketing/marketing-footer";
import { MarketingHeader } from "@/src/components/marketing/marketing-header";
import { ClearOnboardingFlags } from "@/src/components/auth/clear-onboarding-flags";
import { SubmitButton } from "@/src/components/auth/submit-button";
import type { AccessDenial } from "@/src/lib/auth/application-access";
import type { InvitationView } from "@/src/lib/auth/invitation-view";
import type { WorkspaceAccessRecord } from "@/src/lib/auth/membership";
import { messageFor } from "@/src/lib/auth/page-params";
import { getServerEnv } from "@/src/lib/env";
import { formatDateParts } from "@/src/lib/format-date";

const ROLE = { OWNER: "Owner", ADMIN: "Admin", MEMBER: "Member" } as const;

const ERRORS: Record<string, string> = {
  disconnecting: "Its accounts are still being disconnected from Instagram and Facebook. Try again in a minute.",
  full: "This team has no free place right now. Ask its owner to make room, then try again.",
  locked: "You have started several workspaces today. Try again tomorrow.",
  "not-reopened": "This workspace can no longer be reopened, because its data is being deleted.",
  unavailable: "That did not work just now. Try again in a minute.",
};

export type WorkspacesScreenProps = {
  email: string;
  /** Why the app is closed to them; absent when it is open. */
  denied?: Exclude<AccessDenial, "session-ended">;
  workspaces: readonly WorkspaceAccessRecord[];
  invitation?: InvitationView | null;
  inviteRaw?: string;
  /** Where to go once a workspace is open. */
  next: string;
  error?: string;
};

function Page({ children }: Readonly<{ children: React.ReactNode }>) {
  // Served from the app host; see the note on the other auth screens.
  const { publicSiteUrl } = getServerEnv();
  return (
    <div data-header-tone="light">
      {/* The workspace opened next must not inherit the last one's onboarding flags. */}
      <ClearOnboardingFlags />
      <MarketingHeader siteOrigin={publicSiteUrl} />
      <main className="auth-page-section" data-auth-tone="editorial">
        <div className="auth-page-frame">{children}</div>
      </main>
      <MarketingFooter siteOrigin={publicSiteUrl} />
    </div>
  );
}

/** Shown when it could not be checked who is signed in, or what they may open. */
export function WorkspacesUnavailable({ retry }: { retry: string }) {
  return (
    <Page>
      <h1>We could not load your workspaces</h1>
      <p className="auth-page-lede">This is a brief problem on our side, and you have not been signed out. Try again in a few seconds.</p>
      <a className="button button-primary auth-page-action" href={retry}>Try again</a>
    </Page>
  );
}

function Support() {
  const { supportEmail } = getServerEnv();
  return <a href={`mailto:${supportEmail}`}>{supportEmail}</a>;
}

/** The last line of the page. An invitation for someone else's address goes along to the sign-in page. */
function SignedInAs({ email, invite }: { email: string; invite?: string }) {
  return (
    <form className="workspace-signed-in" action="/api/auth/logout" method="post">
      {invite ? <input type="hidden" name="invite" value={invite} /> : null}
      <p className="auth-page-hint">Signed in as {email}</p>
      <SubmitButton className="button button-secondary" pendingLabel="Signing out...">
        {invite ? "Sign in with another account" : "Sign out"}
      </SubmitButton>
    </form>
  );
}

/** The day the data of a workspace goes that its owner closed; null for any other, and once that day has come. */
function deletedOn({ closedAt, deletionScheduledAt }: WorkspaceAccessRecord): string | null {
  return closedAt && deletionScheduledAt && Date.parse(deletionScheduledAt) > Date.now()
    ? formatDateParts(deletionScheduledAt, { day: "numeric", month: "long", timeZone: "Asia/Kolkata" })
    : null;
}

function describe(workspace: WorkspaceAccessRecord): string {
  if (workspace.status === "SUSPENDED") return `${ROLE[workspace.role]} · Suspended`;
  if (workspace.status === "ACTIVE") return ROLE[workspace.role];
  const day = deletedOn(workspace);
  return `${ROLE[workspace.role]} · ${day ? `Closed, deleted on ${day}` : "Being deleted"}`;
}

function closedLede(workspaces: readonly WorkspaceAccessRecord[]): React.ReactNode {
  const closed = workspaces.filter(deletedOn);
  const own = closed.find(({ role }) => role === "OWNER");
  if (own) return `Its automations have stopped, and its data is deleted on ${deletedOn(own)}. Until then you can reopen it and connect your accounts again. A paid plan runs to the end of the time you paid for and does not renew by itself.`;
  if (closed[0]) return `Its owner closed it, and its data is deleted on ${deletedOn(closed[0])}. Until then only the owner can reopen it.`;
  return <>Its automations have stopped and its data is being deleted. If this is a mistake, write to <Support /> right away.</>;
}

function heading({ denied, workspaces }: Pick<WorkspacesScreenProps, "denied" | "workspaces">): { title: string; lede: React.ReactNode } {
  if (workspaces.some(({ status }) => status === "ACTIVE")) {
    return { title: "Your workspaces", lede: "Open the one you want to work in. You can switch at any time from the account menu." };
  }
  switch (denied) {
    case "workspace-suspended":
      return { title: "Your workspace is suspended", lede: <>Its automations are paused and nobody in the team can open it. Nothing has been deleted. Write to <Support /> to sort it out.</> };
    case "workspace-closing":
      return { title: "Your workspace is closed", lede: closedLede(workspaces) };
    case "other-account":
      return { title: "We could not open your workspace", lede: <>Your place in it belongs to an earlier sign-in with the same email address. Write to <Support /> and we will connect the two.</> };
    default:
      return { title: "You are not in a workspace", lede: "If you were removed from a team by mistake, ask for a new invitation link. You can also start a workspace of your own." };
  }
}

function Invitation({ invitation, inviteRaw, next, hasWorkspace }: { invitation: InvitationView; inviteRaw: string; next: string; hasWorkspace: boolean }) {
  if (invitation.state !== "open") return null;
  return (
    <>
      <h1 className="workspace-title">Join {invitation.label}</h1>
      <p className="auth-page-lede">
        {invitation.invitedBy ?? "Your team"} invited you to work in this workspace as {invitation.role === "ADMIN" ? "an admin" : "a member"}.
        {hasWorkspace ? " Your own workspace stays as it is, and you can switch between them at any time." : ""}
      </p>
      <form className="login-form" action="/api/team/invitations/accept" method="post">
        <input type="hidden" name="invite" value={inviteRaw} />
        <input type="hidden" name="next" value={next} />
        <SubmitButton pendingLabel="Joining...">Join workspace</SubmitButton>
      </form>
    </>
  );
}

/** What an invitation link that cannot be accepted leads to. */
function invitationNote(invitation: InvitationView): string | null {
  switch (invitation.state) {
    case "joined": return `You are already in ${invitation.label}. Open it below.`;
    case "expired": return `Your invitation to ${invitation.label} has expired. Ask your team for a new link.`;
    case "other-email": return "This invitation was sent to a different email address. Sign in with that address to accept it.";
    case "unusable": return "This invitation link no longer works. Ask your team for a new one.";
    default: return null;
  }
}

/**
 * For anyone signed in: choosing between workspaces, accepting an invitation,
 * and saying plainly why the app is closed to someone whose sign-in is fine.
 */
export function WorkspacesScreen({ email, denied, workspaces, invitation, inviteRaw = "", next, error }: WorkspacesScreenProps) {
  if (denied === "person-suspended") {
    return (
      <Page>
        <h1>Your account is suspended</h1>
        <p className="auth-page-lede">You cannot use Linkar with this account right now. If you think this is a mistake, write to <Support />.</p>
        <SignedInAs email={email} />
      </Page>
    );
  }

  const invited = invitation?.state === "open";
  const note = invitation ? invitationNote(invitation) : null;
  const { title, lede } = heading({ denied, workspaces });
  const ownsOne = workspaces.some(({ role, status }) => role === "OWNER" && status !== "DELETION_PENDING");
  const problem = messageFor(ERRORS, error ?? "");

  return (
    <Page>
      {problem ? <p className="form-error" role="alert">{problem}</p> : null}
      {invited ? (
        <Invitation invitation={invitation} inviteRaw={inviteRaw} next={next} hasWorkspace={workspaces.length > 0} />
      ) : (
        <>
          <h1 className="workspace-title">{title}</h1>
          {note ? <p role="status">{note}</p> : null}
          <p className="auth-page-lede">{lede}</p>
        </>
      )}
      {workspaces.length > 0 ? (
        <>
          {invited ? <p className="auth-page-divider"><span>or open</span></p> : null}
          <ul className="workspace-list">
            {workspaces.map((workspace) => (
              <li key={workspace.workspaceId}>
                <span className="workspace-list-name">
                  <strong>{workspace.label}</strong>
                  <small>{describe(workspace)}</small>
                </span>
                {workspace.status === "ACTIVE" ? (
                  <form action="/api/workspace/choice" method="post">
                    <input type="hidden" name="workspaceId" value={workspace.workspaceId} />
                    <input type="hidden" name="next" value={next} />
                    <SubmitButton className="button button-secondary" pendingLabel="Opening...">Open</SubmitButton>
                  </form>
                ) : workspace.role === "OWNER" && deletedOn(workspace) ? (
                  <form action="/api/workspace/reopen" method="post">
                    <input type="hidden" name="workspaceId" value={workspace.workspaceId} />
                    <SubmitButton className="button button-secondary" pendingLabel="Reopening...">Reopen</SubmitButton>
                  </form>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {ownsOne ? null : (
        <form className="login-form" action="/api/workspace/start" method="post">
          <SubmitButton className={invited || workspaces.length > 0 ? "button button-secondary" : "button button-primary"} pendingLabel="Starting...">
            Start your own workspace
          </SubmitButton>
        </form>
      )}
      <SignedInAs email={email} invite={invitation?.state === "other-email" ? inviteRaw : undefined} />
      {/* A full load, so the app opens what this browser has open by now. */}
      {denied ? null : <p className="auth-page-foot"><a href={next}>Back to Linkar</a></p>}
    </Page>
  );
}
