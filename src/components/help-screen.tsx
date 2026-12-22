"use client";

import { Collapse } from "@/src/components/ui/collapse";
import { slidingThumbRef } from "@/src/components/ui/use-sliding-thumb";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  ChevronDown,
  CreditCard,
  Inbox,
  LayoutGrid,
  LifeBuoy,
  Mail,
  Megaphone,
  Search,
  ShieldCheck,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Workflow,
  Wrench,
} from "lucide-react";
import { useAccountIdentity } from "./app-shell";
import { FacebookGlyph } from "./facebook-glyph";
import { InstagramGlyph } from "./instagram-glyph";
import { CLOSED_WORKSPACE_DAYS } from "@/src/lib/auth/membership";
import { helpArticleMatchesQuery, normalizeHelpQuery } from "@/src/lib/help-search";
import { PageHeader } from "./page-header";

type Topic = {
  id: string;
  title: string;
  blurb: string;
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>;
  articles: { q: string; a: React.ReactNode }[];
};

const TOPICS: Topic[] = [
  {
    id: "getting-started",
    title: "Getting started",
    blurb: "What Linkar does, the ten-minute setup, and the words used everywhere else in the app.",
    icon: BookOpen,
    articles: [
      {
        q: "What is Linkar?",
        a: (
          <>
            A workspace for Instagram conversations and Facebook Page comment automation. You write
            deterministic rules - a trigger plus the actions it should take - and Linkar runs them
            against the events Meta sends you. Nothing is guessed and nothing is scraped: a reply
            only ever goes out because a rule you saved matched.
          </>
        ),
      },
      {
        q: "What's the fastest way to get value out of it?",
        a: (
          <>
            Three steps, and <Link href="/dashboard">Home</Link> tracks them for you. Connect an
            Instagram account or Facebook Page in <Link href="/settings">Settings</Link>, open{" "}
            <Link href="/automations">Automations</Link> and pick a ready-made template from the
            picker, then activate it. Most templates need nothing but a keyword and a message.
          </>
        ),
      },
      {
        q: "What's an automation?",
        a: (
          <>
            A trigger plus one or more actions. The trigger is the thing that happens on Meta&apos;s
            side - a comment, a DM, a story mention, a first-ever contact, an ad referral, an opt-in
            tap. The actions are what the person receives: a private reply, a DM, a link, a button, an
            image, or tappable reply chips.
          </>
        ),
      },
      {
        q: "Automations, campaigns, sequences, broadcasts - what's the difference?",
        a: (
          <>
            An <strong>automation</strong> reacts to one event with an immediate reply. A{" "}
            <strong>campaign</strong> turns a comment into a link: public reply, opt-in DM, then
            delivery, with a follow check if you want one. A <strong>sequence</strong> is a timed multi-step DM journey people enroll
            into. A <strong>broadcast</strong> is one message sent once to a segment of your contacts.
          </>
        ),
      },
      {
        q: "Who can do what in a workspace?",
        a: (
          <>
            Owners and admins manage connections, team invitations, and every automation. Members can
            work with automations but not workspace-level settings. Your own role is shown on{" "}
            <Link href="/profile">My profile</Link> and in the sidebar chip.
          </>
        ),
      },
    ],
  },
  {
    id: "connecting-instagram",
    title: "Connecting Instagram",
    blurb: "Which accounts qualify, the webhook fields Linkar needs, and reconnecting when one drops.",
    icon: InstagramGlyph,
    articles: [
      {
        q: "Which Instagram accounts work?",
        a: (
          <>
            Professional accounts - Business or Creator - linked to a Facebook Page. Personal accounts
            don&apos;t expose the messaging APIs automations rely on, so there&apos;s nothing Linkar can
            subscribe to.
          </>
        ),
      },
      {
        q: "What can Instagram automations do?",
        a: (
          <>
            Reply privately to a comment (the DM that lands in the commenter&apos;s inbox), send DM text,
            links, link buttons, images, and up to four tappable reply chips. Comment triggers get the
            single private reply Meta allows; DM-side triggers can chain several messages.
          </>
        ),
      },
      {
        q: "Why do I see “Some fields need a reconnect”?",
        a: (
          <>
            Meta requires every field Linkar listens on - comments, messages, quick-reply taps,
            postbacks, opt-ins, and referrals - to stay subscribed, and any of them can silently drop.
            Open <Link href="/settings">Settings</Link> and reconnect; Linkar re-subscribes everything
            in one pass. Until then, the events on the missing field never arrive.
          </>
        ),
      },
      {
        q: "How do I disconnect an account?",
        a: (
          <>
            <Link href="/settings">Settings</Link> → the Instagram connections card → Disconnect.
            Linkar also stops receiving updates from that account. Your automatic replies stay saved
            but remain quiet until you connect the account again.
          </>
        ),
      },
    ],
  },
  {
    id: "connecting-facebook",
    title: "Connecting Facebook Pages",
    blurb: "Page connections, why Facebook replies are public, and keeping the feed subscription healthy.",
    icon: FacebookGlyph,
    articles: [
      {
        q: "What can Facebook automations reply to?",
        a: (
          <>
            Facebook Page automations send public replies to top-level comments on Page posts.
            Page-authored comments and nested replies are ignored to prevent loops. Facebook does not
            use Instagram private-reply or DM actions. A public Page reply does not open a Messenger
            conversation and does not give Linkar permission to message that person.
          </>
        ),
      },
      {
        q: "Which Facebook permissions are required?",
        a: (
          <>
            The Page connection requests pages_show_list, pages_manage_metadata,
            pages_manage_engagement, pages_read_engagement, and pages_read_user_content. The person
            connecting must be allowed to manage the selected Page.
          </>
        ),
      },
      {
        q: "Why does Facebook webhook health show missing fields?",
        a: (
          <>
            Open <Link href="/settings">Settings</Link> and reconnect the Page. Linkar checks the
            current feed subscription without changing it, then reconnecting refreshes the Page
            subscription when needed.
          </>
        ),
      },
      {
        q: "Can one automation serve both Instagram and a Facebook Page?",
        a: (
          <>
            No - an automation is bound to one channel, because the actions differ. Pick the Instagram
            account or the Facebook Page in the builder&apos;s first step; choosing one clears the other.
            Duplicate the automation if you want the same idea running on both.
          </>
        ),
      },
    ],
  },
  {
    id: "automations",
    title: "Building automations",
    blurb: "Triggers, keyword matching, actions, personalization, guardrails, and testing before you go live.",
    icon: Workflow,
    articles: [
      {
        q: "Which triggers can I choose from?",
        a: (
          <>
            Post and Reel comments, direct messages, story mentions, first contact (someone&apos;s very
            first interaction with your account, ever), ad referrals, and opt-in taps. Meta never
            exposes follows through its API, so first contact is the compliant stand-in for
            &ldquo;welcome new followers&rdquo; - each person is greeted exactly once.
          </>
        ),
      },
      {
        q: "How do keywords work?",
        a: (
          <>
            Capital letters, accents and punctuation don&apos;t matter, and only whole words count:
            &ldquo;price&rdquo; matches &ldquo;PRICE!!&rdquo; but not &ldquo;priceless&rdquo;. It works the
            same way in Hindi, Tamil and every other script. For comments, <strong>More matching
            options</strong> lets you ask for all of the words, the words as one phrase, the whole
            comment, any of the words even inside longer words, or a pattern (regex). Words to ignore
            stop the reply even when your words match, and they count as whole words too.
          </>
        ),
      },
      {
        q: "Can someone comment anything and still get a reply?",
        a: (
          <>
            Yes - set Match mode to <strong>Any comment</strong> and leave keywords empty, or start from
            the <strong>&ldquo;Comment anything, get a reply&rdquo;</strong> template in the picker. Every
            comment on the posts you scoped gets the private reply. The same applies to DMs via{" "}
            <strong>Any DM</strong>, which is how the Default Reply template works.
          </>
        ),
      },
      {
        q: "Can I limit an automation to certain posts?",
        a: (
          <>
            Yes. Comment triggers take an optional post scope - pick specific posts and Reels from the
            media picker, or leave it empty to watch everything. Campaigns go further and can also
            target &ldquo;all media&rdquo; or &ldquo;the next post you publish&rdquo;.
          </>
        ),
      },
      {
        q: "Can I personalize the message?",
        a: (
          <>
            Use <code>{"{username}"}</code> for the person&apos;s handle (or &ldquo;there&rdquo; when Meta
            doesn&apos;t supply one), <code>{"{keyword}"}</code> for the keyword that matched, and{" "}
            <code>{"{media}"}</code> for a friendly label for the post. They work in every message and
            button an automation sends, public replies included. Sequences and broadcasts answer no
            comment or keyword, so only <code>{"{username}"}</code> works there. Unknown tokens are left
            untouched, so a typo never corrupts a live reply.
          </>
        ),
      },
      {
        q: "What are follow-ups?",
        a: (
          <>
            A timed nudge sent after the flow&apos;s own messages - &ldquo;Still interested?&rdquo; 20
            hours later. Follow-ups are DM-side only, and each one is dropped if the person replies or
            opts out, or if you change or remove it first. Keep the wait under 24 hours: Meta
            doesn&apos;t allow a message later than that after the person&apos;s last one.
          </>
        ),
      },
      {
        q: "What guardrails can I set?",
        a: (
          <>
            A daily limit: the most people an automation replies to in a day. Everyone counts once, and
            whoever has started can still finish. <strong>Reply once per person</strong>: someone who
            comments again gets no second reply; campaigns have it on unless you switch it off. And dates
            (&ldquo;Run from&rdquo; / &ldquo;Run until&rdquo;) so a launch flow switches itself off.
            Events outside the dates are skipped, not queued, and the next automation that matches
            gets its turn.
          </>
        ),
      },
      {
        q: "What happens when two automations match?",
        a: (
          <>
            One of them replies, so nobody gets two answers to one comment or message. The higher
            priority goes first; you set it in the Limits step, under &ldquo;If another automation also
            matches&rdquo;. With the same number a campaign goes before an ordinary automation, and after
            that they go by name. An automation outside its dates is passed over, so the next one
            replies. Two things stay apart: a welcome message is sent as well as the answer to a first
            question, and a <strong>Any DM</strong> automation only replies when nothing else did.
          </>
        ),
      },
      {
        q: "Can I test before going live?",
        a: (
          <>
            Yes. Save as a draft, use the test preview in the builder to see the exact rendered
            messages, and check the review step&apos;s plain-English summary of what will fire. Once
            it&apos;s live, <Link href="/activity">Inbox</Link> shows every real execution.
          </>
        ),
      },
      {
        q: "Can I undo a change to an automation?",
        a: (
          <>
            Every save writes a version. Open the automation and use the versions history to compare
            and restore an earlier definition. Duplicating an automation is the safe way to try a
            variant without touching the live one.
          </>
        ),
      },
    ],
  },
  {
    id: "campaigns",
    title: "Campaigns and follow gates",
    blurb: "Public reply, opt-in DM, an optional follow check, and delivering the link.",
    icon: Sparkles,
    articles: [
      {
        q: "What is a follow gate?",
        a: (
          <>
            A campaign can check that the person follows you before it sends the link. They tap a button
            in the opening DM, and only verified followers get the delivery message. The check is off in
            a new campaign, so the link is sent right after the tap. Think before you switch it on:
            Meta&apos;s spam rules don&apos;t allow making people follow you before they get what you
            promised, and Instagram can limit or ban your account for it. Asking for a follow in the
            message with your link is safer.
          </>
        ),
      },
      {
        q: "What does a campaign actually send?",
        a: (
          <>
            Three messages in order: a public reply under the comment (up to five variations, rotated so
            your comment section doesn&apos;t read like a bot), an opening DM with an opt-in button, then
            the delivery message with your link. The follow check, if you switch it on, comes before the
            last one. Opening and delivery copy also support variations.
          </>
        ),
      },
      {
        q: "Someone followed, but the link never came.",
        a: (
          <>
            Following alone sends nothing. Ask them to tap the button in your message again: Linkar then
            checks once more and sends the link, also days later. Another comment gets no new message
            while <strong>Reply once per person</strong> is on. If they no longer have the chat, send them
            the link yourself from the Instagram app.
          </>
        ),
      },
    ],
  },
  {
    id: "leads",
    title: "Email capture & contacts",
    blurb: "Collecting emails in the DM, conversational questions, fulfillment mail, and your contact list.",
    icon: Mail,
    articles: [
      {
        q: "How does email capture work?",
        a: (
          <>
            Turn on the email collector in the builder and Linkar appends your prompt to the flow, waits
            for the next message from that person, validates it as an email address, stores it on their
            contact record, and sends your confirmation. A non-email reply gets the retry message, up to
            a small retry budget. Email capture is DM-side only - comment triggers can&apos;t use it.
            Someone whose address you already have is not asked for it again: they get your other
            questions, or your confirmation straight away. A question stays open for 24 hours. After
            that, or when a message is exactly another automation&apos;s keyword, the person gets the
            normal reply to what they wrote.
          </>
        ),
      },
      {
        q: "Can I ask more than just the email?",
        a: (
          <>
            Yes - add questions after the email and Linkar asks them one at a time. Each answer is
            validated as text, email, phone, or number, and kept with its question: you see both when you
            open the contact, and in the CSV export. Give a question stop
            words (&ldquo;no&rdquo;, &ldquo;skip&rdquo;) and a matching reply ends the queue politely
            instead of failing the lead. Someone who stops halfway is still a lead: the email you
            promised goes out as soon as you have their address.
          </>
        ),
      },
      {
        q: "Can Linkar email the deliverable itself?",
        a: (
          <>
            Yes. Set a delivery subject, message, and optional link, and the fulfillment email goes out
            the moment the address is stored - so the promise you made in the DM is kept without you
            touching anything.
          </>
        ),
      },
      {
        q: "Can I send leads to Zapier / Make / n8n?",
        a: (
          <>
            Add the receiving app&apos;s URL under “Send new leads to another app.” Linkar sends the
            email address there as soon as the person shares it, marked “lead.captured”. If you ask
            more questions, the answers follow once the person finishes or stops, marked
            “lead.updated”, with the same email address. Your Zapier, Make, or n8n setup can then
            continue the work.
          </>
        ),
      },
      {
        q: "Where do captured contacts live?",
        a: (
          <>
            On <Link href="/contacts">Contacts</Link>, where you can search, filter, export, assign,
            and add notes. Open a contact from <Link href="/activity">Inbox</Link> to see its history
            or hand the conversation to a person. Automations then stay quiet for that contact until
            someone presses <strong>Resume automations</strong>: reminders and broadcasts skip them
            meanwhile, and the next step of a sequence waits.
          </>
        ),
      },
      {
        q: "How does opting out work?",
        a: (
          <>
            Anyone who replies STOP gets no more automated messages: no automations, sequences,
            broadcasts or follow-ups. This is not configurable, by design. Only they can change it, by
            sending START. Once they have written to you again, your team can also answer them by hand
            in the <Link href="/activity">Inbox</Link>.
          </>
        ),
      },
    ],
  },
  {
    id: "sequences",
    title: "Sequences & broadcasts",
    blurb: "Timed multi-step DM journeys, one-off announcements, segments, and quiet hours.",
    icon: Megaphone,
    articles: [
      {
        q: "How do sequences enroll people?",
        a: (
          <>
            Point a sequence at an email-capture automation and every new lead from that flow enrolls
            automatically. Leave enrollment empty and the sequence stays dormant until something else
            enrolls into it. STOP contacts never enroll.
          </>
        ),
      },
      {
        q: "When do sequence messages actually send?",
        a: (
          <>
            Each step has a delay in hours - step one at 0 sends as soon as the scheduler runs after
            enrollment, and every later step counts from the previous one. Everything pauses during
            your workspace quiet hours. Direct replies to a person&apos;s own message are never delayed.
          </>
        ),
      },
      {
        q: "Who receives a broadcast?",
        a: (
          <>
            Pick a segment: leads with a captured email, all known contacts, or a win-back of people who
            have been quiet for 7 or 30+ days. Broadcasts fan out at roughly one message a second, skip
            STOP contacts, and can be scheduled for later.
          </>
        ),
      },
      {
        q: "Why were most of my win-back DMs skipped?",
        a: (
          <>
            Meta only lets you message someone within 24 hours of their last message to you. A win-back
            segment targets people who have been quiet, so most of them are outside that window and are
            skipped rather than spammed. That&apos;s the platform rule, not a Linkar limit.
          </>
        ),
      },
      {
        q: "What are quiet hours?",
        a: (
          <>
            A workspace-wide window in <Link href="/settings?section=delivery">Settings</Link> → Messaging quiet hours
            where Linkar holds outbound sends. Sequences, broadcasts, and follow-ups all wait it out.
            Immediate replies to someone who just messaged you are exempt.
          </>
        ),
      },
    ],
  },
  {
    id: "insights",
    title: "Inbox & insights",
    blurb: "The event feed, per-automation runs, the funnel, tracked links, and failure diagnosis.",
    icon: Inbox,
    articles: [
      {
        q: "What does the Inbox show?",
        a: (
          <>
            Every comment, DM, story mention, and link tap across your connected accounts, newest
            first - the same events your automations react to. Open a single automation for its own
            run history, including what was sent and what was skipped.
          </>
        ),
      },
      {
        q: "A run failed. Can I retry it?",
        a: (
          <>
            Yes, for a campaign: open its activity and choose <strong>Retry delivery</strong> next to the
            person. Linkar tries the step again on the spot and tells you how it went. It never repeats a
            message that arrived or may have, and Instagram&apos;s time limits still apply: 7 days after
            the comment for the first DM, 24 hours after their last tap or message for the link.
          </>
        ),
      },
      {
        q: "What do the insights numbers mean?",
        a: (
          <>
            The funnel counts participants by lifecycle state, the 14-day series shows replies sent and
            people reached per day, and per-post performance ranks which posts and Reels actually drive
            conversation. Home shows a condensed version of the same data.
          </>
        ),
      },
      {
        q: "How do tracked links work?",
        a: (
          <>
            Create a tracked link with an optional expiry and UTM parameters, use it as the destination
            in a flow, and Linkar counts total and unique clicks and attributes them back to the
            automation that sent it. That&apos;s how a campaign gets a real click-through number.
          </>
        ),
      },
    ],
  },
  {
    id: "team-plan",
    title: "Team, plan & limits",
    blurb: "Invitations, roles, what your plan allows, and what happens when a limit is reached.",
    icon: CreditCard,
    articles: [
      {
        q: "How do I invite someone?",
        a: (
          <>
            <Link href="/settings?section=team">Settings</Link> → Members &amp; invitations. Invite by email and pick
            their role. Team access is a plan-gated feature, so it&apos;s available when your plan
            includes it and within your member limit.
          </>
        ),
      },
      {
        q: "What does my plan allow?",
        a: (
          <>
            Plans cap connections, automations, sequences, monthly broadcasts, monthly deliveries, and
            team members, and switch features like sequences, broadcasts, tracked links, Facebook, and
            exports on or off. Your current plan is shown in the sidebar chip and on{" "}
            <Link href="/profile">My profile</Link>; the exact allowances belong to that plan rather
            than being fixed in the app.
          </>
        ),
      },
      {
        q: "What happens when I hit a limit?",
        a: (
          <>
            The action is refused with a clear reason - not silently dropped. A monthly delivery cap
            stops new sends for the rest of the month; a count cap (automations, sequences,
            connections) blocks creating another until you remove one or move to a plan that allows
            more.
          </>
        ),
      },
      {
        q: "How do I change or cancel my plan?",
        a: (
          <>
            The workspace owner does it under <Link href="/settings?section=billing">Settings → Billing</Link>,
            which says what Razorpay will charge, and when, before you confirm. A bigger plan starts right
            away. A smaller plan or a cancellation takes effect when the period you paid for ends. Accounts,
            automations and sequences beyond the smaller plan then wait: the oldest stay on, nothing is
            deleted, and the rest comes back when you move up.
          </>
        ),
      },
    ],
  },
  {
    id: "troubleshooting",
    title: "Troubleshooting",
    blurb: "Nothing sent? Check the connection, matching words, sending limits, and quiet hours.",
    icon: Wrench,
    articles: [
      {
        q: "My automation didn't reply. What do I check first?",
        a: (
          <>
            Check that the automatic reply is On, the account says Connected in{" "}
            <Link href="/settings">Settings</Link>, and the words someone wrote match the words you
            chose. Then check that the right post is selected and the daily or monthly limit has not
            been reached (quiet hours only hold sequences and broadcasts, never immediate replies to
            comments and messages). <Link href="/activity">Inbox</Link> shows
            what happened each time Linkar tried to reply.
          </>
        ),
      },
      {
        q: "The reply worked once and then stopped for the same person.",
        a: (
          <>
            Check whether <strong>Reply once per person</strong> is on: campaigns have it on unless you
            switch it off, in the Limits step. A welcome message greets everyone just once. Otherwise you
            may be outside Meta&apos;s 24-hour messaging window.
          </>
        ),
      },
      {
        q: "What is Meta's 24-hour messaging window?",
        a: (
          <>
            Meta only permits a DM within 24 hours of the person&apos;s last message to you. Immediate
            replies are always inside it; delayed things - follow-ups, sequence steps, broadcasts - may
            not be, and Linkar skips those rather than failing them.
          </>
        ),
      },
      {
        q: "The workspace says “Demo mode”.",
        a: (
          <>
            Demo mode runs on sample data until the server has a database and Meta credentials
            configured. Everything else works - you can build, preview, and explore - but nothing is
            sent to Instagram or Facebook.
          </>
        ),
      },
      {
        q: "A connection shows “Token expired”.",
        a: (
          <>
            Meta access tokens don&apos;t last forever, and a password change or permission revocation on
            Meta&apos;s side ends one early. Reconnect the account in{" "}
            <Link href="/settings">Settings</Link>; automations resume on the same definitions.
          </>
        ),
      },
    ],
  },
  {
    id: "account-security",
    title: "Account, privacy & data",
    blurb: "Passwords, sessions, email verification, and getting your data out or deleted.",
    icon: ShieldCheck,
    articles: [
      {
        q: "How do I change my password?",
        a: (
          <>
            <Link href="/profile">My profile</Link> → Password. Updating your password signs out your
            other devices within an hour; &ldquo;Sign out all&rdquo; ends every session at once,
            including the one you&apos;re using. If you forgot your password, or only ever signed in
            with Google or Facebook, the same page emails you a link to choose one.
          </>
        ),
      },
      {
        q: "Why does my email say Unverified?",
        a: (
          <>
            The signup confirmation hasn&apos;t been completed. <Link href="/profile">My profile</Link>{" "}
            shows the status and a resend button (rate-limited, so wait a little between attempts).
            Verify it to keep full access to the workspace.
          </>
        ),
      },
      {
        q: "How is my Meta access protected?",
        a: (
          <>
            Linkar stores connection details securely, checks that incoming updates really came from
            the connected service, and safely ignores duplicates. Replies only follow rules you saved.
            Never paste a password or private connection key into a support email.
          </>
        ),
      },
      {
        q: "How do I export or delete my data?",
        a: (
          <>
            Contact exports live with your contacts when your plan includes exports. To delete a
            workspace, its owner closes it in <Link href="/settings?section=general">Settings, under
            General</Link>. Everything in it stops at once and is deleted {CLOSED_WORKSPACE_DAYS} days later;
            until then the owner can reopen it. To delete your sign-in account as well, see{" "}
            <a href="/data-deletion">Data deletion</a>.
          </>
        ),
      },
    ],
  },
];

