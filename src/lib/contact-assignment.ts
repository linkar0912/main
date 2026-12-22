import { afterResponse } from "./after-response";
import { getServerEnv } from "./env";
import { DATE_LOCALE } from "./format-date";
import { sendEmail } from "./mailer";
import type { AutomationContactRecord, AutomationRepository, MemberRecord } from "./repository";

const DEFAULT_TIME_ZONE = "Asia/Kolkata";

/** "23 Dec 2026, 12:41 pm" on the workspace's own clock; India's when none is set. */
function workspaceTime(at: Date, timeZone: string | undefined): string {
  const format = (zone: string) => at.toLocaleString(DATE_LOCALE, {
    day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: zone,
  });
  try {
    return format(timeZone ?? DEFAULT_TIME_ZONE);
  } catch {
    return format(DEFAULT_TIME_ZONE);
  }
}

/** The line a handoff leaves under a contact's notes, so the reason is still there next week. */
export async function handoffNote(
  repository: AutomationRepository,
  workspaceId: string,
  input: { by: string; to?: string; reason: string; at: Date },
): Promise<string> {
  const window = await repository.getMessagingWindow(workspaceId).catch(() => null);
  const reason = input.reason.replace(/\s+/g, " ");
  return `${workspaceTime(input.at, window?.timezone)}: ${input.by} handed this chat ${input.to ? `to ${input.to}` : "over"}: ${reason}`;
}

/**
 * Tells a teammate that a chat is theirs now: in the app, and by email once
 * email is set up. Returns their address, or undefined when there is nobody
 * to tell (no owner, someone who left, or the person who did it).
 */
export async function tellNewOwner(
  repository: AutomationRepository,
  input: { contact: AutomationContactRecord; by: { userId: string; email: string }; members: MemberRecord[]; reason?: string; at: Date },
): Promise<string | undefined> {
  const { contact, by, members, reason, at } = input;
  const owner = members.find((member) => member.userId && member.userId === contact.assigneeUserId);
  if (!owner?.userId || owner.userId === by.userId) return undefined;
  await repository.recordAssignmentNotice({
    workspaceId: contact.workspaceId, contactId: contact.id, userId: owner.userId, byUserId: by.userId,
    ...(reason ? { reason } : {}), atIso: at.toISOString(),
  });

  const env = getServerEnv();
  if (env.emailApiKey && env.emailFrom) {
    const person = contact.instagramUsername ? `@${contact.instagramUsername}` : "someone on Instagram";
    afterResponse("chat assignment email", () => sendEmail({
      to: owner.email,
      subject: `Your chat now: ${person}`,
      body: [
        `${by.email} gave you the chat with ${person} in Linkar.`,
        ...(reason ? [`Why: ${reason}`] : []),
        `Open it: ${env.appUrl}/activity?contact=${encodeURIComponent(contact.id)}`,
      ].join("\n\n"),
      idempotencyKey: `chat-assigned:${contact.id}:${owner.userId}:${at.getTime()}`,
    }));
  }
  return owner.email;
}
