"use client";

import { ArrowUpRight, Check } from "lucide-react";
import { useMemo, useState, type CSSProperties } from "react";

import { BILLING_PLANS, FREE_BILLING_PLAN } from "@/src/lib/billing/catalog";
import { FacebookGlyph } from "../facebook-glyph";
import { InstagramGlyph } from "../instagram-glyph";
import { facebookPagesWaiting } from "./facebook-availability";
import { formatRupees, signupHref } from "./pricing-format";
import { usePricingInterval } from "./pricing-interval";
import { Reveal } from "./reveal";
import styles from "./pricing-page.module.css";

const plans = [FREE_BILLING_PLAN, ...Object.values(BILLING_PLANS)];

type Channel = "instagram" | "facebook";
type FinderStep = {
  id: string;
  label: string;
  question: string;
  hint: string;
  multiple?: true;
  /** Asked only when something on this channel was picked. */
  channel?: Channel;
  /** The plan limit the answer is about; without one, every plan has it. */
  limit?: "instagramConnectionLimit" | "facebookConnectionLimit" | "monthlyDeliveryLimit" | "memberLimit";
  /** `needs` is the most the answer can mean, so the plan always has room for it. */
  options: { id: string; label: string; needs?: number; channel?: Channel }[];
};

/**
 * Channels are only the ones Linkar runs: Instagram comments, DMs, and story
 * replies, and public replies to Facebook Page comments once Pages are open.
 * Messenger is not supported (see /support), so it is not offered here. Every
 * limit has one answer per plan; pricing-finder.test.tsx fails when the
 * billing catalog changes and these do not.
 */
export const finderSteps: FinderStep[] = [
  {
    id: "channels",
    label: "Channels",
    question: "Where do your conversations start?",
    hint: "Pick every channel you want Linkar to answer.",
    multiple: true,
    options: [
      { id: "ig-comments", label: "Instagram comments", channel: "instagram" },
      { id: "ig-dms", label: "Instagram DMs", channel: "instagram" },
      { id: "ig-stories", label: "Story replies", channel: "instagram" },
      ...(facebookPagesWaiting ? [] : [{ id: "fb-comments", label: "Facebook Page comments", channel: "facebook" as const }]),
    ],
  },
  {
    id: "accounts",
    label: "Accounts",
    question: "How many Instagram accounts do you run?",
    hint: "Every Instagram profile you connect counts as one.",
    channel: "instagram",
    limit: "instagramConnectionLimit",
    options: [
      { id: "one", label: "Just one", needs: 1 },
      { id: "two", label: "Two", needs: 2 },
      { id: "few", label: "Three to five", needs: 5 },
      { id: "several", label: "Six to ten", needs: 10 },
      { id: "many", label: "More than ten", needs: Infinity },
    ],
  },
  {
    id: "pages",
    label: "Pages",
    question: "How many Facebook Pages do you run?",
    hint: "Every Facebook Page you connect counts as one.",
    channel: "facebook",
    limit: "facebookConnectionLimit",
    options: [
      { id: "one", label: "Just one", needs: 1 },
      { id: "two", label: "Two", needs: 2 },
      { id: "few", label: "Three to five", needs: 5 },
      { id: "several", label: "Six to ten", needs: 10 },
      { id: "many", label: "More than ten", needs: Infinity },
    ],
  },
  {
    id: "volume",
    label: "Monthly replies",
    question: "How many replies go out each month?",
    hint: "Count every comment reply, direct message, and follow-up Linkar sends for you.",
    limit: "monthlyDeliveryLimit",
    options: [
      { id: "starter", label: "Under 1,000", needs: 1_000 },
      { id: "steady", label: "1,000 to 5,000", needs: 5_000 },
      { id: "busy", label: "5,000 to 25,000", needs: 25_000 },
      { id: "heavy", label: "25,000 to 50,000", needs: 50_000 },
      { id: "huge", label: "More than 50,000", needs: Infinity },
    ],
  },
  {
    id: "team",
    label: "Team",
    question: "Who works on this with you?",
    hint: "Seats decide who can build automations and read the conversations.",
    limit: "memberLimit",
    options: [
      { id: "solo", label: "Just me", needs: 1 },
      { id: "duo", label: "Me and one other", needs: 2 },
      { id: "small", label: "Three to five people", needs: 5 },
      { id: "large", label: "Six to ten people", needs: 10 },
      { id: "crew", label: "More than ten people", needs: Infinity },
    ],
  },
];

