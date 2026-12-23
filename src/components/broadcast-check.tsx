import type { BroadcastPreview } from "@/src/lib/automation/broadcast-start";
import { formatDateParts } from "@/src/lib/format-date";

/** What a broadcast would do, asked for before it is confirmed. Null: it could not be checked. */
export type BroadcastCheck = BroadcastPreview | "checking" | null;

/** With less than this share of the month's messages left, automatic replies may run dry. */
const FEW_MESSAGES_SHARE = 0.1;
const LONG_SEND_MS = 10 * 60_000;

export function countPeople(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "person" : "people"}`;
}

function countMessages(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "message" : "messages"}`;
}

/** "24 December, 10:00 am", in the viewer's own time. */
export function broadcastStartLabel(at: string | Date): string {
  return formatDateParts(at, { day: "numeric", month: "long", hour: "numeric", minute: "2-digit" });
}

/** The day the month's messages and broadcasts start again: "1 January". */
function nextMonthStart(at: Date): string {
  return formatDateParts(new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)), { day: "numeric", month: "long", timeZone: "UTC" });
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.round(minutes / 30) / 2;
  return `${hours.toLocaleString()} ${hours === 1 ? "hour" : "hours"}`;
}

/** Why there is no point in confirming, or null. */
export function broadcastBlocked(check: BroadcastCheck, now = new Date()): string | null {
  if (!check || check === "checking") return null;
  if (check.broadcastsLeft === 0) {
    return `You have used all ${check.broadcastsLimit?.toLocaleString()} broadcasts of this month. You can send the next one from ${nextMonthStart(now)}.`;
  }
  if (check.startsLater) return null;
  if (check.people === 0) {
    return "Nobody in this group messaged you in the last 24 hours, so there is no one to send it to right now. No broadcast was used.";
  }
  if (check.messagesLeft === 0) return "You have no messages left this month, so nobody would get it. No broadcast was used.";
  return null;
}

/** How many people get it and what it uses up, in plain sentences. `startLabel` is for a reader whose time zone is not this computer's. */
export function broadcastFacts(
  check: BroadcastPreview,
  askedFor: Date | null,
  now = new Date(),
  startLabel: (at: Date) => string = broadcastStartLabel,
): { facts: string[]; warnings: string[] } {
  const facts: string[] = [];
  const warnings: string[] = [];
  const startsAt = new Date(check.startsAt);
  const chosen = check.willMessage + check.outOfTime;
  const shortOfMessages = check.messagesLeft !== null && check.messagesLeft < Math.min(check.people, check.maximum);

  if (check.startsLater) {
    const heldByQuietHours = !askedFor || startsAt.getTime() - askedFor.getTime() > 60_000;
    facts.push(heldByQuietHours
      ? `Your quiet hours are on then, so it starts on ${startLabel(startsAt)}.`
      : `It starts on ${startLabel(startsAt)}.`);
    facts.push(`Its people are chosen when it starts: everyone in this group who messaged you in the 24 hours before, ${check.maximum.toLocaleString()} at most. Right now that would be ${countPeople(check.people)}.`);
  } else if (check.people > check.maximum && !shortOfMessages) {
    facts.push(`${countPeople(check.people)} can get it. One broadcast reaches the ${check.maximum.toLocaleString()} who wrote to you most recently.`);
  } else {
    facts.push(`${countPeople(check.people)} can get it right now.`);
  }

  if (check.messagesLeft !== null) {
    if (!check.startsLater) {
      facts.push(`It uses ${check.willMessage.toLocaleString()} of the ${countMessages(check.messagesLeft)} you have left this month.`);
    } else if (nextMonthStart(startsAt) === nextMonthStart(now)) {
      facts.push(`You have ${countMessages(check.messagesLeft)} left this month.`);
    }
  }
  const takesMs = Date.parse(check.endsAt) - startsAt.getTime();
  if (takesMs > LONG_SEND_MS) {
    facts.push(`Messages go out one at a time${check.heldByQuietHours ? " and wait during your quiet hours" : ""}, so it takes about ${duration(takesMs)}.`);
  }
  if (check.broadcastsLeft !== null) {
    facts.push(`You have ${check.broadcastsLeft.toLocaleString()} of ${check.broadcastsLimit?.toLocaleString()} broadcasts left this month. One is used only if somebody gets the message.`);
  }

  if (check.messagesLeft !== null && check.messagesLimit !== null) {
    const rest = check.messagesLeft - check.willMessage;
    const until = nextMonthStart(startsAt);
    if (shortOfMessages) warnings.push(`Your messages reach only ${chosen.toLocaleString()} of these ${countPeople(check.people)}.`);
    if (rest <= 0) {
      warnings.push(`This uses up every message you have left. Your automatic replies then stop until ${until}, unless you upgrade.`);
    } else if (rest < check.messagesLimit * FEW_MESSAGES_SHARE) {
      warnings.push(`Only ${countMessages(rest)} would be left for your automatic replies until ${until}.`);
    }
  }
  if (check.outOfTime > 0) {
    warnings.push(`${check.startsLater ? "About " : ""}${countPeople(check.outOfTime)} would miss it: Instagram allows a message only within 24 hours of theirs, and that ends before their turn${check.heldByQuietHours ? " because your quiet hours come in between" : ""}.`);
  }
  return { facts, warnings };
}

export function BroadcastCheckText({ check, askedFor }: { check: BroadcastCheck; askedFor: Date | null }) {
  if (check === "checking") return <p>Checking how many people can get it…</p>;
  if (!check) return <p>We could not check how many people can get it. You can still go on.</p>;
  const blocked = broadcastBlocked(check);
  if (blocked) return <p><strong>{blocked}</strong></p>;
  const { facts, warnings } = broadcastFacts(check, askedFor);
  return (
    <>
      <p>{facts.join(" ")}</p>
      {warnings.length > 0 ? <p><strong>{warnings.join(" ")}</strong></p> : null}
    </>
  );
}
