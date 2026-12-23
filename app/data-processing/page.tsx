import type { Metadata } from "next";
import { PublicPage } from "@/src/components/public-page";
import { StoredConversationData } from "@/src/components/marketing/stored-conversation-data";
import { CLOSED_WORKSPACE_DAYS } from "@/src/lib/auth/membership";
import { getServerEnv } from "@/src/lib/env";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { publicPageMetadata } from "@/src/lib/public-page-metadata";

export const dynamic = "force-dynamic";

export const metadata: Metadata = publicPageMetadata({
  path: "/data-processing",
  name: "Data processing addendum",
  description: `How ${PRODUCT_NAME} processes personal data about the people your automations talk to, as your processor.`,
});

export default function DataProcessingPage() {
  const { supportEmail } = getServerEnv();
  return (
    <PublicPage
      currentPath="/data-processing"
      title="Data processing addendum"
      intro={`When you connect an account, ${PRODUCT_NAME} handles personal data about the people who contact you. This addendum sets out how. It forms part of the terms of service and applies to every workspace, without needing to be signed separately.`}
    >
      <h2>Roles</h2>
      <p>For the conversations your connected accounts receive, you are the controller and {PRODUCT_NAME} is the processor. You decide which accounts are connected, which rules run, what they say, and who receives them. We carry those instructions out.</p>
      <p>For your own account, for billing, and for site analytics, {PRODUCT_NAME} is the controller. Those uses are covered by the <a href="/privacy">privacy policy</a>.</p>
      <h2>What we process for you</h2>
      <p>Meta sends {PRODUCT_NAME} every new comment and message on a connected Instagram account, and every new top-level comment on a connected Facebook Page. We store them whether or not one of your automations answers, because your inbox, contacts, and reports need them. For each person this covers:</p>
      <StoredConversationData />
      <p>Meta does not give us their email address or phone number. We hold one only if they type it into a conversation or your team adds it.</p>
      <h2>Our obligations</h2>
      <p>We process this data only to provide the service and only on your documented instructions, which are the accounts you connect, the automations you configure, and the settings you choose. We do not use it for our own purposes, do not sell it, and do not use it to train models.</p>
      <p>People with access to it are bound by confidentiality. Access tokens are encrypted at rest, webhook signatures are verified before processing, and event identifiers are deduplicated so a replayed event cannot cause a second delivery.</p>
      <h2>Sub-processors</h2>
      <p>You authorise the providers listed on the <a href="/service-providers">service providers</a> page, which says what each one does and receives. Each works under its own terms. We update that page before a new provider starts, and you may object to an addition by writing to us; if we cannot resolve the objection you may terminate the affected service.</p>
      <p>Meta is the platform the conversations take place on, and Razorpay handles your payments. Both also use data for their own purposes, under their own terms, and not only on our instructions.</p>
      <p>If a member of your workspace connects an assistant such as Claude with a key, what they ask it for goes to the provider of that assistant, under their own agreement with it. That provider works for you and is not our sub-processor. What is asked of us with the key counts as your instruction.</p>
      <h2>Helping you meet your obligations</h2>
      <p>If someone asks you for access to, correction of, or deletion of their data, we will help you answer within a reasonable time. You can disconnect a channel or request deletion at <a href="/data-deletion">/data-deletion</a>.</p>
      <p>We will tell you without undue delay after becoming aware of a personal data breach affecting data we process for you, with the detail you need to meet your own notification duties.</p>
      <h2>Retention and return</h2>
      <p>The comments and messages people send you are deleted after 90 days. Comment campaign records are deleted 90 days after the campaign finishes with that person or their messaging window closes without a reply. Contacts and the history of what was sent stay until you ask us to delete them.</p>
      <p>When you close your workspace, we delete its data {CLOSED_WORKSPACE_DAYS} days later, except where law requires us to keep it. If you want it returned, ask us before then.</p>
      <h2>Audits</h2>
      <p>On reasonable written request, and no more than once a year unless a regulator requires otherwise, we will provide the information needed to demonstrate compliance with this addendum.</p>
      <h2>Contact</h2>
      <p>Data protection questions go to <a href={`mailto:${supportEmail}`}>{supportEmail}</a>.</p>
    </PublicPage>
  );
}
