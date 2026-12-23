import { NextResponse } from "next/server";
import { getServerEnv } from "@/src/lib/env";
import { askedAgainTooSoon, noteAuthEmailFailure } from "@/src/lib/auth/auth-email-failures";
import { authUnavailable } from "@/src/lib/auth/auth-unavailable";
import { changePassword } from "@/src/lib/auth/change-password";
import { passwordProblem } from "@/src/lib/auth/password-rules";
import { verifiedAuthenticator } from "@/src/lib/auth/second-step";
import { checkValidatedSession, getValidatedSession, sessionRevocationInstant } from "@/src/lib/auth/session";
import { visitorMayAsk } from "@/src/lib/auth/visitor-limits";
import { getRepository } from "@/src/lib/repository-provider";
import { LoginRateLimitStore } from "@/src/lib/auth/rate-limit";
import { logger } from "@/src/lib/logger";
import { createSupabaseServerClient } from "@/src/lib/supabase/server";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { readForm } from "@/src/lib/security/request-body";
import { rejectCrossSiteRequest } from "@/src/lib/security/same-origin";
import { endKeysOfPerson } from "@/src/lib/workspace-mcp/keys";

export const runtime = "nodejs";

// Per person: five tries at the current password in 15 minutes, and three
// emails of each kind an hour.
let passwordLimiter: LoginRateLimitStore | undefined;
let emailLimiter: LoginRateLimitStore | undefined;

// GET /api/account - identity for the signed-in user (sidebar chip, profile).
export async function GET(request: Request) {
    const { session, authUnavailable: notChecked } = await checkValidatedSession(request);
    const unavailable = () => Response.json({ error: "account_unavailable", retryable: true }, { status: 503 });
    if (!session) return notChecked ? unavailable() : Response.json({ error: "Unauthorized" }, { status: 401 });

    const supabase = await createSupabaseServerClient();
    const { data, error } = await supabase.auth.getUser();
    if (authUnavailable(error)) return unavailable();
    if (error || !data.user?.email) return Response.json({ error: "Account not found" }, { status: 404 });

    const repository = getRepository();
    const [role, entitlements] = await Promise.all([
        repository.getMemberRole(session.workspaceId, session.email),
        getEntitlementService().getEffectiveEntitlements(session.workspaceId),
    ]);

    return Response.json({
        data: {
            id: session.userId,
            email: data.user.email,
            workspaceId: session.workspaceId,
            role: role ?? "MEMBER",
            plan: entitlements.planKey,
            planName: entitlements.planName,
            memberSince: data.user.created_at,
            emailVerified: Boolean(data.user.email_confirmed_at),
            // Google and Facebook are identities of their own. Supabase adds
            // the "email" one with an account's first password.
            hasPassword: (data.user.identities ?? []).some(({ provider }) => provider === "email"),
            authenticator: verifiedAuthenticator(data.user) !== null,
        },
    });
}

