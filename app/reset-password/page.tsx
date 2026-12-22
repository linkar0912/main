import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { KeyRound } from "lucide-react";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { MarketingHeader } from "@/src/components/marketing/marketing-header";
import { getServerEnv } from "@/src/lib/env";
import { MarketingFooter } from "@/src/components/marketing/marketing-footer";
import { SubmitButton } from "@/src/components/auth/submit-button";
import { authUnavailable } from "@/src/lib/auth/auth-unavailable";
import { PASSWORD_ERRORS, messageFor, queryText, type QueryValue } from "@/src/lib/auth/page-params";
import { RECOVERY_PROOF_COOKIE, readRecoveryProof } from "@/src/lib/auth/recovery-proof";
import { verifiedAuthenticator } from "@/src/lib/auth/second-step";
import { safeNextPath } from "@/src/lib/auth/session";
import { createSupabaseServerClient } from "@/src/lib/supabase/server";

// force-dynamic is required, not vestigial: the marketing chrome needs
// publicSiteUrl, which is read from the environment at request time so the deployment's
// value is used rather than whatever the Docker image was built with. Without
// this the page is prerendered, getServerEnv() runs during the build, and env
// validation fails there. /login and /signup are force-dynamic for the same
// reason.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
    title: `Set a new password · ${PRODUCT_NAME}`,
    robots: { index: false, follow: false },
};

function Card({ children }: Readonly<{ children: React.ReactNode }>) {
    // Served from the app host; see the note on the other auth screens.
    const { publicSiteUrl } = getServerEnv();
    return (
        <div data-header-tone="light">
            <MarketingHeader siteOrigin={publicSiteUrl} />
            <main className="auth-page-section" data-auth-tone="editorial">
                <div className="auth-page-frame">
                    {children}
                </div>
            </main>
            <MarketingFooter siteOrigin={publicSiteUrl} />
        </div>
    );
}

const FORM_ERRORS: Record<string, string> = {
    ...PASSWORD_ERRORS,
    same: "Your new password must be different from your current one.",
    code: "Enter the current six-digit code from your authenticator app.",
    locked: "Too many tries. Wait fifteen minutes, then request a new link.",
    unavailable: "We could not reach the sign-in service, so your password was not saved. Try again in a minute.",
    failed: "Your password could not be saved. Request a new link and try again, or write to support.",
};

export default async function ResetPasswordPage({
    searchParams,
}: {
    searchParams: Promise<{ error?: QueryValue; next?: QueryValue }>;
}) {
    const params = await searchParams;
    const errorCode = queryText(params.error);
    const next = queryText(params.next);

    if (errorCode === "invalid") {
        return (
            <Card>
                <h1>Reset link invalid</h1>
                <p className="auth-page-lede">This reset link is invalid, already used, or expired.</p>
                <Link className="button button-primary auth-page-action" href="/forgot-password">Request a new link</Link>
            </Card>
        );
    }

    // The form is only offered to the session /auth/confirm created from a
    // link in an email in this browser (it set the signed recovery proof). Any
    // other signed-in session must change its password from the profile page,
    // which asks for the current password.
    const supabase = await createSupabaseServerClient();
    const { data, error: claimsError } = await supabase.auth.getClaims();
    const userId = data?.claims?.sub;
    const proof = readRecoveryProof((await cookies()).get(RECOVERY_PROOF_COOKIE)?.value, getServerEnv().authSessionSecret);
    if (proof && authUnavailable(claimsError)) {
        return (
            <Card>
                <h1>We could not open this page</h1>
                <p className="auth-page-lede">The sign-in service is not answering just now, and nothing has changed. Try again in a minute.</p>
                <a className="button button-primary auth-page-action" href={`/reset-password${next ? `?${new URLSearchParams({ next })}` : ""}`}>Try again</a>
            </Card>
        );
    }
    if (!userId || proof?.userId !== userId) {
        return (
            <Card>
                <h1>{errorCode === "expired" ? "This page has expired" : "Set a new password"}</h1>
                <p className="auth-page-lede">
                    {errorCode === "expired"
                        ? "Your password was not saved. A link from your email works for 15 minutes after you open it, so request a new one."
                        : "Open the reset link from your email to choose a new password. Reset links work for 15 minutes after you open them."}
                </p>
                <Link className="button button-primary auth-page-action" href="/forgot-password">Request a reset link</Link>
            </Card>
        );
    }

    // Supabase wants the authenticator's code before it changes the password
    // of an account that has one. Unanswered, the form asks when it is sent.
    const needsCode = errorCode === "code" || (
        data?.claims?.aal !== "aal2" && verifiedAuthenticator((await supabase.auth.getUser()).data.user) !== null
    );
    const formError = messageFor(FORM_ERRORS, errorCode);
    const codeError = errorCode === "code";
    return (
        <Card>
            <h1>{proof.setup ? "Choose your password" : "Set a new password"}</h1>
            {proof.setup ? (
                <p className="auth-page-lede">
                    Your email address is confirmed. Choose the password you will sign in with; it replaces one you typed when signing up.
                </p>
            ) : null}
            <p className={proof.setup ? "auth-page-hint" : "auth-page-lede"} id="reset-password-rules">Twelve characters or more. A passphrase you have not used elsewhere works best.</p>
            {formError ? (
                <p className="form-error" role="alert" id="reset-password-error">{formError}</p>
            ) : null}
            <form method="post" action="/api/auth/reset-password" className="login-form">
                {next ? <input type="hidden" name="next" value={safeNextPath(next)} /> : null}
                <label className="field" htmlFor="password"><span>New password</span>
                    <input
                        id="password"
                        name="password"
                        type="password"
                        required
                        minLength={12}
                        maxLength={200}
                        autoComplete="new-password"
                        aria-invalid={formError && !codeError ? true : undefined}
                        aria-describedby={formError && !codeError ? "reset-password-rules reset-password-error" : "reset-password-rules"}
                    />
                </label>
                {needsCode ? (
                    <label className="field" htmlFor="code"><span>Authenticator code</span>
                        <input
                            id="code"
                            name="code"
                            inputMode="numeric"
                            required
                            maxLength={7}
                            autoComplete="one-time-code"
                            aria-invalid={codeError || undefined}
                            aria-describedby={codeError ? "reset-password-error" : undefined}
                        />
                    </label>
                ) : null}
                <SubmitButton pendingLabel="Saving..."><KeyRound size={15} /> {proof.setup ? "Save password" : "Save new password"}</SubmitButton>
            </form>
            {proof.setup ? null : <p className="auth-page-foot">You&apos;ll need to sign in again on every device after this.</p>}
        </Card>
    );
}
