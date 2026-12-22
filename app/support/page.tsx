import type { Metadata } from "next";
import Link from "next/link";
import { PublicPage } from "@/src/components/public-page";
import { getServerEnv } from "@/src/lib/env";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { FACEBOOK_PAGES_OPEN } from "@/src/lib/facebook/availability";
import { publicPageMetadata } from "@/src/lib/public-page-metadata";
import { jsonLdHtml, supportStructuredData } from "@/src/lib/seo-pages";

export const dynamic = "force-dynamic";

const HEADING = "Support";
const DESCRIPTION = `Get help connecting Instagram to ${PRODUCT_NAME}, testing an automation, or finding out why a reply did not go out.`;

export const metadata: Metadata = publicPageMetadata({
  path: "/support",
  name: "Support",
  description: DESCRIPTION,
});

export default function SupportPage() {
  const { supportEmail } = getServerEnv();
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(supportStructuredData(HEADING, DESCRIPTION)) }} />
      <PublicPage title={HEADING} intro="Need help connecting your account, or finding out why an automation did not reply? Tell us what happened and we will help you sort it out.">
        <h2>Contact the team</h2>
        <p>Email <a href={`mailto:${supportEmail}`}>{supportEmail}</a> with your workspace name, Instagram username or Facebook Page name, the automation name, and the approximate time of the issue. Never include a password, access token, or signed request.</p>
        <p>For billing questions, refunds, or complaints, see the <Link href="/contact">contact page</Link> and the <Link href="/refund-policy">refund and cancellation policy</Link>.</p>
        <h2>Connection checklist</h2>
        <ul>
          <li>For Instagram, use a professional account, Business or Creator. Meta does not let any tool connect a personal account.</li>
          {FACEBOOK_PAGES_OPEN
            ? <li>For Facebook, connect a Page you are allowed to manage and approve the permissions {PRODUCT_NAME} requests.</li>
            : <li>New Facebook Pages cannot be connected yet. They are waiting for Meta&#8217;s approval.</li>}
          <li>After connecting, Settings should show that the connection is ready. If it does not, write to us.</li>
        </ul>
        <h2>What {PRODUCT_NAME} can do today</h2>
        <p>{PRODUCT_NAME} can answer matching Instagram comments and messages with text, links, images, and buttons.</p>
        <p>On Facebook Pages{FACEBOOK_PAGES_OPEN ? "" : " that are already connected"}, it can publicly answer new top-level comments. It does not reply to comments written by the Page or to replies nested under another comment.</p>
        <p>WhatsApp, Facebook Messenger, scraping, and AI-written replies are not included.</p>
      </PublicPage>
    </>
  );
}
