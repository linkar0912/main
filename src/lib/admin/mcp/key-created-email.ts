import "server-only";

import type { PlatformOwnerIdentity } from "@/src/lib/admin/authorization";
import { getServerEnv } from "@/src/lib/env";
import { formatDateParts } from "@/src/lib/format-date";
import { sendEmail } from "@/src/lib/mailer";

import type { AdminMcpKeySummary } from "./keys";

/**
 * Tells the owner that a key was made in their name, in case it was not them.
 * Goes out only where an email account is set up; the key is listed on the
 * Security page and in the audit log either way.
 */
export async function emailOwnerAboutKey(owner: PlatformOwnerIdentity, key: AdminMcpKeySummary): Promise<void> {
  const env = getServerEnv();
  if (!env.emailApiKey || !env.emailFrom) return;
  const when = (at: string) => formatDateParts(at, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
  await sendEmail({
    to: owner.email,
    subject: "A new Claude MCP key for the Linkar owner console",
    body: [
      "Somebody signed in as you created a key that lets Claude use the owner console.",
      "",
      `Name: ${key.label}`,
      `Access: ${key.scope === "WRITE" ? "read and write" : "read only"}`,
      `Created: ${when(key.createdAt)} (India)`,
      `Works until: ${when(key.expiresAt)} (India)`,
      "",
      "If this was you, there is nothing to do.",
      `If it was not, revoke the key at ${env.adminUrl}/admin/security and sign out everywhere from your profile.`,
    ].join("\n"),
    idempotencyKey: `mcp-key-created:${key.id}`,
  });
}