/**
 * `supportEmail` is optional: /help renders `<HelpScreen />` with no props so
 * the route stays a static client page instead of a force-dynamic server page
 * that blocks every navigation on a fresh server round trip. The runtime
 * SUPPORT_EMAIL still comes from the server - it rides along on the shell
 * bootstrap the sidebar already fetches - so it is never baked into the image
 * at build time. An explicit prop still wins, which keeps the component
 * testable and server-renderable.
 */
export function HelpScreen({ supportEmail }: { supportEmail?: string } = {}) {
  return (
    <>
      <HelpBody supportEmail={supportEmail} />
    </>
  );
}

function HelpBody({ supportEmail: supportEmailProp }: { supportEmail?: string }) {
  const { supportEmail: bootstrapSupportEmail } = useAccountIdentity();
  const supportEmail = supportEmailProp ?? bootstrapSupportEmail;
  const [query, setQuery] = useState("");
  const [activeTopicId, setActiveTopicId] = useState<string | null>(null);
  const [openArticle, setOpenArticle] = useState<string | null>(null);
  const [feedbackState, setFeedbackState] = useState<Record<string, "saving" | "sent" | "error">>({});
  const trackedNoResults = useRef(new Set<string>());

  useEffect(() => {
    const requestedTopic = new URLSearchParams(window.location.search).get("topic");
    if (requestedTopic && TOPICS.some((topic) => topic.id === requestedTopic)) {
      const timer = window.setTimeout(() => setActiveTopicId(requestedTopic), 0);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, []);

  function selectTopic(id: string | null) {
    setActiveTopicId(id);
    setQuery("");
    setOpenArticle(null);
  }

  const searching = query.trim().length > 0;

  const visibleTopics = useMemo(() => {
    if (searching) {
      return TOPICS
        .map((topic) => ({
          ...topic,
          articles: topic.articles.filter((article) => helpArticleMatchesQuery(
            topic,
            { question: article.q, answer: article.a },
            query,
          )),
        }))
        .filter((topic) => topic.articles.length > 0);
    }
    if (activeTopicId) return TOPICS.filter((topic) => topic.id === activeTopicId);
    return TOPICS;
  }, [query, searching, activeTopicId]);

  const showGroupLabels = searching || activeTopicId === null;
  const activeTopic = TOPICS.find((topic) => topic.id === activeTopicId) ?? null;
  const totalArticles = TOPICS.reduce((sum, topic) => sum + topic.articles.length, 0);

  useEffect(() => {
    const normalized = normalizeHelpQuery(query);
    if (!normalized || visibleTopics.length > 0 || trackedNoResults.current.has(normalized)) return;
    const timer = window.setTimeout(() => {
      trackedNoResults.current.add(normalized);
      void fetch("/api/help/analytics", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "search", query: normalized, resultCount: 0 }),
      }).catch(() => {
        trackedNoResults.current.delete(normalized);
      });
    }, 700);
    return () => window.clearTimeout(timer);
  }, [query, visibleTopics.length]);

  async function submitFeedback(articleKey: string, helpful: boolean) {
    if (feedbackState[articleKey] === "saving" || feedbackState[articleKey] === "sent") return;
    setFeedbackState((current) => ({ ...current, [articleKey]: "saving" }));
    try {
      const response = await fetch("/api/help/analytics", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "feedback", articleKey, helpful }),
      });
      if (!response.ok) throw new Error("feedback failed");
      setFeedbackState((current) => ({ ...current, [articleKey]: "sent" }));
    } catch {
      setFeedbackState((current) => ({ ...current, [articleKey]: "error" }));
    }
  }

  return (
    <div className="page-wrap ws-page help-page">
      <PageHeader
        title="Help"
        description="Answers to common questions, from first setup to delivery problems."
      />

      <section className="help-search-shell" aria-label="Search help articles">
        <form
          className="help-search"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
          }}
        >
          <Search aria-hidden size={20} strokeWidth={1.9} />
          <input
            type="search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveTopicId(null);
            }}
            placeholder="Search guides - e.g. keywords, reconnect, quiet hours…"
            aria-label="Search help articles"
          />
        </form>
      </section>

      <div className="section-layout">
        {/* Narrow screens pick a topic from one compact control instead of a
            twelve-row list that pushes every answer below the fold. */}
        <label className="help-topic-select field">
          <span>Topic</span>
          <select value={searching ? "" : activeTopicId ?? ""} onChange={(event) => selectTopic(event.target.value || null)}>
            <option value="">All topics, {totalArticles} guides</option>
            {TOPICS.map(({ id, title, articles }) => (
              <option key={id} value={id}>{title}, {articles.length} {articles.length === 1 ? "guide" : "guides"}</option>
            ))}
          </select>
        </label>
        <nav ref={slidingThumbRef} className="section-nav" aria-label="Help topics">
          <button
            type="button"
            className={`section-nav-link ${!searching && activeTopicId === null ? "is-active" : ""}`}
            onClick={() => selectTopic(null)}
          >
            <LayoutGrid size={18} strokeWidth={1.8} />
            <span>All topics</span>
            <span className="section-nav-count">{totalArticles}</span>
          </button>
          {TOPICS.map(({ id, title, icon: Icon, articles }) => (
            <button
              key={id}
              type="button"
              className={`section-nav-link ${!searching && activeTopicId === id ? "is-active" : ""}`}
              onClick={() => selectTopic(id)}
            >
              <Icon size={18} strokeWidth={1.8} />
              <span>{title}</span>
              <span className="section-nav-count">{articles.length}</span>
            </button>
          ))}
        </nav>

        <div className="section-content">
          <div className="help-content-head">
            <h2>{searching ? `Results for “${query}”` : activeTopic ? activeTopic.title : "All topics"}</h2>
            {!searching && activeTopic && <p className="muted">{activeTopic.blurb}</p>}
          </div>

          {visibleTopics.length === 0 ? (
            <p className="faq-empty">No guides match “{query}”. Try a different word, or email us below.</p>
          ) : (
            <div className="help-topic-groups">
              {visibleTopics.map((topic) => (
                <section key={topic.id} className="help-topic-group" aria-label={topic.title}>
                  {showGroupLabels && (
                    <button type="button" className="help-topic-group-head" onClick={() => selectTopic(topic.id)}>
                      <span className="help-topic-group-icon"><topic.icon size={16} strokeWidth={1.9} /></span>
                      <span className="help-topic-group-title">{topic.title}</span>
                      <span className="help-topic-group-count">{topic.articles.length} {topic.articles.length === 1 ? "guide" : "guides"}</span>
                    </button>
                  )}
                  <div className="faq-list">
                    {topic.articles.map((article, index) => {
                      const key = `${topic.id}:${index}`;
                      const open = openArticle === key;
                      return (
                        <div className={`faq-item ${open ? "is-open" : ""}`} key={key}>
                          <button
                            className="faq-question"
                            type="button"
                            aria-expanded={open}
                            onClick={() => setOpenArticle(open ? null : key)}
                          >
                            {article.q}
                            <ChevronDown className="faq-chevron" size={16} aria-hidden />
                          </button>
                          <Collapse open={open}>{open && (
                            <div className="faq-answer">
                              {article.a}
                              <div className="help-feedback" aria-label="Article feedback">
                                {feedbackState[key] === "sent" ? (
                                  <p role="status">Thanks for the feedback.</p>
                                ) : (
                                  <>
                                    <span>Was this helpful?</span>
                                    <button
                                      type="button"
                                      aria-label="Yes, this was helpful"
                                      disabled={feedbackState[key] === "saving"}
                                      onClick={() => void submitFeedback(key, true)}
                                    >
                                      <ThumbsUp size={14} /> Yes
                                    </button>
                                    <button
                                      type="button"
                                      aria-label="No, this was not helpful"
                                      disabled={feedbackState[key] === "saving"}
                                      onClick={() => void submitFeedback(key, false)}
                                    >
                                      <ThumbsDown size={14} /> No
                                    </button>
                                    {feedbackState[key] === "error" ? <em role="alert">Could not save feedback.</em> : null}
                                  </>
                                )}
                              </div>
                            </div>
                          )}</Collapse>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          )}

          <section className="panel help-contact-card" aria-label="Contact support">
            <div className="panel-heading">
              <div>
                <h2>Still stuck? Email us</h2>
              </div>
              <LifeBuoy size={21} aria-hidden />
            </div>
            <p className="muted">
              Email us with your workspace name, the automation name, and roughly when it happened.
              Never include passwords or access tokens.
            </p>
            {supportEmail ? (
              <a className="button button-primary" href={`mailto:${supportEmail}`}>
                <Mail size={16} /> {supportEmail}
              </a>
            ) : (
              <span className="button button-primary" aria-hidden style={{ opacity: 0.55, pointerEvents: "none" }}>
                <Mail size={16} /> Loading support address…
              </span>
            )}
          </section>

          {/* Plain links: these pages live on the marketing host, and next/link
              would prefetch or fetch them cross-origin (blocked by connect-src). */}
          <nav className="profile-footer-links" aria-label="Policies">
            <a href="/privacy">Privacy policy</a>
            <a href="/terms">Terms of service</a>
            <a href="/data-deletion">Data deletion</a>
            <a href="/support">Public support page</a>
          </nav>
        </div>
      </div>
    </div>
  );
}
