import { NextResponse } from "next/server";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import { getRepository } from "@/src/lib/repository-provider";
import { noteAuthEmailFailure, refusesEveryone } from "@/src/lib/auth/auth-email-failures";
import { safeNextPath } from "@/src/lib/auth/session";
import { authPageUrl, sanitizeInvite } from "@/src/lib/auth/auth-redirect";
import { clientAddress } from "@/src/lib/auth/client-address";
import { LoginRateLimitStore, loginRateLimitKey, networkRateLimitKey } from "@/src/lib/auth/rate-limit";
import { rejectCrossSiteRequest } from "@/src/lib/security/same-origin";
import { createSupabaseServerClient } from "@/src/lib/supabase/server";
import { planIntentFromRequest } from "@/src/lib/billing/plan-intent-cookie";
import { withPlanIntentParams } from "@/src/lib/billing/plan-intent";

export const runtime = "nodejs";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Signed-out counterpart of /api/account's resend-verification: three sends
// per address per network per hour, and a per-network cap so the endpoint
// cannot be used to mail-bomb arbitrary addresses.
let resendLimiter: LoginRateLimitStore | undefined;
let networkLimiter: LoginRateLimitStore | undefined;

/** Whether somebody already signs in with this address, as far as Linkar knows. */
async function hasAccount(email: string): Promise<boolean> {
    try {
        return await getRepository().findWorkspaceIdByMemberEmail(email) !== null;
    } catch (error) {
        logger.warn("Resend could not look for an account", { error: error instanceof Error ? error.message : String(error) });
        return false;
    }
}

// POST /api/auth/resend-confirmation - re-sends the signup confirmation email.
// The response never says whether the address has an account or still needs
// confirming (no enumeration).
export async function POST(request: Request) {
    const crossSite = rejectCrossSiteRequest(request);
    if (crossSite) return crossSite;

    const env = getServerEnv();
    resendLimiter ??= new LoginRateLimitStore(env.redisUrl, 3, 60 * 60 * 1_000, "resend-confirmation");
    networkLimiter ??= new LoginRateLimitStore(env.redisUrl, 20, 60 * 60 * 1_000, "resend-confirmation");
    const address = clientAddress(request, env.trustedProxyHops);
    const form = await request.formData();
    const email = String(form.get("email") ?? "").trim().toLowerCase();
    const next = safeNextPath(String(form.get("next") ?? ""));
    const invite = sanitizeInvite(String(form.get("invite") ?? ""));
    const fromSignup = form.get("from") === "signup";
    const done = (params: Record<string, string>) => NextResponse.redirect(
        fromSignup
            ? authPageUrl("/signup", { sent: "1", email, ...params, next, invite }, env.appUrl)
            : authPageUrl("/login", { ...params, next, invite }, env.appUrl),
        303,
    );

    if (!EMAIL_PATTERN.test(email)) return done({ error: "resend-email" });
    const networkKey = networkRateLimitKey(env.authSessionSecret, "resend-confirmation", address);
    if (networkKey && !(await networkLimiter.consume(networkKey))) return done({ error: "resend-locked" });
    if (!(await resendLimiter.consume(loginRateLimitKey(env.authSessionSecret, email, address)))) {
        return done({ error: "resend-locked" });
    }

    const confirmUrl = new URL("/auth/confirm", env.appUrl);
    const supabase = await createSupabaseServerClient();
    // From "Check your email" after signing up: an address that had an account
    // was sent a link to choose a new password (see /api/auth/signup), and
    // Supabase would not send it a confirmation.
    const reset = fromSignup && await hasAccount(email);
    confirmUrl.searchParams.set("type", reset ? "recovery" : "signup");
    if (!reset) {
        confirmUrl.searchParams.set("next", next);
        if (invite) confirmUrl.searchParams.set("invite", invite);
        withPlanIntentParams(confirmUrl, invite ? null : planIntentFromRequest(request));
    }
    const { error } = reset
        ? await supabase.auth.resetPasswordForEmail(email, { redirectTo: confirmUrl.toString() })
        : await supabase.auth.resend({ type: "signup", email, options: { emailRedirectTo: confirmUrl.toString() } });
    if (error) {
        await noteAuthEmailFailure(reset ? "password reset" : "confirmation", error);
        // Any other error (an unknown or already confirmed address, an email
        // that could not be sent) would say whether there is an account.
        if (refusesEveryone(error)) return done({ error: "resend-unavailable" });
    }
    return done({ notice: "resent" });
}