/** Sample threads for the finder preview: the conversation a visitor would
 *  actually see on the channel they picked, in Linkar's own bubble language.
 *  Facebook Page replies are public comment replies, so that sample answers
 *  in the comment thread rather than moving to an inbox. The people are
 *  placeholders that read as roles, never as someone's real account. */
const channelThreads: Record<string, { handle: string; channel: "instagram" | "facebook"; note: string; incoming: string; reply: string }> = {
  "ig-comments": { handle: "@your.follower", channel: "instagram", note: "Commented on your reel", incoming: "price?", reply: "Just sent the details to your DMs." },
  "ig-dms": { handle: "@new.customer", channel: "instagram", note: "Direct message", incoming: "Do you ship to Pune?", reply: "We do, in two to three days. Want the link?" },
  "ig-stories": { handle: "@story.viewer", channel: "instagram", note: "Replied to your story", incoming: "need this", reply: "It is live now. Here is the link." },
  "fb-comments": { handle: "Page visitor", channel: "facebook", note: "Commented on your Page post", incoming: "Is this still available?", reply: "Yes, it is! Every size is in stock this week." },
};

const defaultThread = { handle: "@yourhandle", channel: "instagram" as const, note: "Pick a channel to see it", incoming: "price?", reply: "Linkar answers here, in your voice." };

/** "1 Instagram account", "5 Facebook Pages". */
function countOf(value: number, one: string) {
  return `${value} ${one}${value === 1 ? "" : "s"}`;
}

/** The questions these answers lead to: accounts are asked about per channel. */
function stepsFor(channels: readonly string[]): FinderStep[] {
  const picked = finderSteps[0].options.filter((option) => channels.includes(option.id)).map((option) => option.channel);
  return finderSteps.filter((step) => !step.channel || (picked.length ? picked.includes(step.channel) : step.channel === "instagram"));
}

