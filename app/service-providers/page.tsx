import type { Metadata } from "next";
import { PublicPage } from "@/src/components/public-page";
import { getServerEnv } from "@/src/lib/env";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { publicPageMetadata } from "@/src/lib/public-page-metadata";

export const dynamic = "force-dynamic";

export const metadata: Metadata = publicPageMetadata({
  path: "/service-providers",
  name: "Service providers",
  description: `The providers ${PRODUCT_NAME} uses to run the service, what each one does, and what customer data it handles.`,
});

/**
 * The subprocessor list. Most entries correspond to an integration in the
 * codebase - Meta in src/lib/meta, Razorpay in src/lib/billing, Supabase in
 * the auth layer, Google for sign-in and analytics, Resend in src/lib/mailer.ts,
 * and the netcup and Cloudflare hosting in ops/DOKPLOY_DEPLOYMENT.md. Two do
 * not show up in the code: Zoho runs the support@ mailbox (the domain's MX
 * records), and Cloudflare adds its Web Analytics beacon to public pages by
 * itself (allowed in src/lib/security/headers.ts). Add an entry whenever a new
 * service starts handling customer data, and tell customers before it does.
 */
export default function ServiceProvidersPage() {
  const { supportEmail } = getServerEnv();
  return (
    <PublicPage
      currentPath="/service-providers"
      title="Service providers"
      intro={`${PRODUCT_NAME} uses the providers below to run the service. This page says what each one does and what customer data it handles, and we update it before a new one starts.`}
    >
      <h2>Platform APIs</h2>
      <p><strong>Meta Platforms.</strong> Instagram and Facebook Page conversations. Meta sends us the comments and messages your connected accounts receive, sends the replies we pass to it, and holds the accounts you connect. This is the platform you are automating, so its involvement is inherent to the service, and Meta uses this data for its own purposes under its own terms. When you choose to sign in with Facebook, Facebook also shares your name, email address, and public profile picture with us.</p>
      <h2>Infrastructure</h2>
      <p><strong>Supabase.</strong> Authentication and the managed Postgres database, in Singapore. Holds account records, workspace configuration, automation rules, encrypted channel tokens, the comments and messages your accounts receive, contacts, and delivery history. It also sends the sign-up and password reset emails.</p>
      <p><strong>netcup.</strong> Application hosting, in Germany. Our servers there run the web application, the background worker, and the Valkey (Redis-compatible) queue that schedules deliveries. All data handled by the service passes through them. The queue also keeps its most recent events until newer ones push them out.</p>
      <p><strong>Cloudflare.</strong> DNS, TLS, and network protection in front of the application. Every request to the site passes through Cloudflare, which also tells us the visitor&#8217;s country for tracked-link click counts. On our public pages, Cloudflare Web Analytics counts visits and measures how fast pages load. It uses no cookies, and it runs whatever you choose in the cookie notice.</p>
      <h2>Email</h2>
      <p><strong>Resend.</strong> The emails {PRODUCT_NAME} itself sends: team invitations, the emails an automation promises the people who write to you, and notices to you and your team, such as a new lead or a chat assigned to someone. Receives the email address and the content of each message.</p>
      <p><strong>Zoho.</strong> Our support mailbox. Receives what you send to {supportEmail} and our answers.</p>
      <h2>Payments</h2>
      <p><strong>Razorpay.</strong> Subscriptions, checkout, and payment records. Receives your billing contact details and payment instrument, and returns subscription status. Razorpay handles payments under its own terms and the rules that apply to payment companies, not only on our instructions. {PRODUCT_NAME} never receives or stores card numbers.</p>
      <h2>Identity and analytics</h2>
      <p><strong>Google.</strong> Two separate uses. When you choose to sign in with Google, Google shares your name, email address, and profile picture with us. Google Analytics runs on our public website only. It receives shortened page addresses, device and browser details, and an approximate location, as described in the <a href="/cookies">cookies statement</a>. In the UK, the EEA and Switzerland it loads only after you accept it. Analytics data is not linked to your account.</p>
      <h2>Where processing happens</h2>
      <p>Our servers are in Germany and our database is in Singapore. The other providers operate globally and may process data outside India or the country you are in, under the terms each of them offers.</p>
      <h2>Changes to this list</h2>
      <p>We will update this page before a new provider begins handling customer data. If you have a data processing agreement with us that requires advance notice of a change, that notice period applies and is served from this page and by email to account owners.</p>
      <p>Questions, and objections to a specific provider, go to <a href={`mailto:${supportEmail}`}>{supportEmail}</a>.</p>
    </PublicPage>
  );
}
