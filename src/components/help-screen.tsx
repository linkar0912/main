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
import { useCanSendEmail } from "./automation-builder/email-not-ready";
import { FacebookGlyph } from "./facebook-glyph";
import { InstagramGlyph } from "./instagram-glyph";
import { helpArticleMatchesQuery, normalizeHelpQuery } from "@/src/lib/help-search";
import { PageHeader } from "./page-header";

type Topic = {
  id: string;
  title: string;
  blurb: string;
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>;
  articles: { q: string; a: React.ReactNode }[];
};

/** Added to an answer that promises an email while this server cannot send any. */
function UntilEmailIsReady() {
  if (useCanSendEmail()) return null;
  return <>Linkar can’t send emails yet, so for now put the link in your thank-you message.</>;
}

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
            side - a comment, a DM, a Story reply or mention, a first-ever contact, an ad referral, an
            opt-in tap. The actions are what the person receives: a private reply, a DM, a link, a button, an
            image, or tappable reply chips.
          </>
        ),
      },
      {
        q: "Automations, campaigns, sequences, broadcasts - what's the difference?",
        a: (
          <>
            An <strong>automation</strong> reacts to one event with an immediate reply. A{" "}
            <strong>campaign</strong> is the follow-gated flow: public reply, opt-in DM, follow check,
            then delivery. A <strong>sequence</strong> is a timed multi-step DM journey people enroll
            into. A <strong>broadcast</strong> is one message sent once to a segment of your contacts.
          </>
        ),
      },
      {
        q: "Who can do what in a workspace?",
        a: (
          <>
            Everyone can build automations, sequences and tracked links, and answer people in the Inbox.
            Owners and admins also connect accounts, invite people, send broadcasts, export, set quiet
            hours and delete automations. Only the owner chooses and pays for the plan. Your own role is
            shown on <Link href="/profile">My profile</Link> and in the account menu at the top right.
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
            Professional accounts: Business or Creator. You don&apos;t need a Facebook Page. Personal
            accounts don&apos;t expose the messaging APIs automations rely on, so there&apos;s nothing
            Linkar can subscribe to.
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
            Post and Reel comments, direct messages, Story replies and mentions, first contact
            (someone&apos;s very first interaction with your account, ever), ad referrals, and opt-in taps. Meta never
            exposes follows through its API, so first contact is the compliant stand-in for
            &ldquo;welcome new followers&rdquo; - each person is greeted exactly once.
          </>
        ),
      },
      {
        q: "How do keywords work?",
        a: (
          <>
            Keyword matching is case-insensitive and takes a comma-separated list. Match mode decides
            how strictly: any keyword, all keywords, an exact whole-message match, a substring
            contains, or a regex. Negative keywords drop an event even when the positive match passed.
          </>
        ),
      },
      {
        q: "Can someone comment anything and still get a reply?",
        a: (
          <>
            Yes. Under <strong>Which comments count?</strong> choose <strong>Every comment</strong>, or
            start from the template <strong>Reply when someone comments anything</strong>. Everyone who
            comments on the posts you chose gets your private reply. For messages choose{" "}
            <strong>Every message</strong>, as the template <strong>Reply to every new message</strong> does:
            it answers whatever no other automation answered.
          </>
        ),
      },
      {
        q: "Can I limit an automation to certain posts?",
        a: (
          <>
            Yes. Choose <strong>Only posts I choose</strong> and pick the posts and Reels, or{" "}
            <strong>Any post</strong> for all of them, later ones included. A campaign can also wait for{" "}
            <strong>My next post</strong>: it starts with the next post you publish and stays with that one.
          </>
        ),
      },
      {
        q: "Can I personalize the message?",
        a: (
          <>
            Use <code>{"{username}"}</code> for the person&apos;s handle (or &ldquo;there&rdquo; when Meta
            doesn&apos;t supply one), <code>{"{keyword}"}</code> for the keyword that matched, and{" "}
            <code>{"{media}"}</code> for a friendly label for the post. Unknown tokens are left
            untouched, so a typo never corrupts a live reply.
          </>
        ),
      },
      {
        q: "What are follow-ups?",
        a: (
          <>
            A timed nudge sent after the flow&apos;s own messages - &ldquo;Still interested?&rdquo; a day
            later. Follow-ups are DM-side only, and each one is skipped if the person opted out or if
            Meta&apos;s 24-hour messaging window closed before it was due.
          </>
        ),
      },
      {
        q: "What guardrails can I set?",
        a: (
          <>
            A daily send limit per automation, enforced by the runner, and an activation window
            (&ldquo;active from&rdquo; / &ldquo;active until&rdquo;) so a launch flow switches itself off.
            Events outside the window are skipped, not queued.
          </>
        ),
      },
      {
        q: "Can I test before going live?",
        a: (
          <>
            Yes. While you build, the preview shows each message as people will see it, with a made-up
            name filled in, and the last step sums up what will happen. <strong>Save draft</strong> keeps it
            off. Once it&apos;s live, its <strong>Overview</strong> shows how many people it answered and
            which messages didn&apos;t go out.
          </>
        ),
      },
      {
        q: "Can I undo a change to an automation?",
        a: (
          <>
            Every save keeps a version. Open the automation, choose <strong>Version history</strong> in its
            &ldquo;…&rdquo; menu and restore an earlier one. That also puts it back to on, paused or draft,
            as it was then. Duplicating an automation is the safe way to try a variant without touching the
            live one.
          </>
        ),
      },
    ],
  },
  {
    id: "campaigns",
    title: "Follow-gated campaigns",
    blurb: "Public reply, opt-in DM, follow verification, and delivering the link only to followers.",
    icon: Sparkles,
    articles: [
      {
        q: "What is a follow gate?",
        a: (
          <>
            A campaign checks that the person follows you before delivering the goods. The opening DM
            asks them to follow and tap a button; only verified followers get the delivery message. You
            can also turn the gate off, in which case the link is sent right after the opt-in tap.
          </>
        ),
      },
      {
        q: "What does a campaign actually send?",
        a: (
          <>
            Four things in order: a public reply under the comment (up to five variations, rotated so
            your comment section doesn&apos;t read like a bot), an opening DM with an opt-in button, the
            follow check, then the delivery message with your link. Opening and delivery copy also
            support variations.
          </>
        ),
      },
      {
        q: "Someone followed me but didn't get the link.",
        a: (
          <>
            Following alone sends nothing: Instagram doesn&apos;t tell Linkar about it. Linkar looks again
            when the person taps the button in the message, <strong>I followed</strong> unless you changed
            its text, so ask them to tap it. That works days later too. Commenting again doesn&apos;t start
            a second try while <strong>Reply once per person</strong> is on.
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
          </>
        ),
      },
      {
        q: "Can I ask more than just the email?",
        a: (
          <>
            Yes - add questions after the email and Linkar asks them one at a time. Each answer is
            validated as text, email, phone, or number, and stored on the contact. Give a question stop
            words (&ldquo;no&rdquo;, &ldquo;skip&rdquo;) and a matching reply ends the queue politely
            instead of failing the lead.
          </>
        ),
      },
      {
        q: "Can Linkar email the deliverable itself?",
        a: (
          <>
            Yes. Set a delivery subject, message, and optional link, and the fulfillment email goes out
            the moment the address is stored - so the promise you made in the DM is kept without you
            touching anything. <UntilEmailIsReady />
          </>
        ),
      },
      {
        q: "Can I send leads to Zapier / Make / n8n?",
        a: (
          <>
            Add the receiving app&apos;s URL under “Send new leads to another app.” Linkar sends the
            person&apos;s answers there as soon as collection finishes. Your Zapier, Make, or n8n setup
            can then continue the work.
          </>
        ),
      },
      {
        q: "Where do captured contacts live?",
        a: (
          <>
            On <Link href="/contacts">Contacts</Link>, where you can search, filter, export, assign,
            and add notes. Open a contact from <Link href="/activity">Inbox</Link> to see its history
            or hand the conversation to a person, which pauses automation while your team takes over.
          </>
        ),
      },
      {
        q: "How does opting out work?",
        a: (
          <>
            Anyone who replies STOP is suppressed workspace-wide. They never enroll in a sequence, never
            continue one, and are skipped by broadcasts and follow-ups. This is not configurable, by
            design.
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
            Under <strong>Enroll leads captured by</strong>, choose an automation that asks for an email.
            Everyone who shares their email with it joins from then on. That is the only way in: with{" "}
            <strong>No automatic enrollment</strong> nobody joins. People who replied STOP never do.
          </>
        ),
      },
      {
        q: "When do sequence messages actually send?",
        a: (
          <>
            Each step waits the hours you set: the first counts from joining, so 0 sends it right away,
            and every later one counts from the step before. Instagram only allows a message within 24 hours
            of the person&apos;s last one, so keep the waits under 24 hours in total. After that only people
            who write to you again get the next step. During quiet hours a step waits until they end.
          </>
        ),
      },
      {
        q: "Who receives a broadcast?",
        a: (
          <>
            Pick a group: leads with a captured email, or all known contacts. It goes to the people in it
            who messaged you in the last 24 hours, 500 at most, chosen when the broadcast starts, also when
            you schedule it for later. Messages go out one at a time, about one every 20 seconds, so 100
            people take a little over half an hour. People who replied STOP are skipped.
          </>
        ),
      },
      {
        q: "Why does my broadcast reach so few people?",
        a: (
          <>
            Meta only lets you message someone within 24 hours of their last message to you, so a broadcast
            can&apos;t bring back people who have been quiet for longer. That&apos;s the platform rule, not a
            Linkar limit. You see how many people can get it before you confirm.
          </>
        ),
      },
      {
        q: "What are quiet hours?",
        a: (
          <>
            Hours in which Linkar holds messages nobody is waiting for: sequences, broadcasts and follow-ups
            go out when they end. Set them in{" "}
            <Link href="/settings?section=delivery">Settings, under Delivery</Link>. Replies to someone who
            just commented or messaged you are never held.
          </>
        ),
      },
    ],
  },
  {
    id: "insights",
    title: "Inbox & insights",
    blurb: "Your conversations, what the numbers mean, tracked links, and messages that failed.",
    icon: Inbox,
    articles: [
      {
        q: "What does the Inbox show?",
        a: (
          <>
            Your Instagram conversations, one per person, newest first: what they wrote, and what your
            automations and your team sent. You can answer there yourself within 24 hours of their last
            message. Comments are not in it. For those, open the automation that answers them and see what
            it sent and what failed.
          </>
        ),
      },
      {
        q: "A run failed. Can I retry it?",
        a: (
          <>
            Yes - failed executions can be retried from the automation&apos;s activity view, and the
            delivery diagnostics panel groups failures by cause so you fix the reason rather than
            re-running blindly.
          </>
        ),
      },
      {
        q: "What do the insights numbers mean?",
        a: (
          <>
            <strong>Replies sent</strong> are the messages your automations sent. <strong>People
            reached</strong> counts each person once, however many replies they got.{" "}
            <strong>Link clicks</strong> are the people who opened the link they were sent. These cover the
            last 7, 14 or 30 days. The steps from comment to link, and the top posts, cover the last 90.
            Home shows a condensed version of the same data.
          </>
        ),
      },
      {
        q: "How do tracked links work?",
        a: (
          <>
            Create one on <Link href="/insights#tracked-links">Insights, under Tracked links</Link>, with a
            short name, the page it opens, and tags and an expiry if you want them. Use the short link
            anywhere: in a message, your bio or a Story. Linkar counts its clicks and the people behind them,
            for the link as a whole and not per automation, so make one for each place you want to compare. A
            campaign doesn&apos;t need one: its own link clicks are on its page. A link you delete stops
            opening, and its clicks stay under &ldquo;Deleted links&rdquo;.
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
            In <Link href="/settings?section=team">Settings, under Team</Link>, enter their email address and
            pick their role. You get a link to send them. It works for 7 days, and only for that address.
            Your plan has to include teammates, and people you invited count toward its seats.
          </>
        ),
      },
      {
        q: "What does my plan allow?",
        a: (
          <>
            Plans cap connections, automations, sequences, monthly broadcasts, monthly deliveries, and
            team members, and switch features like sequences, broadcasts, tracked links, Facebook, and
            exports on or off. The account menu at the top right names your current plan, and{" "}
            <Link href="/settings?section=billing">Settings, under Billing</Link>, shows what it includes and
            how much of it you have used.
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
            been reached: a new day starts at midnight in the time zone you set in{" "}
            <Link href="/settings?section=delivery">Settings, under Delivery</Link>. Quiet hours never hold
            replies to comments and messages. The automation&apos;s own page lists messages that
            didn&apos;t go out, and why.
          </>
        ),
      },
      {
        q: "The reply worked once and then stopped for the same person.",
        a: (
          <>
            Check whether the automation is set to reply once per commenter, and whether the flow is a
            first-contact or follow-gated one - both are deliberately once-per-person. Otherwise you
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
            <Link href="/profile">My profile</Link> → Password &amp; sessions. Updating your password
            keeps your other devices signed in; &ldquo;Sign out all&rdquo; invalidates every session
            across all devices, including the one you&apos;re using.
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
            Contact exports live with your contacts when your plan includes exports. For deletion, see{" "}
            <a href="/data-deletion">Data deletion</a> - it covers both the self-serve route and
            an owner-initiated request, and returns a confirmation code to keep.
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