export function PlanFinder() {
  const interval = usePricingInterval();
  const [stepIndex, setStepIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [finished, setFinished] = useState(false);

  const steps = useMemo(() => stepsFor(answers.channels ?? []), [answers.channels]);
  const step = steps[stepIndex];
  const picked = answers[step.id] ?? [];
  const isLastStep = stepIndex === steps.length - 1;

  /** The smallest plan with room for every answer; undefined when none has. */
  const fitting = useMemo(() => plans.find((plan) => steps.every(({ id, limit, options }) =>
    !limit || options.every((option) => !answers[id]?.includes(option.id) || (option.needs ?? 0) <= plan[limit]),
  )), [answers, steps]);

  const recommended = fitting ?? plans[plans.length - 1];
  const answeredCount = steps.filter((entry) => (answers[entry.id] ?? []).length > 0).length;
  const thread = channelThreads[(answers.channels ?? [])[0] ?? ""] ?? defaultThread;

  function toggleOption(optionId: string) {
    setAnswers((current) => {
      const existing = current[step.id] ?? [];
      if (!step.multiple) return { ...current, [step.id]: existing[0] === optionId ? [] : [optionId] };
      return {
        ...current,
        [step.id]: existing.includes(optionId)
          ? existing.filter((value) => value !== optionId)
          : [...existing, optionId],
      };
    });
  }

  function restart() {
    setAnswers({});
    setStepIndex(0);
    setFinished(false);
  }

  return (
    <section className={styles.finder} id="plan-finder" aria-labelledby="plan-finder-title">
      <Reveal className={styles.finderCard}>
        <div className={styles.finderAsk}>
          <h2 className={styles.finderKicker} id="plan-finder-title">Find your plan</h2>

          {finished ? (
            <div className={styles.finderResult}>
              <p className={styles.finderResultLead}>Your plan</p>
              <p className={styles.finderResultPlan}>{recommended.name}</p>
              <p className={styles.finderResultPrice}>
                <strong>{formatRupees(interval === "ANNUAL" ? recommended.annualPaise : recommended.monthlyPaise)}</strong>
                <span>/{interval === "ANNUAL" ? "year" : "month"}</span>
              </p>
              <ul className={styles.finderResultFacts}>
                <li>
                  <Check size={16} aria-hidden="true" />
                  {recommended.monthlyDeliveryLimit.toLocaleString("en-IN")} deliveries a month
                </li>
                <li>
                  <Check size={16} aria-hidden="true" />
                  {recommended.automationLimit} automations across {countOf(recommended.instagramConnectionLimit, "Instagram account")}{facebookPagesWaiting ? "" : ` and ${countOf(recommended.facebookConnectionLimit, "Facebook Page")}`}
                </li>
                <li>
                  <Check size={16} aria-hidden="true" />
                  {recommended.memberLimit} {recommended.memberLimit === 1 ? "seat" : "seats"} in the workspace
                </li>
              </ul>
              {fitting ? null : (
                <p className={styles.finderHint}>{recommended.name} is our largest plan, and your answers go beyond it. <a className={styles.finderMore} href="/contact">Write to us</a> before you start.</p>
              )}
              <div className={styles.finderFoot}>
                <button className={styles.finderBack} type="button" onClick={restart}>Start over</button>
                <a className={styles.finderNext} href={signupHref(recommended.key, interval)}>
                  Start with {recommended.name}
                  <ArrowUpRight size={16} aria-hidden="true" />
                </a>
              </div>
            </div>
          ) : (
            <div className={styles.finderStep} key={step.id}>
              <ol className={styles.finderTrack} aria-label={`Step ${stepIndex + 1} of ${steps.length}`}>
                {steps.map((entry, index) => (
                  <li key={entry.id} data-state={index === stepIndex ? "current" : index < stepIndex ? "done" : "todo"}>
                    <span>{entry.label}</span>
                  </li>
                ))}
              </ol>

              <h3 className={styles.finderQuestion}>{step.question}</h3>
              <p className={styles.finderHint}>{step.hint}</p>

              <div className={styles.finderOptions} role="group" aria-label={step.label}>
                <p className={styles.finderOptionsLabel}>{step.label}</p>
                <div className={styles.finderChips}>
                  {step.options.map((option) => {
                    const selected = picked.includes(option.id);
                    return (
                      <button
                        className={styles.finderChip}
                        type="button"
                        key={option.id}
                        data-selected={selected || undefined}
                        aria-pressed={selected}
                        onClick={() => toggleOption(option.id)}
                      >
                        {option.channel === "instagram" ? <InstagramGlyph size={15} brand /> : null}
                        {option.channel === "facebook" ? <FacebookGlyph size={15} brand /> : null}
                        {option.label}
                        <span aria-hidden="true">{selected ? "✓" : "+"}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className={styles.finderFoot}>
                <button
                  className={styles.finderBack}
                  type="button"
                  onClick={() => setStepIndex((index) => Math.max(0, index - 1))}
                  disabled={stepIndex === 0}
                >
                  Back
                </button>
                <button
                  className={styles.finderNext}
                  type="button"
                  disabled={picked.length === 0}
                  onClick={() => (isLastStep ? setFinished(true) : setStepIndex((index) => index + 1))}
                >
                  {isLastStep ? "See my plan" : "Next step"}
                  <ArrowUpRight size={16} aria-hidden="true" />
                </button>
              </div>
            </div>
          )}
        </div>

        <aside className={styles.finderPreview} aria-label="Your answers so far">
          <figure className={styles.thread} aria-hidden="true">
            <figcaption className={styles.threadHead}>
              <span className={styles.threadAvatar}>{thread.handle.replace("@", "").charAt(0).toUpperCase()}</span>
              <span className={styles.threadWho}>
                <strong>{thread.handle}</strong>
                <span>{thread.note}</span>
              </span>
              {thread.channel === "instagram" ? <InstagramGlyph size={16} brand /> : <FacebookGlyph size={16} brand />}
            </figcaption>
            <p className={styles.threadIncoming}>{thread.incoming}</p>
            <p className={styles.threadReply}>{thread.reply}</p>
            <span className={styles.threadTyping}>
              <i /><i /><i />
            </span>
          </figure>

          <dl className={styles.previewStats}>
            {steps.map((entry, index) => {
              const values = (answers[entry.id] ?? [])
                .map((optionId) => entry.options.find((option) => option.id === optionId)?.label)
                .filter(Boolean);
              return (
                <div key={entry.id} data-filled={values.length > 0 || undefined} style={{ "--row": index } as CSSProperties}>
                  <dt>{entry.label}</dt>
                  <dd>{values.length > 0 ? values.join(", ") : "Not set yet"}</dd>
                </div>
              );
            })}
          </dl>

          <p className={styles.finderPreviewNote} aria-live="polite">
            {answeredCount === 0
              ? "Answer the questions and the right plan lands here."
              : `Looks like ${recommended.name} so far.`}
          </p>
        </aside>
      </Reveal>
    </section>
  );
}
