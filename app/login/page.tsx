import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";
import { LoginScreen } from "@/src/components/auth/login-screen";
import { sanitizeInvite } from "@/src/lib/auth/auth-redirect";
import { messageFor, queryText, type QueryValue } from "@/src/lib/auth/page-params";
import { checkSignedInPerson, safeNextPath } from "@/src/lib/auth/session";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { describePlanIntent, parsePlanIntent } from "@/src/lib/billing/plan-intent";
import { ADMIN_HOST, WORKSPACES_PATH, resolveRequestHostname } from "@/src/lib/site-routing";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: `Sign in · ${PRODUCT_NAME}`,
  robots: { index: false, follow: false },
};

type LoginPageProps = {
  searchParams: Promise<Partial<Record<
    "error" | "next" | "reset" | "verify" | "invite" | "email" | "notice" | "loggedOut" | "plan" | "interval",
    QueryValue
  >>>;
};

const ERRORS: Record<string, string> = {
  invalid: "That email or password is incorrect.",
  locked: "Too many attempts. Wait fifteen minutes before trying again.",
  busy: "Too many sign-ins from your network just now. Try again in a minute.",
  oauth: "Signing in with Google or Facebook did not finish. Try again, or use your email and password.",
  cancelled: "Sign-in was cancelled. Choose a way to continue when you are ready.",
  unconfirmed: "Confirm your email address before signing in. Open the link we sent, or send a new one below.",
  "resend-email": "Enter a valid email address to resend the confirmation link.",
  "resend-locked": "Too many confirmation emails requested. Try again in an hour.",
  "resend-unavailable": "We could not send a new link just now. Try again in a minute.",
  unavailable: "We could not reach the sign-in service, so your password was not checked. Try again in a minute.",
  // Google and Facebook sign-in (app/api/auth/oauth/google/callback,
  // app/auth/oauth/callback). No password was involved, so not "unavailable".
  "oauth-unavailable": "We could not finish signing you in just now. Try again in a minute.",
  "oauth-confirm": "Check your inbox. We sent a link to confirm your email address. Open it, then sign in again.",
  "oauth-blocked": "This account cannot sign in. Contact support if you think this is a mistake.",
  "oauth-signup-disabled": "New accounts cannot be created right now. Try again later, or sign in with an existing account.",
  "oauth-no-email": "Facebook did not share your email address, so we could not sign you in. Try again and allow access to your email, or continue with Google or your email and password.",
  "invite-mismatch": "That invitation was sent to a different email address, has expired, or was already used. Continue with the account the invitation was sent to, or ask for a new invitation.",
};

// Shown on a page load, when nothing was submitted: Supabase Auth could not
// answer, or the database failed, while checking for an existing session.
const SESSION_CHECK_UNAVAILABLE = "We could not check your sign-in just now, so signing in may not work yet. Try again in a minute.";

function isOwnerConsolePath(path: string): boolean {
  const pathname = path.split(/[?#]/, 1)[0];
  return pathname === "/admin" || pathname.startsWith("/admin/");
}

/** Whether this request came in on the owner-console host. */
async function onOwnerConsoleHost(): Promise<boolean> {
  try {
    return resolveRequestHostname(await headers(), "").toLowerCase().replace(/:\d+$/, "") === ADMIN_HOST;
  } catch (error) {
    // Outside a request (a render in a unit test) there is no host to read,
    // so behave as the app host. Next's own control-flow errors still pass.
    unstable_rethrow(error);
    return false;
  }
}

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const query = await searchParams;
  const params = Object.fromEntries(Object.entries(query).map(([name, value]) => [name, queryText(value)])) as Partial<Record<keyof typeof query, string>>;
  // admin.linkar.in/login only signs in to the owner console. Any other next
  // would make the login route answer with a 303 to app.linkar.in, which the
  // console's CSP form-action used to block, and could provision a workspace
  // for an owner who has none.
  const adminHost = await onOwnerConsoleHost();
  const requestedNext = safeNextPath(params.next);
  const nextPath = adminHost && !isOwnerConsolePath(requestedNext) ? "/admin" : requestedNext;
  const invite = sanitizeInvite(params.invite);

  // Already signed in: there is nothing to do here. Someone who came with an
  // invitation, or cannot open the app, goes on to the workspaces page, which
  // says what they can do. A session check that could not finish (Supabase
  // Auth not answering, or the database failing) still shows the form, with a
  // notice that sign-in may not work yet.
  const sessionCheck = await checkSignedInPerson().then(
    ({ person, access, authUnavailable }) => ({ signedIn: person !== null, denied: access?.denied !== undefined, failed: authUnavailable }),
    (sessionError: unknown) => {
      unstable_rethrow(sessionError);
      return { signedIn: false, denied: false, failed: true };
    },
  );
  if (sessionCheck.signedIn && !adminHost && (invite || sessionCheck.denied)) {
    redirect(`${WORKSPACES_PATH}?${new URLSearchParams({ ...(invite ? { invite } : {}), next: nextPath })}`);
  }
  // On the owner console's host the form stays for an account without access.
  if (sessionCheck.signedIn && !sessionCheck.denied) redirect(nextPath);

  const verifyInvalid = params.verify === "invalid";
  const requestedError = verifyInvalid
    ? "That confirmation link is invalid or has expired. Send yourself a new one below."
    : messageFor(ERRORS, params.error ?? "");
  // An error from the last attempt (a lockout, say) says more than the notice.
  const error = requestedError || (sessionCheck.failed ? SESSION_CHECK_UNAVAILABLE : "");
  // A paid plan picked on /pricing (remembered by the proxy): checkout opens
  // right after signing in. Invitations never carry one.
  const planIntent = invite ? null : parsePlanIntent(params.plan, params.interval);
  const notice = params.reset === "1"
    ? "Your password has been reset. Sign in with your new password."
    : params.notice === "resent"
      ? "If that address still needs confirming, a new link is on its way."
      : params.notice === "confirmed"
        ? "Your email address is confirmed. Use “Forgot your password?” below to choose the password you will sign in with."
        : params.loggedOut === "all"
          ? "You have been signed out on every device."
          : planIntent
            ? `You picked the ${describePlanIntent(planIntent)}. Sign in and we will take you to checkout.`
            : "";
  const unconfirmedEmail = params.error === "unconfirmed" && params.email && params.email.length <= 320
    ? params.email
    : undefined;
  const resend = unconfirmedEmail ?? (verifyInvalid || params.error === "unconfirmed" || params.error?.startsWith("resend-") ? true : undefined);

  return <LoginScreen nextPath={nextPath} invite={invite} error={error} notice={notice} resend={resend} adminHost={adminHost} />;
}
