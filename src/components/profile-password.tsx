import { KeyRound } from "lucide-react";
import { Skeleton } from "./skeleton";

const LINK_FORM = "profile-password-link";

/** The password card of the profile page. `hasPassword` is null until that is known. */
export function ProfilePassword({ hasPassword, authenticator }: { hasPassword: boolean | null; authenticator: boolean }) {
  return (
    <section className="settings-group" aria-label="Password">
      <div className="settings-group-head">
        <span className="settings-group-icon"><KeyRound size={18} /></span>
        <div className="settings-group-copy">
          <h3>Password</h3>
          <p>
            {hasPassword === false
              ? "You sign in with Google or Facebook, so this account has no password yet."
              : "Use at least 12 characters. Changing it signs out your other devices within an hour and ends the keys you made for Claude."}
          </p>
        </div>
      </div>
      <form id={LINK_FORM} action="/api/account" method="post"><input type="hidden" name="action" value="password-link" /></form>
      {hasPassword === null ? (
        <div className="settings-row profile-password-fields" aria-hidden>
          <Skeleton style={{ height: 62 }} />
          <Skeleton style={{ height: 62 }} />
        </div>
      ) : hasPassword ? (
        <form action="/api/account" method="post" className="profile-password-form">
          <input type="hidden" name="action" value="change-password" />
          <div className="settings-row profile-password-fields">
            <label className="field">
              <span>Current password</span>
              <input name="currentPassword" type="password" autoComplete="current-password" required />
            </label>
            <label className="field">
              <span>New password</span>
              <input name="newPassword" type="password" autoComplete="new-password" minLength={12} required />
            </label>
            {authenticator ? (
              <label className="field">
                <span>Authenticator code</span>
                <input name="code" type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required />
              </label>
            ) : null}
          </div>
          <div className="settings-group-foot">
            <button className="text-link" type="submit" form={LINK_FORM}>Forgot it? Email me a link</button>
            <button className="button button-primary button-small" type="submit">
              Update password
            </button>
          </div>
        </form>
      ) : (
        <div className="settings-row settings-row-split">
          <span className="settings-row-copy">
            <strong>Set a password</strong>
            <small>We email you a link to choose one. You can then sign in either way.</small>
          </span>
          <button className="button button-secondary button-small" type="submit" form={LINK_FORM}>Email me a link</button>
        </div>
      )}
    </section>
  );
}
