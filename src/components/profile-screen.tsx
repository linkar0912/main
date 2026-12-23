"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import {
  BadgeCheck,
  ChevronRight,
  CircleHelp,
  ExternalLink,
  Link2,
  LogOut,
  ShieldCheck,
  UserRound,
  Users,
} from "lucide-react";
import { useAccountIdentity } from "./app-shell";
import { InlineConfirm } from "./inline-confirm";
import { Skeleton } from "./skeleton";
import { PageHeader } from "./page-header";
import { ProfilePassword } from "./profile-password";
import { SocialAvatar } from "./social-avatar";
import { isMarketingPath } from "@/src/lib/site-routing";
import type { ConnectionStatus, MemberRole } from "@/src/lib/repository";
import { formatDate } from "@/src/lib/format-date";
import { friendlyFirstName } from "@/src/lib/display-name";
import { PASSWORD_ERRORS, messageFor } from "@/src/lib/auth/page-params";
import {
  getAccountProfile,
  getFacebookPages,
  getInstagramConnections,
  type AccountProfile,
  type FacebookPageSummary,
} from "@/src/lib/client/workspace-data";

type Connection = {
  id: string;
  igUserId: string;
  username: string;
  status: ConnectionStatus;
  connectedAt: string;
  profilePictureUrl?: string | null;
};

/**
 * Every field is optional: the route renders `<ProfileScreen />` with no props
 * so /profile stays a static client page (instant shell, exactly like
 * /automations) instead of a force-dynamic server page that blocks the whole
 * navigation on a Supabase getUser() round trip. Passing props still works and
 * short-circuits the client fetch, which keeps the component testable and
 * leaves the door open for a server-rendered caller.
 */
type ProfileScreenProps = {
  email?: string;
  memberSince?: string | null;
  emailVerified?: boolean;
  role?: MemberRole;
};

/** One letter from the friendly name; a person glyph stands in otherwise. */
function initialsOf(email: string): string {
  return friendlyFirstName(email)?.charAt(0).toUpperCase() ?? "";
}

/** "Tejastelkar" for tejastelkar9@..., never the raw handle with its digits. */
function displayNameFromEmail(email: string): string {
  return friendlyFirstName(email) ?? "Your account";
}

function roleLabel(role: MemberRole): string {
  return role.charAt(0) + role.slice(1).toLowerCase();
}

function planLabel(plan: string): string {
  return plan.charAt(0).toUpperCase() + plan.slice(1);
}

const SAVED_MESSAGES: Record<string, string> = {
  password: "Password updated. Your other devices are signed out within an hour.",
  "password-link": "We sent you a link to choose a password. Check your inbox and your spam folder.",
  "verification-sent": "Verification email sent. Check your inbox and your spam folder.",
  "already-verified": "Your email is already verified.",
};
/** These say what to do next, so they stay until the page changes. */
const SAVED_TO_ACT_ON = ["password-link", "verification-sent"];

const ACCOUNT_ERRORS: Record<string, string> = {
  ...PASSWORD_ERRORS,
  current: "That current password is incorrect.",
  same: "Your new password must be different from your current one.",
  code: "Enter the current six-digit code from your authenticator app. Your password was not changed.",
  locked: "Too many tries. Wait fifteen minutes, then try again.",
  busy: "Too many tries from your network just now. Try again in a minute.",
  unavailable: "We could not reach the sign-in service, so your password was not changed. Try again in a minute.",
  failed: "Your password could not be changed. Try again, or write to support.",
  "email-locked": "Too many emails requested. Try again in an hour.",
  "email-unavailable": "We could not send the email just now. Try again in a minute.",
  "logout-all": "We could not sign out your devices just now, and nothing has changed. Try again in a minute.",
  unknown: "That action is not available.",
};

export function ProfileScreen(props: ProfileScreenProps = {}) {
  return (
    <>
      <ProfileBody {...props} />
    </>
  );
}

