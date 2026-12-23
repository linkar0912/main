import type { Metadata } from "next";
import Link from "next/link";
import { MarketingHeader } from "@/src/components/marketing/marketing-header";
import { MarketingFooter } from "@/src/components/marketing/marketing-footer";
import { SubmitButton } from "@/src/components/auth/submit-button";
import { sanitizeInvite } from "@/src/lib/auth/auth-redirect";
import { parseEmailOtpType } from "@/src/lib/auth/email-otp";
import { messageFor, queryText, type QueryValue } from "@/src/lib/auth/page-params";
import { safeNextPath } from "@/src/lib/auth/session";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { getServerEnv } from "@/src/lib/env";
import { OWNER_SECURITY_PATH } from "@/src/lib/site-routing";
import { parsePlanIntent } from "@/src/lib/billing/plan-intent";

// Reads the deployment's publicSiteUrl at request time; see /login.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: `Confirm · ${PRODUCT_NAME}`,
  robots: { index: false, follow: false },
  // The token is in this page's URL; never send it onward as a Referer.
  referrer: "no-referrer",
};

type ConfirmPageProps = {
  searchParams: Promise<Partial<Record<"token_hash" | "type" | "next" | "invite" | "plan" | "interval" | "error", QueryValue>>>;
};

// The link itself was not looked at, so it still works.
const ERRORS: Record<string, string> = {
  unavailable: "We could not check your link just now. It still works: try again in a minute.",
  locked: "Too many links were opened from your network. Your link still works: try again in ten minutes.",
};

/**
 * Landing page for every Supabase auth email link (signup confirmation,
 * password recovery, admin invites). It used to verify the token on GET,
 * which let mail-security scanners that pre-fetch links burn the one-time
 * token before the person clicked, and let a third-party page log a victim
 * into an attacker's account by embedding a confirmation link. Verification
 * now happens only when the person presses Continue (a same-origin POST to
 * /api/auth/confirm).
 */
export default async function ConfirmPage({ searchParams }: ConfirmPageProps) {
  const { publicSiteUrl } = getServerEnv();
  const params = await searchParams;
  const token = queryText(params.token_hash);
  const tokenHash = token.length <= 512 ? token : "";
  const type = parseEmailOtpType(queryText(params.type));
  const next = safeNextPath(queryText(params.next));
  const invite = sanitizeInvite(queryText(params.invite));
  const recovery = type === "recovery";
  // Asked for in the owner console, before the first authenticator is added.
  const ownerProof = recovery && next === OWNER_SECURITY_PATH;
  // The plan picked on /pricing, for a link opened in another browser.
  const planIntent = type === "signup" && !invite ? parsePlanIntent(queryText(params.plan), queryText(params.interval)) : null;
  const error = messageFor(ERRORS, queryText(params.error));

  return (
    <div data-header-tone="light">
      <MarketingHeader siteOrigin={publicSiteUrl} />
      <main className="auth-page-section" data-auth-tone="editorial">
        <div className="auth-page-frame">
          {tokenHash && type ? (
            <>
              <h1>{ownerProof ? "Confirm it’s you" : recovery ? "Reset your password" : "Confirm your email"}</h1>
              <p className="auth-page-lede">
                {ownerProof
                  ? "Continue to set up your authenticator app. Your password stays as it is."
                  : recovery
                    ? "Continue to choose a new password for your account."
                    : `Continue to confirm your email address and open ${PRODUCT_NAME}.`}
              </p>
              {error ? <p className="form-error" role="alert">{error}</p> : null}
              <form method="post" action="/api/auth/confirm" className="login-form">
                <input type="hidden" name="token_hash" value={tokenHash} />
                <input type="hidden" name="type" value={type} />
                <input type="hidden" name="next" value={next} />
                {invite && <input type="hidden" name="invite" value={invite} />}
                {planIntent && (
                  <>
                    <input type="hidden" name="plan" value={planIntent.plan} />
                    <input type="hidden" name="interval" value={planIntent.interval.toLowerCase()} />
                  </>
                )}
                <SubmitButton pendingLabel="Checking link...">Continue</SubmitButton>
              </form>
            </>
          ) : (
            <>
              <h1>Link incomplete</h1>
              <p className="auth-page-lede">
                This link is missing part of its address. Open it again from the email, or request a new one.
              </p>
              <Link className="button button-primary auth-page-action" href="/login" prefetch={false}>Back to sign in</Link>
            </>
          )}
        </div>
      </main>
      <MarketingFooter siteOrigin={publicSiteUrl} />
    </div>
  );
}