// POST /api/account - form actions for the signed-in user:
//   action=change-password       (currentPassword, newPassword, code with an authenticator)
//   action=password-link         (emails a link to choose a password without the current one)
//   action=logout-all            (invalidates every session)
//   action=resend-verification   (re-sends the signup confirmation email)
export async function POST(request: Request) {
    const crossSite = rejectCrossSiteRequest(request);
    if (crossSite) return crossSite;
    const env = getServerEnv();
    const session = await getValidatedSession(request);
    if (!session) return NextResponse.redirect(new URL("/login", env.appUrl), 303);

    const form = await readForm(request);
    const action = String(form.get("action") ?? "");
    const profile = (outcome: { accountError: string } | { accountSaved: string }) =>
        NextResponse.redirect(new URL(`/profile?${new URLSearchParams(outcome)}`, env.appUrl), 303);

    if (action === "change-password") {
        const newPassword = String(form.get("newPassword") ?? "");
        const rule = passwordProblem(newPassword);
        if (rule) return profile({ accountError: rule });
        passwordLimiter ??= new LoginRateLimitStore(env.redisUrl, 5, 15 * 60 * 1_000, "change-password");
        if (!(await passwordLimiter.consume(session.userId))) return profile({ accountError: "locked" });
        if (!(await visitorMayAsk("sign-in", request, env))) return profile({ accountError: "busy" });

        // Its cookies never reach the browser: a try that fails leaves the
        // person signed in as they were.
        const attempt = await createSupabaseServerClient({ setAll: () => undefined });
        const { data, error } = await attempt.auth.getUser();
        if (error || !data.user?.email) return profile({ accountError: authUnavailable(error) ? "unavailable" : "failed" });
        const problem = await changePassword(attempt, {
            email: data.user.email,
            currentPassword: String(form.get("currentPassword") ?? ""),
            newPassword,
            code: String(form.get("code") ?? ""),
        });
        if (problem) return profile({ accountError: problem });
        await passwordLimiter.reset(session.userId);
        // The keys that Claude uses go the same way as the other sessions.
        await endKeysOfPerson(session.userId).catch((error: unknown) => {
            logger.error("Keys from before a new password still work", { userId: session.userId, error: error instanceof Error ? error.message : String(error) });
        });
        // Supabase has ended the account's other sessions, this browser's old
        // one included, so it goes on in the one that made the change.
        const supabase = await createSupabaseServerClient();
        const { data: { session: current } } = await attempt.auth.getSession();
        if (current && !(await supabase.auth.setSession(current)).error) return profile({ accountSaved: "password" });
        await supabase.auth.signOut({ scope: "local" });
        return NextResponse.redirect(new URL("/login?reset=1", env.appUrl), 303);
    }

    const supabase = await createSupabaseServerClient();

    if (action === "password-link" || action === "resend-verification") {
        const { data, error: userError } = await supabase.auth.getUser();
        const email = data.user?.email;
        if (!email) return profile({ accountError: authUnavailable(userError) ? "email-unavailable" : "unknown" });
        const resetsPassword = action === "password-link";
        if (!resetsPassword && data.user?.email_confirmed_at) return profile({ accountSaved: "already-verified" });
        emailLimiter ??= new LoginRateLimitStore(env.redisUrl, 3, 60 * 60 * 1_000, "account-email");
        if (!(await emailLimiter.consume(`${action}:${session.userId}`)) || !(await visitorMayAsk("email", request, env))) return profile({ accountError: "email-locked" });
        const link = new URL(`/auth/confirm?type=${resetsPassword ? "recovery" : "signup"}`, env.appUrl).toString();
        const { error } = resetsPassword
            ? await supabase.auth.resetPasswordForEmail(email, { redirectTo: link })
            : await supabase.auth.resend({ type: "signup", email, options: { emailRedirectTo: link } });
        if (error) await noteAuthEmailFailure(resetsPassword ? "password reset" : "confirmation", error);
        if (error && !askedAgainTooSoon(error)) return profile({ accountError: "email-unavailable" });
        return profile({ accountSaved: resetsPassword ? "password-link" : "verification-sent" });
    }

    if (action === "logout-all") {
        // This is what ends every session: from now on Linkar refuses any that
        // began before this instant, whatever Supabase Auth answers below.
        try {
            await getRepository().revokeUserSessions(session.userId, sessionRevocationInstant());
        } catch (error) {
            logger.error("A person's sessions could not be ended", { userId: session.userId, error: error instanceof Error ? error.message : String(error) });
            return profile({ accountError: "logout-all" });
        }
        const { error: signOutError } = await supabase.auth.signOut({ scope: "global" });
        if (signOutError) {
            logger.warn("Supabase Auth did not end a person's sessions; Linkar refuses them itself", {
                userId: session.userId,
                error: signOutError.name,
                status: signOutError.status,
                code: signOutError.code,
            });
            // A refused global sign-out keeps the session's cookies; this device is signing out too.
            await supabase.auth.signOut({ scope: "local" });
        }
        return NextResponse.redirect(new URL("/login?loggedOut=all", env.appUrl), 303);
    }

    return profile({ accountError: "unknown" });
}
