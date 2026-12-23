import "server-only";

import { getServerEnv } from "@/src/lib/env";
import { formatDateParts } from "@/src/lib/format-date";
import { sendEmail } from "@/src/lib/mailer";

import type { WorkspaceKeySummary } from "./keys";

/**
 * Tells a member that a key was made in their name, in case it was not them.
 * Goes out only where an email account is set up; Settings lists the key
 * either way.
 */
export async function emailMemberAboutKey(email: string, key: WorkspaceKeySummary): Promise<void> {
  const env = getServerEnv();
  if (!env.emailApiKey || !env.emailFrom) return;
  const until = formatDateParts(key.expiresAt, { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
  await sendEmail({
    to: email,
    subject: "A new key for Claude in your Linkar workspace",
    body: [
      "Somebody signed in to Linkar as you made a key that lets Claude work in your workspace.",
      "",
      `Name: ${key.label}`,
      `What it may do: ${key.canWrite ? "look and make changes" : "look only"}`,
      `Works until: ${until}`,
      "",
      "If this was you, there is nothing to do.",
      `If it was not, end the key at ${new URL("/settings?section=claude", env.appUrl).href} and change your password.`,
    ].join("\n"),
    idempotencyKey: `workspace-key-created:${key.id}`,
  });
}
