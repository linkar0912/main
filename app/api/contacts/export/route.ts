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
import { readContactFilter, readContactSearch, type ContactFilter } from "@/src/lib/contact-filter";
import { LEAD_STATUSES, type AutomationContactRecord, type AutomationRepository, type ContactSearch, type LeadStatus } from "@/src/lib/repository";

export const runtime = "nodejs";

const PAGE_SIZE = 1_000;
const HOUR_MS = 60 * 60 * 1_000;

type ContactsWanted = { leadStatus?: LeadStatus; search?: ContactSearch; filter?: ContactFilter };

/**
 * Every contact once, a page at a time, newest first. Somebody who writes
 * while the file is being made moves to the top, past what was already read,
 * so the last hour is read once more at the end.
 */
async function* contactPages(repository: AutomationRepository, workspaceId: string, only: ContactsWanted): AsyncGenerator<AutomationContactRecord[]> {
  const written = new Set<string>();
  const lastHour = new Date(Date.now() - HOUR_MS).toISOString();
  for (const since of ["", lastHour]) {
    let after: { lastSeenAt: string; id: string } | undefined;
    do {
      const page = await repository.listContactsByLeadStatus(workspaceId, { ...only, limit: PAGE_SIZE, ...(after ? { after } : {}) });
      yield page.filter((contact) => contact.lastSeenAt >= since && !written.has(contact.id));
      for (const contact of page) written.add(contact.id);
      const last = page.at(-1);
      after = last && page.length === PAGE_SIZE && last.lastSeenAt >= since ? { lastSeenAt: last.lastSeenAt, id: last.id } : undefined;
    } while (after);
  }
}

// GET /api/contacts/export - CSV of the complete workspace contact registry,
// or of the contacts that `leadStatus`, `q` and the filters of the contact
// list (contact-filter.ts) leave.
export async function GET(request: Request) {
  const guard = await requireManager(request);
  if (!guard.ok) return guard.error;
  const { session } = guard;
  const params = new URL(request.url).searchParams;
  const leadStatus = params.get("leadStatus") as LeadStatus | null;
  if (leadStatus && !LEAD_STATUSES.includes(leadStatus)) return NextResponse.json({ error: "Invalid lead status" }, { status: 400 });
  const { filter, error: wrongFilter } = readContactFilter(params);
  if (wrongFilter) return NextResponse.json({ error: wrongFilter }, { status: 400 });
  if (!(await consumeWorkspaceExport(session.workspaceId))) return exportRateLimitedResponse();

  try {
    await getEntitlementService().assertEntitled(session.workspaceId, "exports", 0);
  } catch (error) {
    return entitlementErrorResponse(error)
      ?? NextResponse.json({ error: "entitlement_check_failed" }, { status: 500 });
  }

  const repository = getRepository();
  const [answers, members, search] = await Promise.all([
    loadAnswerColumns(repository, session.workspaceId),
    repository.listMembers(session.workspaceId),
    readContactSearch(repository, session.workspaceId, params.get("q")),
  ]);
  const only = { ...(leadStatus ? { leadStatus } : {}), ...(search ? { search } : {}), ...(filter ? { filter } : {}) };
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
    for await (const rows of contactPages(repository, session.workspaceId, only)) {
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
