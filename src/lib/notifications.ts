import { logger } from "./logger";
import { maskEmailAddress, sendEmail } from "./mailer";
import { getRepository } from "./repository-provider";
import type { MemberRecord } from "./repository";

// Owner/admin alerts are deduped in-process so a burst of blocked participants
// produces one email per key per window instead of one email per event. The
// worker process owns delivery, so this map lives where the sends happen.
const DEDUPE_TTL_MS = 20 * 60 * 60 * 1_000;
const MAX_DEDUPE_KEYS = 500;
const recentKeys = new Map<string, number>();

function pruneExpiredKeys(now: number): void {
  // Snapshot keys first; deleting the current entry during a for-of iteration
  // is well-defined per spec but skipping further entries is not, so collect
  // and then delete.
  const toDelete: string[] = [];
  for (const [candidate, expiresAt] of recentKeys) {
    if (expiresAt <= now) toDelete.push(candidate);
  }
  for (const key of toDelete) recentKeys.delete(key);
}

export function notificationRecentlySent(key: string, now = Date.now()): boolean {
  const expiresAt = recentKeys.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt > now) return true;
  recentKeys.delete(key);
  return false;
}

function rememberNotification(key: string, now: number): void {
  // Prune any expired entries before we touch the limit so a quiet period
  // does not force needless eviction.
  if (recentKeys.size >= MAX_DEDUPE_KEYS) {
    pruneExpiredKeys(now);
  }
  // Only run the cap check (and possibly the eviction) when we are actually
  // over the limit. A previous sweep may have left us exactly at it.
  if (recentKeys.size >= MAX_DEDUPE_KEYS) {
    // Insertion order is the original key arrival, so the first key is the
    // oldest - no need to sort. Drop just one entry; subsequent calls will
    // repeat the cap if the workspace keeps producing distinct dedupe keys.
    const oldest = recentKeys.keys().next().value;
    if (oldest !== undefined) recentKeys.delete(oldest);
  }
  recentKeys.set(key, now + DEDUPE_TTL_MS);
}

export function resetNotificationDedupeForTests(): void {
  recentKeys.clear();
}

/** The most people the mail service puts on one email. */
const MAX_RECIPIENTS_TOGETHER = 50;

/**
 * Emails every OWNER/ADMIN in the workspace once per dedupe window for the
 * given key. Never throws - alerting must not break event processing. Returns
 * whether it reached anybody.
 */
export async function notifyWorkspaceManagers(
  workspaceId: string,
  dedupeKey: string,
  subject: string,
  body: string,
  now = Date.now(),
): Promise<boolean> {
  return notifyManagers(workspaceId, dedupeKey, subject, body, now, (recipients) => recipients.map((to) => [to]));
}

/**
 * The same, as one email to all of them together: for good news such as a new
 * lead, which can come a thousand times a day. An account that needs action
 * goes to each manager on their own, so one bad address stops nobody else.
 */
export async function notifyManagersTogether(
  workspaceId: string,
  dedupeKey: string,
  subject: string,
  body: string,
  now = Date.now(),
): Promise<boolean> {
  return notifyManagers(workspaceId, dedupeKey, subject, body, now, (recipients) => [recipients.slice(0, MAX_RECIPIENTS_TOGETHER)]);
}

async function notifyManagers(
  workspaceId: string,
  dedupeKey: string,
  subject: string,
  body: string,
  now: number,
  /** The people on each email. */
  addressed: (recipients: string[]) => string[][],
): Promise<boolean> {
  if (notificationRecentlySent(dedupeKey, now)) {
    // Caller asked to suppress; log at debug so operators can confirm the
    // dedupe window is doing its job without flooding the log.
    logger.debug("workspace manager notification suppressed", { workspaceId, dedupeKey, subject });
    return false;
  }

  try {
    const members = await getRepository().listMembers(workspaceId);
    const recipients = members
      .filter((member: MemberRecord) => member.role === "OWNER" || member.role === "ADMIN")
      .map((member: MemberRecord) => member.email);
    if (recipients.length === 0) {
      rememberNotification(dedupeKey, now);
      return false;
    }

    // Send in parallel but log per-recipient failures so a misconfigured
    // email address (or a single transient SMTP error) does not silently
    // mask itself in the success path.
    const emails = addressed(recipients);
    const results = await Promise.allSettled(emails.map((to) => sendEmail({ to: to.length === 1 ? to[0] : to, subject, body })));
    let delivered = 0;
    for (const [index, result] of results.entries()) {
      // sendEmail reports provider and configuration failures as a result,
      // not a throw, so an undelivered result is a failure too.
      if (result.status === "fulfilled" && result.value.delivered) {
        delivered += emails[index].length;
        continue;
      }
      logger.warn("workspace manager notification send failed", {
        workspaceId,
        to: emails[index].map(maskEmailAddress).join(", "),
        subject,
        error: result.status === "rejected"
          ? result.reason instanceof Error ? result.reason.message : String(result.reason)
          : result.value.delivered ? undefined : result.value.reason,
      });
    }
    // Record the dedupe key only when at least one send went through; if
    // every recipient failed (e.g. the mailer is down), leave the key unset
    // so the next event can retry instead of blocking for the full window.
    if (delivered > 0) {
      rememberNotification(dedupeKey, now);
      logger.info("workspace manager notification sent", { workspaceId, subject, recipients: recipients.length, delivered });
      return true;
    }
    logger.error("workspace manager notification reached nobody", { workspaceId, subject, recipients: recipients.length, delivered: 0 });
    return false;
  } catch (error) {
    logger.error("workspace manager notification failed", {
      workspaceId,
      subject,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
