import { NextResponse } from "next/server";
import { getRepository } from "@/src/lib/repository-provider";
import { requireManager } from "@/src/lib/auth/require-role";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { entitlementErrorResponse } from "@/src/lib/entitlements/http";
import { getServerEnv } from "@/src/lib/env";
import { instagramIdentityKey, resolveInstagramUsernames } from "@/src/lib/meta/username-resolver";
import { csvCell } from "@/src/lib/format/csv";
import { csvDownload, csvId } from "@/src/lib/format/csv-stream";
import { loadAnswerColumns } from "@/src/lib/contact-answers";
import { consumeWorkspaceExport, exportRateLimitedResponse } from "@/src/lib/security/export-rate-limit";
import type { AutomationContactRecord, AutomationRepository } from "@/src/lib/repository";

export const runtime = "nodejs";

const PAGE_SIZE = 1_000;
const HOUR_MS = 60 * 60 * 1_000;

/**
 * Every contact once, a page at a time, newest first. Somebody who writes
 * while the file is being made moves to the top, past what was already read,
 * so the last hour is read once more at the end.
 */
async function* contactPages(repository: AutomationRepository, workspaceId: string): AsyncGenerator<AutomationContactRecord[]> {
  const written = new Set<string>();
  const lastHour = new Date(Date.now() - HOUR_MS).toISOString();
  for (const since of ["", lastHour]) {
    let after: { lastSeenAt: string; id: string } | undefined;
    do {
      const page = await repository.listContactsByLeadStatus(workspaceId, { limit: PAGE_SIZE, ...(after ? { after } : {}) });
      yield page.filter((contact) => contact.lastSeenAt >= since && !written.has(contact.id));
      for (const contact of page) written.add(contact.id);
      const last = page.at(-1);
      after = last && page.length === PAGE_SIZE && last.lastSeenAt >= since ? { lastSeenAt: last.lastSeenAt, id: last.id } : undefined;
    } while (after);
  }
}

// GET /api/contacts/export - CSV of the complete workspace contact registry.
export async function GET(request: Request) {
  const guard = await requireManager(request);
  if (!guard.ok) return guard.error;
  const { session } = guard;
  if (!(await consumeWorkspaceExport(session.workspaceId))) return exportRateLimitedResponse();

  try {
    await getEntitlementService().assertEntitled(session.workspaceId, "exports", 0);
  } catch (error) {
    return entitlementErrorResponse(error)
      ?? NextResponse.json({ error: "entitlement_check_failed" }, { status: 500 });
  }

  const repository = getRepository();
  const [answers, members] = await Promise.all([
    loadAnswerColumns(repository, session.workspaceId),
    repository.listMembers(session.workspaceId),
  ]);
  const memberEmails = new Map(members.filter((member) => member.userId).map((member) => [member.userId!, member.email]));
  const header = [
    "contact_id",
    "email",
    "instagram_account_id",
    "instagram_user_id",
    "lead_status",
    "score",
    "tags",
    "assignee",
    "opted_out",
    "last_seen_at",
    "created_at",
    // Appended so existing imports that rely on column order keep working.
    "instagram_username",
    "assignee_email",
    // One column per question people answered; anyone can have typed these.
    ...answers.columns.map(csvCell),
  ];
  async function* lines() {
    yield header.join(",");
    for await (const rows of contactPages(repository, session.workspaceId)) {
      // Handles we already know (stored on the contact + lookup cache) - no
      // Meta calls, so a large export stays fast. Unknown handles are left blank.
      const usernames = await resolveInstagramUsernames({ identities: rows, events: [], apiVersion: getServerEnv().metaApiVersion });
      for (const contact of rows) {
        yield [
          csvCell(contact.id),
          csvCell(contact.email),
          csvId(contact.instagramAccountId),
          csvId(contact.igScopedUserId),
          csvCell(contact.leadStatus),
          String(contact.score),
          csvCell(contact.tags.join(";")),
          csvCell(contact.assigneeUserId),
          String(Boolean(contact.suppressedAt)),
          csvCell(contact.lastSeenAt),
          csvCell(contact.createdAt),
          csvCell(usernames.get(instagramIdentityKey(contact))),
          csvCell(contact.assigneeUserId ? memberEmails.get(contact.assigneeUserId) : undefined),
          ...answers.cells(contact).map(csvCell),
        ].join(",");
      }
    }
  }
  return csvDownload(`linkar-contacts-${new Date().toISOString().slice(0, 10)}.csv`, lines());
}
