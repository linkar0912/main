import type { AutomationRepository } from "../repository";
import { localDay, workspaceTimeZone } from "../workspace-day";

export type SendLimitContext = {
  automationId: string;
  repository: AutomationRepository;
  limit?: number;
  now?: Date;
  /** Owning workspace; its time zone decides when "today" starts. */
  workspaceId?: string;
  /** Explicit IANA timezone (skips the workspace lookup). */
  timezone?: string;
  /**
   * When the automation last replied to this person. The limit counts people:
   * someone who had a reply today has their place already. Asked only when
   * there is a limit.
   */
  lastReplyAt?: () => Promise<string | null | undefined>;
};

export type SendLimitReservation =
  | { allowed: true; utcDate: string; amount: number }
  | { allowed: false; reason: "daily_limit" };

function utcDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * The calendar date of `now` in `timezone` (YYYY-MM-DD), so "per day" means
 * the owner's day: a limit reached in the evening is over at their midnight.
 */
export function bucketDate(now: Date, timezone?: string | null): string {
  return localDay(now, workspaceTimeZone(timezone));
}

async function resolveTimezone(context: SendLimitContext): Promise<string | null> {
  if (context.timezone) return context.timezone;
  if (!context.workspaceId) return null;
  return context.repository.getSavedTimeZone(context.workspaceId).catch(() => null);
}

export async function reserveDailySendSlots(
  context: SendLimitContext,
  amount: number,
): Promise<SendLimitReservation> {
  const now = context.now ?? new Date();
  if (!context.limit || context.limit <= 0) {
    return { allowed: true, utcDate: utcDate(now), amount: 0 };
  }
  const [timezone, lastReplyAt] = await Promise.all([resolveTimezone(context), context.lastReplyAt?.()]);
  const date = bucketDate(now, timezone);
  if (lastReplyAt && bucketDate(new Date(lastReplyAt), timezone) === date) {
    return { allowed: true, utcDate: date, amount: 0 };
  }
  const allowed = await context.repository.claimAutomationSendSlots(
    context.automationId,
    date,
    amount,
    context.limit,
  );
  return allowed
    ? { allowed: true, utcDate: date, amount }
    : { allowed: false, reason: "daily_limit" };
}

export async function releaseDailySendSlots(
  context: Pick<SendLimitContext, "automationId" | "repository">,
  reservation: SendLimitReservation,
): Promise<void> {
  if (!reservation.allowed || reservation.amount === 0) return;
  await context.repository.releaseAutomationSendSlots(
    context.automationId,
    reservation.utcDate,
    reservation.amount,
  );
}

// Template variables available in reply texts: {username}, {keyword}.
// Unknown placeholders are left untouched so typos never corrupt a reply.
export function renderTemplate(text: string, variables: Record<string, string | undefined>): string {
  return text.replace(/\{(\w+)\}/g, (match, key: string) => variables[key] ?? match);
}
