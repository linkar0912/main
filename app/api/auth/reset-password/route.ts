import { NextRequest, NextResponse } from "next/server";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import { getRepository } from "@/src/lib/repository-provider";
import { authPageUrl } from "@/src/lib/auth/auth-redirect";
import { authUnavailable } from "@/src/lib/auth/auth-unavailable";
import { passwordNotSaved, passwordProblem } from "@/src/lib/auth/password-rules";
import { LoginRateLimitStore } from "@/src/lib/auth/rate-limit";
import { replacePassword } from "@/src/lib/auth/replace-password";
import { proveSecondStep } from "@/src/lib/auth/second-step";
import { safeNextPath, sessionRevocationInstant } from "@/src/lib/auth/session";
import { RECOVERY_PROOF_COOKIE, readRecoveryProof, recoveryProofCookieOptions } from "@/src/lib/auth/recovery-proof";
import { readForm } from "@/src/lib/security/request-body";
import { rejectCrossSiteRequest } from "@/src/lib/security/same-origin";
import { applicationOriginForPath } from "@/src/lib/site-routing";
import { createSupabaseServerClient } from "@/src/lib/supabase/server";

export const runtime = "nodejs";

// Tries per account while one link is open: enough for passwords that are too
// weak, too few to guess an authenticator code.
let limiter: LoginRateLimitStore | undefined;
const TRIES_PER_LINK = 10;

export async function POST(request: NextRequest) {
    const crossSite = rejectCrossSiteRequest(request);
    if (crossSite) return crossSite;

    const env = getServerEnv();
    const form = await readForm(request);
    const password = String(form.get("password") ?? "");
    const next = safeNextPath(form.get("next"));
    const resetPage = (error: string) =>
        NextResponse.redirect(authPageUrl("/reset-password", { error, next: form.get("next") ? next : undefined }, env.appUrl), 303);

    const problem = passwordProblem(password);
    if (problem) return resetPage(problem);

    // A signed-in session alone is not enough to set a new password without
    // the current one: it must be the session /auth/confirm created from a
    // link in an email in this browser, within the last 15 minutes. Otherwise
    // a stolen or unattended session could take over the account.
    const supabase = await createSupabaseServerClient();
    const { data: claimsData, error: claimsError } = await supabase.auth.getClaims();
    if (authUnavailable(claimsError)) return resetPage("unavailable");
    const userId = typeof claimsData?.claims?.sub === "string" ? claimsData.claims.sub : null;
    const proof = readRecoveryProof(request.cookies.get(RECOVERY_PROOF_COOKIE)?.value, env.authSessionSecret);
    if (!userId || !proof || proof.userId !== userId) return resetPage("expired");

    limiter ??= new LoginRateLimitStore(env.redisUrl, TRIES_PER_LINK, 15 * 60 * 1_000, "reset-password");
    if (!(await limiter.consume(userId))) return resetPage("locked");

    // Everyone else is signed out below, which needs the database. Ask it
    // now: with the password already changed it would be too late to say so.
    if (!proof.setup) {
        try {
            await getRepository().getPlatformUserControlState(userId);
        } catch (error) {
            logger.error("A password reset could not reach the database", { error: error instanceof Error ? error.message : String(error) });
            return resetPage("unavailable");
        }
    }

    const secondStep = await proveSecondStep(supabase, String(form.get("code") ?? ""), claimsData?.claims?.aal);
    if (secondStep !== "proven") return resetPage(secondStep);

    const { error } = await supabase.auth.updateUser({ password });
    // A project can be set to ask for the current password outside a reset;
    // the one on a new account is not known to anybody.
    const replaced = proof.setup && error?.code === "current_password_required"
        && await replacePassword(supabase, { id: userId, email: String(claimsData?.claims?.email ?? "") }, password);
    if (error && !replaced) return resetPage(passwordNotSaved(error));

    // Someone who just confirmed a new account goes on to where they were going.
    if (proof.setup) return withoutProof(NextResponse.redirect(new URL(next, applicationOriginForPath(next, env)), 303), env.appUrl);

    // Invalidate every session for this user, including the attacker's if the
    // account was compromised and including the one just used to reset it,
    // then let them sign in fresh. signOut revokes refresh tokens; the
    // revocation instant also rejects access tokens that were already issued.
    try {
        await getRepository().revokeUserSessions(userId, sessionRevocationInstant());
    } catch (revokeError) {
        // The password has changed, and Supabase ends the other sessions with
        // it, so this is no reason to say that the reset did not work.
        logger.error("Sessions from before a password reset last until their token expires", {
            userId, error: revokeError instanceof Error ? revokeError.message : String(revokeError),
        });
    }
    const { error: signOutError } = await supabase.auth.signOut({ scope: "global" });
    // A refused global sign-out keeps the session's cookies.
    if (signOutError) await supabase.auth.signOut({ scope: "local" });
    return withoutProof(NextResponse.redirect(new URL("/login?reset=1", env.appUrl), 303), env.appUrl);
}

function withoutProof(response: NextResponse, appUrl: string): NextResponse {
    response.cookies.set(RECOVERY_PROOF_COOKIE, "", { ...recoveryProofCookieOptions(appUrl), maxAge: 0 });
    return response;
}
