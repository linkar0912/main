"use client";

import { Collapse } from "@/src/components/ui/collapse";
import { slidingThumbRef } from "@/src/components/ui/use-sliding-thumb";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Bot,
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
import { facebookPagesWaiting } from "./marketing/facebook-availability";
import { InstagramGlyph } from "./instagram-glyph";
import { CLOSED_WORKSPACE_DAYS } from "@/src/lib/auth/membership";
import { LINKAR_LINE_IN_WORDS, LINKAR_QUESTION } from "@/src/lib/automation/linkar-line";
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

/** A plan can leave the line out; as long as nothing says so, it is there. */
function WhenYourPlanLeavesItOut() {
  return useAccountIdentity().limits?.linkarLineEnabled === false ? <>Your plan leaves it out, so your messages go out without it.</> : null;
}

/** Something to paste into the terminal. It wraps, so that a phone shows all of it. */
function Command({ children }: { children: string }) {
  return <p><code translate="no" style={{ overflowWrap: "anywhere" }}>{children}</code></p>;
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
            A workspace for Instagram conversations{facebookPagesWaiting ? "" : " and Facebook Page comment automation"}. You write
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
            Instagram account{facebookPagesWaiting ? "" : " or Facebook Page"} in <Link href="/settings">Settings</Link>, open{" "}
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
            Everyone can build automations, sequences and tracked links, and answer people in the Inbox.
            Owners and admins also connect accounts, invite people, send broadcasts, export, set quiet
            hours and delete automations, sequences and links. Only the owner chooses and pays for the
            plan. Your own role is shown on <Link href="/profile">My profile</Link> and in the account
            menu at the top right.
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
      ...(facebookPagesWaiting ? [{
        q: "Can I connect a Facebook Page?",
        a: <>Not yet. {facebookPagesWaiting} Pages that are already connected keep replying.</>,
      }] : []),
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
            Capital letters, accents and punctuation don&apos;t matter, and only whole words count:
            &ldquo;price&rdquo; matches &ldquo;PRICE!!&rdquo; but not &ldquo;priceless&rdquo;. It works in
            every script, and in Indian languages a word also counts with its ending:
            &ldquo;किताब&rdquo; matches &ldquo;किताबें&rdquo;, and &ldquo;விலை&rdquo; matches
            &ldquo;விலையென்ன&rdquo;. For comments, <strong>More matching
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
            opts out, or if you remove it or change its wait first. If you only change its words, the
            ones already waiting go out with the new words. Keep the wait under 24 hours: Meta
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
            matches&rdquo;. With the same number a campaign goes first, then the ones that wait for a
            keyword before the ones that answer everything, and after that they go by name. An automation outside its dates is passed over, so the next one
            replies. Two things stay apart: a welcome message is sent as well as the answer to a first
            question, and a <strong>Any DM</strong> automation only replies when nothing else did.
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
      {
        q: `What is the “${LINKAR_QUESTION}” line under my messages?`,
        a: (
          <>
            <p>
              Direct messages that Linkar sends for you on Instagram end with an empty line and
              &ldquo;{LINKAR_LINE_IN_WORDS}&rdquo;: replies to comments and messages, links, follow-ups, sequences
              and broadcasts. The address is a link people can tap. In a message with buttons it is one more
              button, after yours. <WhenYourPlanLeavesItOut />
            </p>
            <p>
              It is not under public replies to comments, what you type in the Inbox, the answers to STOP and
              START, or a picture without words. On Facebook, Linkar only sends public replies, so there is no
              line there. A message with no room left for the line goes out without it: your own words are never
              cut. There is no switch for the line in the app.
            </p>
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
            Following alone sends nothing: Instagram doesn&apos;t tell Linkar about it. Ask them to tap the
            button in your message again, <strong>I followed</strong> unless you changed its text: Linkar then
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
            touching anything. <UntilEmailIsReady />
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
            continue the work. If the other app is down, Linkar tries again for about a day.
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
    id: "claude",
    title: "Connect Claude",
    blurb: "Tell Claude what you want and it does it here: what you need, making a key, and ending one.",
    icon: Bot,
    articles: [
      {
        q: "What is the Claude connection for?",
        a: (
          <>
            <p>
              Claude is an AI assistant made by Anthropic. Once it is connected, you tell it what you want in your
              own words, and it does it in this workspace. For example: &ldquo;Take the automation of my latest reel
              and make the same one for each of my other reels, each with its own link.&rdquo;
            </p>
            <p>
              What it makes are ordinary automations. You find them under{" "}
              <Link href="/automations">Automations</Link> and can change, pause or delete them there. Claude only
              acts when you ask it to: your automatic replies still follow the rules you saved, and it answers
              nobody by itself.
            </p>
          </>
        ),
      },
      {
        q: "What do I need for it?",
        a: (
          <>
            <p>
              <a href="https://claude.com/claude-code" target="_blank" rel="noreferrer">Claude Code</a> on your
              computer, and a Claude plan that includes it. The free Claude plan doesn&apos;t. You pay Anthropic for
              Claude; the connection is part of every Linkar plan and costs nothing extra.
            </p>
            <p>
              Another AI app works too, if it asks for an address and a key. You find both next to your new key,
              under <strong>Using another app than Claude Code?</strong> The claude.ai website and Claude&apos;s
              phone app can&apos;t be connected this way.
            </p>
          </>
        ),
      },
      {
        q: "How do I connect Claude?",
        a: (
          <>
            <ol>
              <li>
                On the computer where you use Claude Code, open{" "}
                <Link href="/settings?section=claude">Settings, under Claude</Link>.
              </li>
              <li>
                Keep the suggested name or write your own. Choose <strong>Look and make changes</strong> or{" "}
                <strong>Look only</strong>, and whether the key works for 30, 90 or 365 days. Press{" "}
                <strong>Make a key</strong>.
              </li>
              <li>Copy the command that appears. Your key is in it, and Linkar shows it only this once.</li>
              <li>
                Paste it into the terminal, not into a chat with Claude, and press Enter. Then press{" "}
                <strong>Done</strong> in Linkar.
              </li>
              <li>
                Type <code>claude</code> and press Enter to start Claude Code. Then tell it what you want. If it asks
                whether it may use linkar, allow it.
              </li>
            </ol>
            <p>The command looks like this, with your own key at the end:</p>
            <Command>{'claude mcp add --transport http --scope user linkar https://app.linkar.in/api/mcp --header "Authorization: Bearer <key>"'}</Command>
            <p>
              To check it, type <code>/mcp</code> in Claude Code: linkar should be listed as connected. If you have
              never used a terminal, follow{" "}
              <a href="https://code.claude.com/docs/en/terminal-guide" target="_blank" rel="noreferrer">Anthropic&apos;s guide for beginners</a>{" "}
              first.
            </p>
          </>
        ),
      },
      {
        q: "What can I ask Claude?",
        a: (
          <>
            <p>Say it as you would to a colleague. A few to start with:</p>
            <ul>
              <li>&ldquo;Make an automation for my next post: whoever comments PRICE gets the link to my price list.&rdquo;</li>
              <li>&ldquo;My shop has a new address. Change it in every automation that still sends the old one.&rdquo;</li>
              <li>&ldquo;Who wrote to me today and is still waiting for an answer? Draft a reply to each and show me before you send.&rdquo;</li>
              <li>&ldquo;Which automations sent the most replies in the last 30 days, and which sent none?&rdquo;</li>
              <li>&ldquo;Write a broadcast about my sale on Friday, and tell me how many people would get it.&rdquo;</li>
            </ul>
            <p>If more than one account is connected, say which one you mean.</p>
          </>
        ),
      },
      {
        q: "What can Claude do, and what can't it?",
        a: (
          <>
            <p>
              It can do most of what you can do here: make and change automations, answer people in the Inbox, look
              after contacts, sequences, broadcasts and tracked links, read your numbers, and change the
              workspace&apos;s settings and team. Your role, your plan&apos;s limits and Instagram&apos;s rules count
              for Claude too, and one key can make up to 300 changes an hour.
            </p>
            <p>
              Four things are only possible here in the app: paying or changing the plan, connecting an account,
              closing the workspace, and making keys.
            </p>
            <p>
              Before it sends a broadcast, deletes something or changes the team, Claude is told to show you what
              would happen and to wait for your yes. It can still get something wrong, and a message that went out
              can&apos;t be taken back, so look at what it made before you rely on it.
            </p>
          </>
        ),
      },
      {
        q: "What does “Look only” mean?",
        a: (
          <>
            <p>
              With a <strong>Look only</strong> key, Claude can look things up and answer your questions, but it
              can&apos;t change or send anything. That is enough for numbers and overviews. The choice stays with
              the key: if Claude should make changes after all, replace it with one for{" "}
              <strong>Look and make changes</strong>.
            </p>
          </>
        ),
      },
      {
        q: "How do I end a key, and what else ends it?",
        a: (
          <>
            <p>
              Press <strong>End</strong> next to it in <Link href="/settings?section=claude">Settings, under Claude</Link>,
              and confirm. It stops working at once, and what Claude made with it stays. Owners and admins can end
              anyone&apos;s key.
            </p>
            <p>
              A key also ends on its last day, when you set a new password, when you sign out everywhere, and when
              you leave the workspace.
            </p>
          </>
        ),
      },
      {
        q: "How do I replace a key?",
        a: (
          <>
            <p>
              Claude Code keeps one key for Linkar. When that key has ended, linkar shows as failed under{" "}
              <code>/mcp</code>. Make a new key, then take out the old one in the terminal:
            </p>
            <Command>claude mcp remove linkar --scope user</Command>
            <p>
              After that, paste the new command and start Claude Code again. If the terminal says that linkar
              already exists, the old key is still in there. And if the old key still works, end it in{" "}
              <Link href="/settings?section=claude">Settings, under Claude</Link>.
            </p>
          </>
        ),
      },
      {
        q: "How careful do I have to be with a key?",
        a: (
          <>
            <p>
              As careful as with your password. Whoever has the key can do in this workspace what you can do, or
              see what you can see if it is a <strong>Look only</strong> key. Give it to nobody: everyone on your
              team can make their own, up to 10 working keys each.
            </p>
            <p>
              Claude Code keeps the key on your computer, and the terminal remembers the command. End the key when
              the computer is lost or gets a new owner, or when you are not sure who has seen it.
            </p>
          </>
        ),
      },
      {
        q: "Where does the data go that Claude reads?",
        a: (
          <>
            <p>
              To Anthropic, the company that makes Claude, under your own agreement with it. That can include the
              names and messages of people who wrote to you. With another app, it goes to the company behind that
              app. Linkar itself doesn&apos;t send your data to an AI company for this: it only answers the app you
              connected. More about it is in the <a href="/privacy">privacy policy</a>.
            </p>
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
            including the one you&apos;re using. Both also end the keys you made for Claude. If you forgot
            your password, or only ever signed in with Google or Facebook, the same page emails you a link to
            choose one.
          </>
        ),
      },
      {
        q: "Why does my email say Unverified?",
        a: (
          <>
            The signup confirmation hasn&apos;t been completed. <Link href="/profile">My profile</Link>{" "}
            shows the status and a resend button (rate-limited, so wait a little between attempts).
            Open the link in that email to confirm that the address is yours.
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
                              {/* In one box: the answer sits in a column, where each bold word
                                  and link would otherwise get a row of its own. */}
                              <div>{article.a}</div>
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
