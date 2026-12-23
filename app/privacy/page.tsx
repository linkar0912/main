import type { Metadata } from "next";
import Link from "next/link";
import { PublicPage } from "@/src/components/public-page";
import { StoredConversationData } from "@/src/components/marketing/stored-conversation-data";
import { CLOSED_WORKSPACE_DAYS } from "@/src/lib/auth/membership";
import { getServerEnv } from "@/src/lib/env";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { grievanceOfficerContact, legalOperatorStatement } from "@/src/lib/legal-entity";
import { publicPageMetadata } from "@/src/lib/public-page-metadata";

export const dynamic = "force-dynamic";

export const metadata: Metadata = publicPageMetadata({
  path: "/privacy",
  name: "Privacy policy",
  description: `What personal data ${PRODUCT_NAME} collects, why, who it is shared with, how long it is kept, and how to exercise your rights under India's DPDP Act.`,
});

export default function PrivacyPage() {
  const { supportEmail } = getServerEnv();
  const grievance = grievanceOfficerContact(supportEmail);
  return (
    <PublicPage currentPath="/privacy" title="Privacy policy" intro={`${PRODUCT_NAME} helps creators and businesses automate Instagram conversations and public Facebook Page comment replies. This policy explains what we collect, why we use it, who we share it with, and how you can exercise your rights over it.`}>
      <h2>Who is responsible</h2>
      <p>{legalOperatorStatement()} For your account, billing, and site analytics, the proprietor is the data fiduciary under India&#8217;s Digital Personal Data Protection Act, 2023 (the DPDP Act). For the conversations your connected accounts receive, you decide what happens and we act on your instructions, as described in the <Link href="/data-processing">data processing addendum</Link>.</p>
      <h2>Account and sign-in information</h2>
      <p>When you create an account we receive your email address, your name if you give one, and a password that our authentication provider, Supabase, stores only in hashed form. If you sign in with Google, Google shares your name, email address, profile picture, and Google account identifier with us. If you sign in with Facebook, Facebook shares your name, email address, and public profile picture. We also record your workspace details, your role, the answers you give while setting up, what is searched for in Help, sign-in times, and the support messages you send.</p>
      <p>When you invite a teammate, we store the email address you enter, because only that address can accept. If the invitation goes out by email, our email provider, Resend, sends it. If the person does not accept, the invitation expires and is not used for anything else.</p>
      <h2>Billing information</h2>
      <p>Paid plans are billed through Razorpay. Razorpay receives your billing contact details and payment method directly when you check out, and returns to us the subscription and payment identifiers, plan, amount, status, billing period, and the kind of payment method, such as card or UPI. We never receive or store your card number, UPI PIN, or bank credentials. Payment records are kept for as long as Indian tax law requires.</p>
      <h2>Connected Instagram and Facebook data</h2>
      <p>When you connect an Instagram professional account, we receive its identifier, its username, and an access token. When you connect a Facebook Page, we receive the Page&#8217;s identifier, its name, and an access token. We store the tokens encrypted.</p>
      <p>From then on Meta tells us about new comments and messages on that Instagram account and new comments on that Page&#8217;s posts. We store them whether or not one of your automations answers. We do not store replies nested under another comment on a Facebook Page, or the Page&#8217;s own comments.</p>
      <h2>People who comment on or message your accounts</h2>
      <p>For each connected account we store, on your behalf:</p>
      <StoredConversationData />
      <p>We ask Meta for profile pictures when your team opens a list or conversation, and do not store them.</p>
      <p>If you wrote to a business that uses {PRODUCT_NAME}, that business decides what happens with your data. Ask it first if you want to see, correct, or delete something; if you write to us instead, we will help it answer you. Reply STOP to a message from the account to end its automated messages.</p>
      <h2>Tracked links</h2>
      <p>When someone opens a {PRODUCT_NAME} tracked link, we record the time, a one-way hash of their IP address (never the address itself), their browser&#8217;s user agent string, and the country our network provider derives from the request. The workspace that created the link sees these as click counts and country totals. If that workspace has set up a conversion address, we send it the link, the country, and the time of the click.</p>
      <h2>How we use information</h2>
      <p>We use this information to create and secure your account, authenticate connected Instagram accounts and Facebook Pages, receive official Meta events, evaluate your saved rules, send the replies you configured, show you your conversations, contacts, and reports, prevent duplicate delivery, count usage against your plan, bill you, send service and security emails, provide support, and keep the service secure. {PRODUCT_NAME} does not use AI to write replies.</p>
      <p>We process account and billing data to perform our contract with you and to meet legal obligations, and we use website analytics as described below, which you can turn off at any time. We do not sell personal information or use connected social content for advertising.</p>
      <h2>Analytics and cookies</h2>
      <p>We use Google Analytics 4 on our public website to understand which pages are useful: the home and pricing pages, the feature, solution, and workflow guides, the legal, support, and contact pages, and the sign-in, sign-up, and forgotten-password pages. It does not run inside the {PRODUCT_NAME} app. In the UK, the European Economic Area and Switzerland we ask first, and nothing is loaded from Google until you accept. We go by your browser&#8217;s time zone to know whether to ask. Everywhere else, including India, it is on by default and you can turn it off at any time.</p>
      <p>When analytics cookies are on, Google sets the <code>_ga</code> and <code>_ga_*</code> cookies, kept for up to two years, to distinguish one visitor from another, and receives the page you viewed, the page title, the page before it, your device and browser details, and an approximate location that Google derives from your IP address. Google keeps this data for up to 14 months. Advertising storage and personalisation are always off.</p>
      <p>Page addresses, including the address of the page before, are shortened before they are sent: query strings and fragments are removed entirely. We do not send your name, email address, workspace, or connected account details to Google, and we do not link analytics activity to your {PRODUCT_NAME} account.</p>
      <p>You can change your choice at any time on the <Link href="/cookies">cookies statement</Link>, or opt out of Google Analytics everywhere with <a href="https://tools.google.com/dlpage/gaoptout">Google&#8217;s opt-out browser add-on</a>. Refusing analytics does not affect any automation you have configured.</p>
      <p>Cloudflare, our network provider, also counts visits to our public pages and measures how fast they load. It does this without cookies.</p>
      <h2>Sharing and service providers</h2>
      <p>We share information only with the service providers that run {PRODUCT_NAME}: Supabase for authentication and the database, our hosting and network providers, Resend for the emails {PRODUCT_NAME} sends, Zoho for our support mailbox, Razorpay for payments, Google for sign-in and analytics, and Meta&#8217;s APIs when you ask {PRODUCT_NAME} to send or receive Instagram or Facebook Page data. What each one does and receives is on the <Link href="/service-providers">service providers</Link> page. If you set up an automation to send leads to an email address or another tool, we send them there. We may also disclose information where the law requires it.</p>
      <h2>Claude and other assistants</h2>
      <p>A member of a workspace can connect an assistant such as Claude with a key they make in Settings. What they then ask it for, which can include names and messages, goes to the company behind that assistant, under the member&#8217;s own agreement with it, because they chose to connect it. {PRODUCT_NAME} itself does not send workspace data to an AI provider for this. We store each key&#8217;s name, what it may do, and when it was made, was last used, and ends. Of the key itself we store only a hash and its first characters.</p>
      <h2>Storage and security</h2>
      <p>Our servers are in Germany and our database is in Singapore. Some providers process data in other countries, under their own terms. Access tokens are encrypted at rest. Signed events from Meta are verified before processing, and event identifiers are deduplicated. To slow down password guessing and misuse, we count sign-in and sign-up attempts, and how often links are opened, for up to an hour under a one-way hash of the email and IP address. No online service can guarantee absolute security; please use a strong password and report suspected misuse promptly. If a personal data breach affects you, we will tell you and the Data Protection Board of India as the DPDP Act requires.</p>
      <h2>Retention and deletion</h2>
      <p>We keep account, workspace, and automation data while your account is open. We delete the comments and messages people send you after 90 days. Comment campaign records, which hold what was checked and sent for each comment, are deleted 90 days after the campaign finishes with that person or their messaging window closes without a reply. Contacts and the history of what was sent stay until you ask us to delete them or your workspace is deleted. Tracked-link click records stay in your reports when you delete the link, and are deleted with the workspace.</p>
      <p>When you disconnect an Instagram account or Facebook Page, we delete its access token. Its conversations and contacts stay in your workspace, with a note of which account they belong to, so that a deletion request from Meta still finds them.</p>
      <p>When the owner closes a workspace, we delete everything in it {CLOSED_WORKSPACE_DAYS} days later. If you ask us to delete your account, we delete your personal data within thirty days. We keep only the billing records tax law requires and minimal records of the deletion request itself. Both ways are described at <Link href="/data-deletion">/data-deletion</Link>.</p>
      <h2>Your rights</h2>
      <p>Under the DPDP Act you can ask us for a summary of the personal data we hold about you and how it is processed, ask us to correct, complete, update, or erase it, withdraw consent you have given as easily as you gave it, and nominate another person to exercise these rights if you die or become unable to. Contact <a href={`mailto:${supportEmail}`}>{supportEmail}</a> with your account email, workspace, and connected Instagram username or Facebook Page name. We may need to verify your identity before acting on a request.</p>
      <p>{PRODUCT_NAME} is meant for businesses and creators and is not directed at children. Do not create an account if you are under 18.</p>
      <h2>If you are in Europe</h2>
      <p>{PRODUCT_NAME} is run from India. If the data protection law of the European Economic Area, the UK, or Switzerland (the GDPR or its equivalent) applies to you, you can also ask us for a copy of your data in a form you can take to another service, ask us to restrict how we use it, and object to a use you do not agree with. Write to the same address. You can also complain to the data protection authority where you live or work.</p>
      <p>Your data is handled outside Europe: by us in India, in our database in Singapore, and by providers based in the United States, among them Google, Meta, and Cloudflare. The <Link href="/service-providers">service providers</Link> page says what each one receives.</p>
      <h2>Grievance officer</h2>
      <p>If you have a concern about how we handle your personal data, write to our grievance officer, {grievance.name}, at <a href={`mailto:${grievance.email}`}>{grievance.email}</a>. We acknowledge complaints within 48 hours and aim to resolve them within one month. If you are not satisfied with our response, you may complain to the Data Protection Board of India.</p>
      <h2>Changes</h2>
      <p>We may update this policy as {PRODUCT_NAME} changes. We will update the effective date above and, where appropriate, notify account owners of material changes.</p>
    </PublicPage>
  );
}
