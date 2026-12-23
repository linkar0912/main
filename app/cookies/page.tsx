import type { Metadata } from "next";
import { AnalyticsConsentControls } from "@/src/components/analytics-consent";
import { PublicPage } from "@/src/components/public-page";
import { getServerEnv } from "@/src/lib/env";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { publicPageMetadata } from "@/src/lib/public-page-metadata";

export const dynamic = "force-dynamic";

export const metadata: Metadata = publicPageMetadata({
  path: "/cookies",
  name: "Cookies statement",
  description: `The cookies ${PRODUCT_NAME} uses, who sets them, and how to accept or refuse analytics cookies.`,
});

export default function CookiesPage() {
  const { supportEmail } = getServerEnv();
  return (
    <PublicPage
      currentPath="/cookies"
      title="Cookies statement"
      intro={`${PRODUCT_NAME} uses a small number of cookies and similar browser storage. This statement lists what they are for, who sets them, and how to refuse the ones that are not strictly necessary.`}
    >
      <h2>Strictly necessary</h2>
      <p>These keep you signed in and keep the service secure. They are set by {PRODUCT_NAME} and by Supabase, which provides our authentication. They hold your session and the tokens that prove a request came from you. A few short-lived ones carry you through signing up, signing in with Google or Facebook, connecting an account, or resetting your password, and remember the plan you picked while you sign up. The service cannot work without them, so they are not optional and no consent is sought for them.</p>
      <p>Your analytics choice is itself stored in a first-party cookie, <code>linkar_analytics_consent</code>, for one year, so we do not ask again on every visit. Like every cookie, it is sent to us with each page you open; we use it for nothing else.</p>
      <p>Your theme choice and small conveniences in the app, such as the date range you last used, are kept in your browser&#8217;s own storage rather than in a cookie. The exception is which workspace you had open: our server needs to know it to show you the right one, so a first-party cookie, <code>linkar_workspace</code>, remembers it for one year.</p>
      <h2>Analytics</h2>
      <p>We use Google Analytics 4 on our public website to see which pages people find useful: the home and pricing pages, the feature, solution, and workflow guides, the legal, support, and contact pages, and the sign-in, sign-up, and forgotten-password pages. It never runs inside the {PRODUCT_NAME} app or the owner console, so it never sees your workspace.</p>
      <p>If you are in the UK, the European Economic Area or Switzerland, we ask you first, in the notice at the bottom of the page. Until you accept, nothing is loaded from Google and nothing is sent to it. Everywhere else, including India, analytics is on by default and you can turn it off below at any time. Google Consent Mode denies advertising storage and personalisation for everyone, so Google Analytics is used for measurement only.</p>
      <p>We go by your browser&#8217;s time zone to know whether to ask. If you are in one of those countries and your browser reports a time zone somewhere else, you will not see the notice. Google then sets no cookies, but does receive the page view. You can decline below.</p>
      <p>When analytics cookies are on, Google sets <code>_ga</code> and <code>_ga_*</code>. They tell one visitor from another across pages and visits and are kept for up to two years. Google receives the page viewed, the page title, the page before it, device and browser details, and an approximate location derived from your IP address, and keeps this data for up to 14 months.</p>
      <p>Page addresses, including the address of the page before, are shortened before they are sent: query strings and fragments are removed, so a code in a link, such as an invite code, never reaches Google. We do not send your name, email address, or connected account details to Google, and analytics activity is not linked to your {PRODUCT_NAME} account.</p>
      <p>Cloudflare, our network provider, also counts visits to our public pages and measures how fast they load. It uses no cookies or browser storage for this, so the choice below does not change it.</p>
      <h2>Your analytics choice</h2>
      <p>You can change your choice here at any time. Declining stops analytics on this page straight away, removes the Google Analytics cookies we can reach, and keeps Google Analytics from loading on later visits. You can also opt out of Google Analytics on every website with <a href="https://tools.google.com/dlpage/gaoptout">Google&#8217;s opt-out browser add-on</a>.</p>
      <AnalyticsConsentControls />
      <h2>Payments</h2>
      <p>Checkout is handled by Razorpay. When you open the payment flow, Razorpay sets its own cookies to run the transaction and to detect fraud. These are governed by Razorpay&#8217;s own policies, not by ours. We never see or store your card details.</p>
      <h2>What we do not use</h2>
      <p>{PRODUCT_NAME} does not use advertising cookies, does not run retargeting pixels, and does not sell or share browsing activity with advertising networks.</p>
      <h2>Other ways to refuse cookies</h2>
      <p>You can also block or delete cookies in your browser settings. Refusing analytics and payment cookies does not affect any automation you have configured. Blocking the strictly necessary cookies will sign you out and prevent the app from working.</p>
      <p>Questions about this statement go to <a href={`mailto:${supportEmail}`}>{supportEmail}</a>.</p>
    </PublicPage>
  );
}
