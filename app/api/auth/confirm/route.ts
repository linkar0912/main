import { NextResponse } from "next/server";
import type { EmailOtpType, User } from "@supabase/supabase-js";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import { getRepository } from "@/src/lib/repository-provider";
import { safeNextPath } from "@/src/lib/auth/session";
import { authPageUrl, sanitizeInvite } from "@/src/lib/auth/auth-redirect";
import { authUnavailable } from "@/src/lib/auth/auth-unavailable";
import { completeOAuthSignInResult } from "@/src/lib/auth/complete-oauth-signin";
import { parseEmailOtpType } from "@/src/lib/auth/email-otp";
import { pendingInviteFromUser } from "@/src/lib/auth/invitations";
import { unknownPassword } from "@/src/lib/auth/password-rules";
import { createRecoveryProof, RECOVERY_PROOF_COOKIE, recoveryProofCookieOptions } from "@/src/lib/auth/recovery-proof";
import { replacePassword } from "@/src/lib/auth/replace-password";
import { parseCookieHeader } from "@/src/lib/auth/session-cookie-cleanup";
import { hasSignupProof, SIGNUP_PROOF_COOKIE, signupProofCookieOptions } from "@/src/lib/auth/signup-proof";
import { visitorMayAsk } from "@/src/lib/auth/visitor-limits";
import { readForm } from "@/src/lib/security/request-body";
import { rejectCrossSiteRequest } from "@/src/lib/security/same-origin";
import { OWNER_SECURITY_PATH, WORKSPACES_PATH, applicationOriginForPath } from "@/src/lib/site-routing";
import { createSupabaseServerClient } from "@/src/lib/supabase/server";
import { parsePlanIntent } from "@/src/lib/billing/plan-intent";
import { clearPlanIntentCookie, planIntentFromRequest, setPlanIntentCookie } from "@/src/lib/billing/plan-intent-cookie";

export const runtime = "nodejs";

type SupabaseServerClient = Awaited<ReturnType<typeof createSupabaseServerClient>>;

/** Whether this link confirmed the address for the first time, rather than signing in someone who had confirmed it before. */
function confirmedAccount(type: EmailOtpType, user: User): boolean {
    if (type === "signup" || type === "invite") return true;
    if (type !== "email" && type !== "magiclink") return false;
    // Supabase writes both in the same request.
    const confirmedAt = Date.parse(user.email_confirmed_at ?? "");
    const signedInAt = Date.parse(user.last_sign_in_at ?? "");
    return !(signedInAt - confirmedAt > 60_000);
}

/**
 * Puts a password nobody knows on a new account until its owner has chosen
 * one: Supabase keeps the password of the first sign-up for the address, and
 * nothing says that the person who opened the link typed it. Returns whether
 * that worked and the person is still signed in.
 */
async function forgetSignupPassword(supabase: SupabaseServerClient, user: User): Promise<boolean> {
    const password = unknownPassword();
    const { error } = await supabase.auth.updateUser({ password });
    if (!error) return true;
    logger.warn("A confirmed account's password is replaced with the secret key instead", { status: error.status, code: error.code });
    // Not limited per address.
    return replacePassword(supabase, user, password);
}

