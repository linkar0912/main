import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import type { SetAllCookies } from "@supabase/ssr";
import { safeNextPath } from "@/src/lib/auth/session";
import { LoginRateLimitStore, loginRateLimitKey } from "@/src/lib/auth/rate-limit";
import { clientAddress } from "@/src/lib/auth/client-address";
import { authPageUrl, sanitizeInvite } from "@/src/lib/auth/auth-redirect";
import { getServerEnv } from "@/src/lib/env";
import { getRepository } from "@/src/lib/repository-provider";
import { PENDING_INVITE_METADATA_KEY, resolveInvitation, type InvitationResolution } from "@/src/lib/auth/invitations";
import { completeOAuthSignInResult } from "@/src/lib/auth/complete-oauth-signin";
import { askedAgainTooSoon, noteAuthEmailFailure } from "@/src/lib/auth/auth-email-failures";
import { authUnavailable } from "@/src/lib/auth/auth-unavailable";
import { passwordProblem } from "@/src/lib/auth/password-rules";
import { visitorMayAsk } from "@/src/lib/auth/visitor-limits";
import { SIGNUP_ID_METADATA_KEY, SIGNUP_PROOF_COOKIE, createSignupProof, newSignupId, signupMadeAccount, signupProofCookieOptions } from "@/src/lib/auth/signup-proof";
import { logger } from "@/src/lib/logger";
import { readForm } from "@/src/lib/security/request-body";
import { rejectCrossSiteRequest } from "@/src/lib/security/same-origin";
import { WORKSPACES_PATH } from "@/src/lib/site-routing";
import { createSupabaseServerClient } from "@/src/lib/supabase/server";
import { planIntentFromRequest } from "@/src/lib/billing/plan-intent-cookie";
import { withPlanIntentParams } from "@/src/lib/billing/plan-intent";

export const runtime = "nodejs";

