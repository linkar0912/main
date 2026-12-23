import type { Metadata } from "next";
import Link from "next/link";
import { KeyRound } from "lucide-react";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { MarketingHeader } from "@/src/components/marketing/marketing-header";
import { getServerEnv } from "@/src/lib/env";
import { MarketingFooter } from "@/src/components/marketing/marketing-footer";
import { SubmitButton } from "@/src/components/auth/submit-button";
import { messageFor, queryText, type QueryValue } from "@/src/lib/auth/page-params";

// force-dynamic is required, not vestigial: the marketing chrome needs
// publicSiteUrl, which is read from the environment at request time so the deployment's
// value is used rather than whatever the Docker image was built with. Without
// this the page is prerendered, getServerEnv() runs during the build, and env
// validation fails there. /login and /signup are force-dynamic for the same
// reason.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
    title: `Forgot password · ${PRODUCT_NAME}`,
    robots: { index: false, follow: false },
};

const ERRORS: Record<string, string> = {
    locked: "Too many requests. Wait fifteen minutes before asking for another link.",
    unavailable: "We could not reach the sign-in service just now, so nothing was sent. Try again in a minute.",
};

export default async function ForgotPasswordPage({
    searchParams,
}: {
    searchParams: Promise<{ sent?: QueryValue; error?: QueryValue }>;
}) {
    // Served from the app host, so the marketing chrome needs the marketing
    // origin; a relative link would resolve against the app host and bounce
    // straight back to /login.
    const { publicSiteUrl, supportEmail } = getServerEnv();
    const params = await searchParams;
    const error = messageFor(ERRORS, queryText(params.error));
    return (
        <div data-header-tone="light">
            <MarketingHeader siteOrigin={publicSiteUrl} />
            <main className="auth-page-section" data-auth-tone="editorial">
                <div className="auth-page-frame">
                    <h1>Reset your password</h1>
                    <p className="auth-page-lede">
                        Enter the email you signed up with and we will send you a link to choose a new password.
                    </p>
                    {error ? <p className="form-error" role="alert">{error}</p> : null}
                    {params.sent ? (
                        <>
                            <p role="status">
                                If an account exists for that email, a reset link is on its way. The link expires in one hour.
                            </p>
                            <p className="auth-page-hint">
                                Nothing after a few minutes? Look in your spam folder,{" "}
                                <Link href="/forgot-password" prefetch={false}>try again</Link>, or write to{" "}
                                <a href={`mailto:${supportEmail}`}>{supportEmail}</a>.
                            </p>
                        </>
                    ) : (
                        <form method="post" action="/api/auth/forgot-password" className="login-form">
                            <label className="field" htmlFor="email"><span>Email</span>
                                <input id="email" name="email" type="email" required autoComplete="email" />
                            </label>
                            <SubmitButton pendingLabel="Sending..."><KeyRound size={15} /> Send reset link</SubmitButton>
                        </form>
                    )}
                    <p className="auth-page-foot">Remembered it? <Link href="/login">Back to sign in</Link></p>
                </div>
            </main>
            <MarketingFooter siteOrigin={publicSiteUrl} />
        </div>
    );
}