// POST from the /auth/confirm interstitial. Uses verifyOtp(token_hash) rather
// than PKCE code exchange: the link is opened cold, often on a different
// device than the one that requested it, so there is no code-verifier cookie
// to exchange against.
export async function POST(request: Request) {
    const crossSite = rejectCrossSiteRequest(request);
    if (crossSite) return crossSite;

    const env = getServerEnv();
    const form = await readForm(request);
    const tokenHash = String(form.get("token_hash") ?? "");
    const type = parseEmailOtpType(String(form.get("type") ?? ""));
    const next = safeNextPath(String(form.get("next") ?? ""));
    const invite = sanitizeInvite(String(form.get("invite") ?? ""));
    const failure = () => NextResponse.redirect(
        type === "recovery"
            ? new URL("/reset-password?error=invalid", env.appUrl)
            : authPageUrl("/login", { verify: "invalid", next, invite }, env.appUrl),
        303,
    );

    if (!tokenHash || !type || tokenHash.length > 512) return failure();
    // Back to the page the button is on, with everything the link carried.
    const tryAgain = (error: string) => NextResponse.redirect(
        authPageUrl("/auth/confirm", {
            token_hash: tokenHash, type, next, invite,
            plan: String(form.get("plan") ?? ""), interval: String(form.get("interval") ?? ""), error,
        }, env.appUrl),
        303,
    );

    if (!(await visitorMayAsk("email-link", request, env))) return tryAgain("locked");
    const supabase = await createSupabaseServerClient();
    const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
    if (error && authUnavailable(error)) {
        logger.warn("Supabase Auth could not check an email link", { type, status: error.status, code: error.code });
        return tryAgain("unavailable");
    }
    if (error?.code === "user_banned") return NextResponse.redirect(authPageUrl("/login", { error: "oauth-blocked", next }, env.appUrl), 303);
    if (error || !data.user) return failure();
    const user = data.user;

    if (type === "recovery") {
        // Asked for in the owner console, to add the first authenticator. The
        // session itself says how it began; the password is not in question.
        if (next === OWNER_SECURITY_PATH) return NextResponse.redirect(new URL(next, env.adminUrl), 303);
        // The reset form only accepts a session that comes with this proof,
        // bound to the recovering user and valid for 15 minutes.
        const response = NextResponse.redirect(new URL("/reset-password", env.appUrl), 303);
        response.cookies.set(
            RECOVERY_PROOF_COOKIE,
            createRecoveryProof(user.id, env.authSessionSecret),
            recoveryProofCookieOptions(env.appUrl),
        );
        return response;
    }

    // Whoever confirms the address must be the only one who knows the
    // password. That is certain only in the browser whose sign-up made the
    // account; everyone else chooses one now.
    const signupProof = parseCookieHeader(request.headers.get("cookie") ?? "").find(({ name }) => name === SIGNUP_PROOF_COOKIE)?.value;
    const signedUpHere = hasSignupProof(signupProof, user.id, env.authSessionSecret);
    const choosePassword = confirmedAccount(type, user) && !signedUpHere;
    if (choosePassword && !(await forgetSignupPassword(supabase, user))) {
        await supabase.auth.signOut({ scope: "local" });
        return NextResponse.redirect(authPageUrl("/login", { notice: "confirmed", next, invite }, env.appUrl), 303);
    }

    // The email address is verified from this point on, so this is where a
    // password signup's workspace is provisioned or its invitation accepted
    // (signup itself no longer does either). A returning user just resolves to
    // their existing workspace.
    const pendingInvite = pendingInviteFromUser(user);
    let destination = new URL(next, applicationOriginForPath(next, env));
    if (user.email) {
        try {
            const result = await completeOAuthSignInResult({
                email: user.email,
                userId: user.id,
                inviteRaw: invite || (signedUpHere ? pendingInvite : ""),
                pendingInvite,
                // Only someone who signed up here, with this invitation, has opened it themselves.
                askBeforeJoining: !signedUpHere || Boolean(invite && invite !== pendingInvite),
                repository: getRepository(),
            });
            if (result.status === "invite-waiting") {
                destination = authPageUrl(WORKSPACES_PATH, { invite: result.inviteRaw, next }, env.appUrl);
            }
        } catch (provisionError) {
            // Not fatal: the first password sign-in retries provisioning.
            logger.error("Workspace provisioning after email confirmation failed", {
                error: provisionError instanceof Error ? provisionError.message : String(provisionError),
            });
        }
    }
    if (choosePassword) {
        destination = authPageUrl("/reset-password", { next: `${destination.pathname}${destination.search}` }, env.appUrl);
    }
    const response = NextResponse.redirect(destination, 303);
    if (choosePassword) {
        response.cookies.set(
            RECOVERY_PROOF_COOKIE,
            createRecoveryProof(user.id, env.authSessionSecret, new Date(), { setup: true }),
            recoveryProofCookieOptions(env.appUrl),
        );
    }
    if (signupProof) response.cookies.set(SIGNUP_PROOF_COOKIE, "", { ...signupProofCookieOptions(env.appUrl), maxAge: 0 });
    // A signup link carries the plan picked on /pricing (it may be opened in
    // another browser); joining someone else's workspace is never a purchase.
    if (invite || pendingInvite) return planIntentFromRequest(request) ? clearPlanIntentCookie(response, env) : response;
    const planIntent = type === "signup" ? parsePlanIntent(form.get("plan"), form.get("interval")) : null;
    return planIntent ? setPlanIntentCookie(response, planIntent, env) : response;
}