// Signup attempts per identity (email+IP) per 15 minutes. consume() counts
// each attempt atomically and reports whether it is within the cap. The
// per-network cap (visitor-limits.ts) stops one address from creating accounts
// (and sending confirmation emails) for an unbounded list of emails.
let signupLimiter: LoginRateLimitStore | undefined;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(request: Request) {
    const crossSite = rejectCrossSiteRequest(request);
    if (crossSite) return crossSite;

    const env = getServerEnv();
    const repository = getRepository();
    signupLimiter ??= new LoginRateLimitStore(env.redisUrl, 5, 15 * 60 * 1_000, "signup");
    const address = clientAddress(request, env.trustedProxyHops);
    const form = await readForm(request);
    const email = String(form.get("email") ?? "").trim().toLowerCase();
    const password = String(form.get("password") ?? "");
    const nextPath = safeNextPath(String(form.get("next") ?? "/automations"));
    const inviteRaw = sanitizeInvite(String(form.get("invite") ?? ""));
    const page = (pathname: "/signup", params: Record<string, string | undefined>) =>
        NextResponse.redirect(authPageUrl(pathname, { ...params, next: nextPath, invite: inviteRaw }, env.appUrl), 303);

    // The field nobody sees (app/signup/page.tsx).
    if (String(form.get("website") ?? "").trim()) {
        logger.info("A sign-up with the hidden field filled in was refused");
        return page("/signup", { error: "filled", email });
    }
    if (!EMAIL_PATTERN.test(email)) return page("/signup", { error: "email" });
    const problem = passwordProblem(password);
    if (problem) return page("/signup", { error: problem, email });

    if (!(await visitorMayAsk("email", request, env))) return page("/signup", { error: "locked" });
    const limitKey = loginRateLimitKey(env.authSessionSecret, email || "-", address);
    if (!(await signupLimiter.consume(limitKey))) return page("/signup", { error: "locked" });

    // Team invitations bind the new account to the inviting workspace instead of
    // provisioning a fresh one. The invite must match the signing-up email exactly.
    // Checking it here only validates; nothing is consumed until the email is
    // verified.
    let invitationResolution: InvitationResolution;
    try {
        invitationResolution = await resolveInvitation({ inviteRaw, email, repository });
    } catch (error) {
        logger.error("Sign-up could not check the invitation", { error: error instanceof Error ? error.message : String(error) });
        return page("/signup", { error: "unknown", email });
    }
    if (invitationResolution.status === "invalid") return page("/signup", { error: "invite", email });

    // Supabase's cookies are only passed on with a session. The others are
    // leftovers that differ for an address that has an account.
    const written: Parameters<SetAllCookies>[0] = [];
    const supabase = await createSupabaseServerClient({ setAll: (cookiesToSet) => { written.push(...cookiesToSet); } });
    const confirmUrl = new URL("/auth/confirm", env.appUrl);
    confirmUrl.searchParams.set("type", "signup");
    confirmUrl.searchParams.set("next", nextPath);
    if (inviteRaw) confirmUrl.searchParams.set("invite", inviteRaw);
    // The link may be opened in another browser, so the plan picked on
    // /pricing rides along and /api/auth/confirm remembers it there too.
    withPlanIntentParams(confirmUrl, inviteRaw ? null : planIntentFromRequest(request));
    const signupId = newSignupId();
    const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
            emailRedirectTo: confirmUrl.toString(),
            data: { [SIGNUP_ID_METADATA_KEY]: signupId, ...(inviteRaw ? { [PENDING_INVITE_METADATA_KEY]: inviteRaw } : {}) },
        },
    });

    // "Check your email", for everyone alike. Only the browser whose sign-up
    // made the account gets a proof that counts at /api/auth/confirm: then the
    // password typed here is the account's, and need not be chosen again.
    const emailed = () => {
        const response = page("/signup", { sent: "1", email });
        const accountId = signupMadeAccount(data.user, signupId) ? data.user!.id : randomUUID();
        response.cookies.set(SIGNUP_PROOF_COOKIE, createSignupProof(accountId, env.authSessionSecret), signupProofCookieOptions(env.appUrl));
        return response;
    };
    const notSent = async (kind: "confirmation" | "password reset", failure: NonNullable<typeof error>) => {
        await noteAuthEmailFailure(kind, failure);
        // The last one is less than a minute old and may still be on its way.
        if (askedAgainTooSoon(failure)) return emailed();
        return page("/signup", { error: "email-unavailable", email });
    };

    // This address has an account already: Supabase returns either an error or,
    // so as not to say, a made-up user without identities. (Someone the owner
    // invited has none in the answer either, but does get the email.) They get
    // a link to choose a new password, so that a person who forgot about their
    // account is not left waiting for a confirmation that never comes.
    const registered = error
        ? error.code === "email_exists" || error.code === "user_already_exists"
        : !data.session && data.user?.identities?.length === 0 && !data.user.invited_at;
    if (registered) {
        const resetUrl = new URL("/auth/confirm", env.appUrl);
        resetUrl.searchParams.set("type", "recovery");
        const { error: resetError } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: resetUrl.toString() });
        return resetError ? notSent("password reset", resetError) : emailed();
    }
    if (error) {
        if (error.code === "over_email_send_rate_limit" || authUnavailable(error)) return notSent("confirmation", error);
        if (error.code === "weak_password") return page("/signup", { error: "weak", email });
        if (error.code === "email_address_invalid") return page("/signup", { error: "email" });
        logger.warn("Supabase Auth refused a sign-up", { status: error.status, code: error.code });
        return page("/signup", { error: "unknown", email });
    }

    if (data.session) {
        // Supabase issued a session immediately, i.e. this project does not
        // require email confirmation; there is no later verification step to
        // defer to, so provision now.
        let destination = new URL(nextPath, env.appUrl);
        try {
            const result = await completeOAuthSignInResult({ email, userId: data.user!.id, inviteRaw, repository });
            if (result.status === "invite-waiting") destination = authPageUrl(WORKSPACES_PATH, { invite: result.inviteRaw, next: nextPath }, env.appUrl);
        } catch (provisionError) {
            // Not fatal: the account is there, and the app offers what is missing.
            logger.error("Workspace provisioning after sign-up failed", {
                error: provisionError instanceof Error ? provisionError.message : String(provisionError),
            });
        }
        const response = NextResponse.redirect(destination, 303);
        for (const { name, value, options } of written) response.cookies.set(name, value, options);
        return response;
    }
    // Email confirmation pending: the workspace (or invitation acceptance) is
    // provisioned by /auth/confirm, or by the first verified sign-in, so an
    // unverified address can neither claim an invitation nor create a
    // workspace.
    return emailed();
}