function ProfileBody({
  email: emailProp,
  memberSince: memberSinceProp,
  emailVerified: emailVerifiedProp,
  role: roleProp,
}: ProfileScreenProps) {
  // The sidebar already fetched email/role/plan for its own chip; reading them
  // from that shared context means the profile header paints without waiting
  // for a second round trip of its own.
  const identity = useAccountIdentity();
  // null while it is loading.
  const [account, setAccount] = useState<AccountProfile | "failed" | null>(null);
  const [connections, setConnections] = useState<Connection[] | "failed" | null>(null);
  const [facebookPages, setFacebookPages] = useState<FacebookPageSummary[] | "failed" | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  // The redirect from /api/account carries feedback in the query string.
  // useSearchParams (rather than reading window.location during render) is
  // Next's own hydration-safe way to read it - server and client agree on
  // the value from the first render, no reconciliation needed.
  const searchParams = useSearchParams();
  const saved = searchParams.get("accountSaved") ?? "";
  const savedMessage = dismissed ? "" : messageFor(SAVED_MESSAGES, saved);
  const errorCode = searchParams.get("accountError") ?? "";
  const accountError = messageFor(ACCOUNT_ERRORS, errorCode);

  // Auto-dismiss the success banner after a short pause.
  useEffect(() => {
    if (!savedMessage || SAVED_TO_ACT_ON.includes(saved)) return;
    const timer = setTimeout(() => setDismissed(true), 4000);
    return () => clearTimeout(timer);
  }, [saved, savedMessage]);

  // memberSince and emailVerified are the only two facts the shell bootstrap
  // doesn't already carry, so they - and nothing else - wait on /api/account.
  const serverSupplied = emailProp !== undefined;
  const loadAccount = useCallback(() => getAccountProfile().then(setAccount, () => setAccount("failed")), []);
  const loadChannels = useCallback(() => Promise.all([
    getInstagramConnections().then(setConnections, () => setConnections("failed")),
    getFacebookPages().then(setFacebookPages, () => setFacebookPages("failed")),
  ]), []);
  useEffect(() => {
    if (!serverSupplied) void loadAccount();
  }, [serverSupplied, loadAccount]);
  useEffect(() => {
    void loadChannels();
  }, [loadChannels]);

  const accountFailed = account === "failed";
  const loaded = accountFailed ? null : account;
  const email = emailProp ?? loaded?.email ?? identity.email;
  const role: MemberRole | null = roleProp ?? loaded?.role ?? (identity.role || null);
  const memberSince = serverSupplied ? memberSinceProp ?? null : loaded?.memberSince ?? null;
  // null means "not known yet" - claiming Unverified (and offering the resend
  // form) before the answer arrives would be wrong for a verified account.
  const emailVerified: boolean | null = emailVerifiedProp ?? loaded?.emailVerified ?? null;
  // The shell's plan is "free" until its own request answers, with the email.
  const plan = loaded?.planName ?? (identity.email ? planLabel(identity.plan) : null);
  // Of what is not known yet: on its way, or not coming.
  const unknown = (width: number) => (accountFailed ? "Not loaded" : <Skeleton style={{ height: 15, width }} />);

  // Every connected account is listed; the first Instagram account with a
  // photo stands in as the profile picture.
  const instagram = Array.isArray(connections) ? connections : [];
  const pages = Array.isArray(facebookPages) ? facebookPages : [];
  const hasChannel = instagram.length > 0 || pages.length > 0;
  const channelsLoading = connections === null || facebookPages === null;
  const channelsFailed = connections === "failed" || facebookPages === "failed";
  const avatar = instagram.find((connection) => connection.profilePictureUrl)?.profilePictureUrl ?? undefined;

  function channelStatusLabel(status: ConnectionStatus): string {
    return status === "CONNECTED" ? "Connected" : status === "EXPIRED" ? "Token expired" : "Disconnected";
  }

  return (
    <div className="page-wrap profile-wrap ws-page">
      <PageHeader
        title="My profile"
        description="Your account details, password and connected channels."
      />

      {savedMessage && (
        <div className="notice-banner notice-success" role="status">
          <BadgeCheck size={17} />
          <p>{savedMessage}</p>
        </div>
      )}
      {accountError && (
        <div className="notice-banner notice-warning" role="alert">
          <p>{accountError}</p>
        </div>
      )}
      {accountFailed ? (
        <p className="form-error" role="alert">
          Some of your details could not be loaded. <button className="text-link" type="button" onClick={() => { setAccount(null); void loadAccount(); }}>Try again</button>
        </p>
      ) : null}

      <section className="settings-group profile-identity" aria-label="Profile identity">
        <div className="profile-identity-top">
          {avatar ? (
            // eslint-disable-next-line @next/next/no-img-element -- Meta CDN avatar; next/image adds no value for one remote photo.
            <img className="avatar profile-avatar is-photo" src={avatar} alt="" />
          ) : email || accountFailed ? (
            <span className="avatar profile-avatar" aria-hidden>{initialsOf(email) || <UserRound size={22} strokeWidth={1.8} />}</span>
          ) : (
            <Skeleton className="profile-avatar" style={{ borderRadius: "50%" }} />
          )}
          <div className="profile-identity-name">
            {email ? (
              <>
                <h2>{displayNameFromEmail(email)}</h2>
                <small>{email}</small>
              </>
            ) : accountFailed ? <h2>Your account</h2> : (
              <>
                <Skeleton style={{ height: 22, marginBottom: 6, width: 180 }} />
                <Skeleton style={{ height: 13, width: 220 }} />
              </>
            )}
          </div>
          {plan ? <span className="plan-tag profile-plan-tag">{plan}</span> : null}
        </div>
        <dl className="profile-facts">
          <div>
            <dt>Workspace role</dt>
            <dd data-tone={role ? "accent" : undefined}>{role ? roleLabel(role) : unknown(62)}</dd>
          </div>
          <div>
            <dt>Current plan</dt>
            <dd>{plan ?? unknown(62)}</dd>
          </div>
          <div>
            <dt>Joined</dt>
            <dd>{memberSince ? formatDate(memberSince) : unknown(92)}</dd>
          </div>
          <div>
            <dt>Email status</dt>
            <dd data-tone={emailVerified === null ? undefined : emailVerified ? "ok" : "warn"}>
              {emailVerified === null ? unknown(70) : emailVerified ? <><BadgeCheck size={14} /> Verified</> : "Unverified"}
            </dd>
          </div>
        </dl>
        {emailVerified === false && (
          <form action="/api/account" method="post" className="settings-row settings-row-split profile-verify-row">
            <input type="hidden" name="action" value="resend-verification" />
            <span className="settings-row-copy">
              <strong>Confirm your email</strong>
              <small>Keep full access to your workspace by verifying {email}.</small>
            </span>
            <button className="button button-secondary button-small" type="submit">Resend email</button>
          </form>
        )}
      </section>

      <div className="profile-columns">
        <section className="profile-column" aria-label="Account actions">
          <ProfilePassword
            // Without an answer, the form is right for almost everyone.
            hasPassword={loaded ? loaded.hasPassword !== false : serverSupplied || accountFailed ? true : null}
            authenticator={Boolean(loaded?.authenticator) || errorCode === "code"}
          />

          <section className="settings-group" aria-label="Sessions">
            <div className="settings-group-head">
              <span className="settings-group-icon"><ShieldCheck size={18} /></span>
              <div className="settings-group-copy">
                <h3>Sessions</h3>
                <p>Control where you are signed in.</p>
              </div>
            </div>
            <form action="/api/account" method="post" className="settings-row settings-row-split">
              <input type="hidden" name="action" value="logout-all" />
              <span className="settings-row-copy">
                <strong>Sign out everywhere</strong>
                <small>Ends every session on all your devices, including this one.</small>
              </span>
              <button className="button button-secondary button-small" type="button" aria-expanded={confirmingSignOut} onClick={() => setConfirmingSignOut(true)}>
                <LogOut size={14} aria-hidden /> Sign out all
              </button>
              {confirmingSignOut ? (
                <InlineConfirm
                  label="Confirm signing out everywhere"
                  message="Sign out on every device, including this one? You will have to sign in again, and the keys you made for Claude end too."
                  confirmLabel="Sign out everywhere"
                  confirmType="submit"
                  onCancel={() => setConfirmingSignOut(false)}
                />
              ) : null}
            </form>
          </section>
        </section>

        <aside className="profile-column" aria-label="Profile supporting information">
          <section className="settings-group profile-channels" aria-labelledby="profile-channels-title">
            <div className="settings-group-head">
              <span className="settings-group-icon"><Link2 size={18} /></span>
              <div className="settings-group-copy">
                <h3 id="profile-channels-title">Connected channels</h3>
                <p>{hasChannel || channelsLoading || channelsFailed ? "Accounts replying on your behalf." : "Nothing connected yet."}</p>
              </div>
            </div>
            <ul className="settings-rows">
              {connections === null ? <ChannelLoading /> : connections === "failed" ? null : connections.length > 0 ? connections.map((connection) => (
                <li className="settings-row profile-channel-row" key={connection.id}>
                  <SocialAvatar channel="instagram" name={`@${connection.username}`} src={connection.profilePictureUrl ?? undefined} />
                  <span className="settings-row-copy">
                    <strong>@{connection.username}</strong>
                    <small className="connection-status" role="status" aria-label={`Instagram ${connection.status.toLowerCase()}`}>
                      <span className={`signal-dot status-dot-${connection.status.toLowerCase()}`} />
                      Instagram, {channelStatusLabel(connection.status).toLowerCase()} since {formatDate(connection.connectedAt)}
                    </small>
                  </span>
                </li>
              )) : (
                <li className="settings-row profile-channel-row">
                  <span className="settings-row-copy"><strong>Instagram</strong><small>No Instagram account connected yet.</small></span>
                </li>
              )}
              {facebookPages === null ? <ChannelLoading /> : facebookPages === "failed" ? null : facebookPages.length > 0 ? facebookPages.map((facebookPage) => (
                <li className="settings-row profile-channel-row" key={facebookPage.id}>
                  <SocialAvatar channel="facebook" name={facebookPage.pageName} src={facebookPage.avatarUrl} />
                  <span className="settings-row-copy">
                    <strong>{facebookPage.pageName}</strong>
                    <small className="connection-status" role="status" aria-label={`Facebook ${facebookPage.status.toLowerCase()}`}>
                      <span className={`signal-dot status-dot-${facebookPage.status.toLowerCase()}`} />
                      Facebook Page, {channelStatusLabel(facebookPage.status).toLowerCase()}
                    </small>
                  </span>
                </li>
              )) : (
                <li className="settings-row profile-channel-row">
                  <span className="settings-row-copy"><strong>Facebook</strong><small>No Facebook Page connected yet.</small></span>
                </li>
              )}
              {channelsFailed ? (
                <li className="settings-row">
                  <p className="form-error" role="alert">
                    {connections === facebookPages ? "Your channels" : connections === "failed" ? "Your Instagram accounts" : "Your Facebook Pages"} could not be loaded.{" "}
                    <button
                      className="text-link"
                      type="button"
                      onClick={() => {
                        setConnections((now) => (now === "failed" ? null : now));
                        setFacebookPages((now) => (now === "failed" ? null : now));
                        void loadChannels();
                      }}
                    >
                      Try again
                    </button>
                  </p>
                </li>
              ) : null}
            </ul>
            <div className="settings-group-foot">
              <span />
              <Link className={`button ${hasChannel || channelsLoading || channelsFailed ? "button-secondary" : "button-primary"} button-small`} href="/settings">
                {hasChannel || channelsLoading || channelsFailed ? "Manage channels" : "Connect a channel"}
              </Link>
            </div>
          </section>

          <section className="settings-group" aria-label="Workspace links">
            <ul className="settings-rows settings-link-list">
              {[
                ["/settings?section=team", "Team & invitations", Users],
                ["/help", "Help centre", CircleHelp],
                ["/privacy", "Privacy policy", ExternalLink],
                ["/data-deletion", "Data deletion", ExternalLink],
              ].map(([href, label, Icon]) => {
                const LinkIcon = Icon as typeof Users;
                const content = (
                  <>
                    <span className="settings-row-copy"><strong><LinkIcon size={15} /> {label as string}</strong></span>
                    <ChevronRight size={16} />
                  </>
                );
                return (
                  <li key={label as string}>
                    {/* The policy pages live on the marketing host: a plain link,
                        so nothing is prefetched or fetched across origins. */}
                    {isMarketingPath(href as string) ? (
                      <a className="settings-row settings-link-row" href={href as string}>{content}</a>
                    ) : (
                      <Link className="settings-row settings-link-row" href={href as string}>{content}</Link>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        </aside>
      </div>
    </div>
  );
}

function ChannelLoading() {
  return (
    <li className="settings-row profile-channel-row" aria-hidden>
      <Skeleton style={{ borderRadius: "50%", height: 38, width: 38 }} />
      <span className="settings-row-copy">
        <Skeleton style={{ height: 15, marginBottom: 6, width: 120 }} />
        <Skeleton style={{ height: 13, width: 170 }} />
      </span>
    </li>
  );
}
