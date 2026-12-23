import { renderTemplate } from "../automation/send-limits";
import type { FlowDefinition } from "../automation/types";

/**
 * What Instagram accepts, in Meta's own words (its messaging API and button
 * template pages, read 23 Dec 2026):
 * - "message": "must be UTF-8 and be a 1000 bytes or less". A Hindi letter
 *   takes three bytes and an emoji four, so far fewer than 1,000 of them fit.
 * - "withButton": the text above a button, "up to 640 characters".
 * - "button": the words on it, "20 character limit".
 */
const LIMITS = { message: 1_000, withButton: 640, button: 20 } as const;
export type TextKind = keyof typeof LIMITS;

const encoder = new TextEncoder();

function measure(text: string, kind: TextKind) {
  const sent = text.trim();
  const size = kind === "message" ? encoder.encode(sent).length : sent.length;
  // Said in letters like the ones typed: nobody counts in bytes.
  const perCharacter = sent ? size / [...sent].length : 1;
  return {
    left: Math.floor((LIMITS[kind] - size) / perCharacter),
    used: size / LIMITS[kind],
    about: perCharacter === 1 ? "" : "about ",
  };
}

const characters = (count: number) => (count === 1 ? "character" : "characters");

/** How many more characters like the ones already there fit; below zero, how many have to go. */
export function roomLeft(text: string, kind: TextKind = "message"): number {
  return measure(text, kind).left;
}

/** The sentence for a text Instagram would refuse, or null when it fits. */
export function tooLong(text: string, kind: TextKind = "message", what = "This message"): string | null {
  const { left, about } = measure(text, kind);
  if (left >= 0) return null;
  if (kind === "button") return `Button text must be ${LIMITS.button} characters or fewer.`;
  return `${what} is too long for Instagram. Remove ${about}${-left} ${characters(-left)}.`;
}

/** What to say under a text being written: nothing until the limit is near. */
export function lengthNote(text: string, kind: TextKind = "message"): { over: boolean; text: string } | null {
  const problem = tooLong(text, kind);
  if (problem) return { over: true, text: problem };
  const { left, used, about } = measure(text, kind);
  if (kind === "button" || used <= 0.8) return null;
  if (left === 0) return { over: false, text: "No more characters fit." };
  return { over: false, text: `${about ? "About " : ""}${left} more ${characters(left)} ${left === 1 ? "fits" : "fit"}.` };
}

/** The longest each placeholder gets: an Instagram name has up to 30 characters. */
const FILLED_IN = { username: "x".repeat(30), keyword: "x".repeat(30), media: "your post", post_link: "x".repeat(80) };

/** A text at its longest, so that nobody's message is refused because of their name. */
export function asSent(text: string): string {
  return renderTemplate(text, FILLED_IN);
}

/** `field` is the builder's name for where the text is written. */
export type LengthIssue = { field: string; message: string };

/**
 * Every text of an Instagram automation that would be refused. Asked when one
 * is saved, never when it runs or is switched on: one saved before this check
 * goes on as it is, and the builder says what to shorten.
 */
export function lengthIssues(definition: FlowDefinition): LengthIssue[] {
  const issues: LengthIssue[] = [];
  function check(field: string, what: string, text: string | undefined, kind: TextKind = "message") {
    const message = text && tooLong(kind === "button" ? text : asSent(text), kind, what);
    if (message) issues.push({ field, message });
  }

  if (definition.version === 2) {
    const { openingMessage, followGate, delivery } = definition;
    check("opening", "The first message", openingMessage.text, "withButton");
    openingMessage.textVariants?.forEach((text, index) => check("openingVariants", `Version ${index + 1}`, text, "withButton"));
    check("optIn", "", openingMessage.optInButtonLabel, "button");
    if (followGate.required) {
      check("notFollowing", "This message", followGate.notFollowingMessage, "withButton");
      check("recheck", "", followGate.recheckButtonLabel, "button");
    }
    check("deliveryText", "This message", delivery.text, "withButton");
    delivery.textVariants?.forEach((text, index) => check("deliveryVariants", `Version ${index + 1}`, text, "withButton"));
    check("deliveryButton", "", delivery.buttonLabel, "button");
    return issues;
  }

  definition.actions.forEach((action, index) => {
    const what = definition.actions.length > 1 ? `Message ${index + 1}` : "This message";
    if (action.type === "send_image") return check("actions", what, action.caption);
    // A link goes out as a button too, so both have the shorter limit.
    const hasButton = action.type === "send_link" || action.type === "send_button";
    check("actions", what, action.text, hasButton ? "withButton" : "message");
    if (action.type === "send_button") check("actions", "", action.buttonLabel, "button");
  });
  definition.followUps?.forEach((followUp, index) => {
    const hasButton = Boolean(followUp.buttonLabel && followUp.url);
    check("followUps", `Reminder ${index + 1}`, followUp.text, hasButton ? "withButton" : "message");
    check("followUps", "", followUp.buttonLabel, "button");
  });
  const capture = definition.emailCapture;
  if (capture) {
    check("email", "The question asking for their email", capture.promptText);
    check("email", "The thank-you message", capture.confirmationText);
    check("email", "The message if their reply isn’t an email", capture.retryText);
    capture.fields?.forEach((field, index) => check("email", `Question ${index + 1}`, field.question));
    // Without a word that stops the questions it is never sent, and the builder does not show it.
    if (capture.fields?.some((field) => field.exitKeywords?.length)) check("email", "The message when they stop", capture.exitText);
  }
  return issues;
}
