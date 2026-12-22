import { NextResponse } from "next/server";
import { requireManager } from "@/src/lib/auth/require-role";
import { entitlementErrorResponse } from "@/src/lib/entitlements/http";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { getRepository } from "@/src/lib/repository-provider";
import { csvCell } from "@/src/lib/format/csv";
import { csvDownload, csvId } from "@/src/lib/format/csv-stream";
import { replyExportRows } from "@/src/lib/reply-export";
import { consumeWorkspaceExport, exportRateLimitedResponse } from "@/src/lib/security/export-rate-limit";
import { localDay, localTime, workspaceTimeZone } from "@/src/lib/workspace-day";

export const runtime = "nodejs";

const CSV_HEADER = [
    "participant_id",
    "automation_id",
    "state",
    "matched_keyword",
    "media_id",
    "created_at",
    "delivered_at",
    "clicked_at",
    "instagram_username",
    // Appended so existing imports that rely on column order keep working.
    "automation_name",
    "person_id",
    "replies_sent",
    "time_zone",
];

// GET /api/insights/export - CSV for spreadsheets of everything the numbers are made of:
// one line per campaign comment, and one per other reply (state REPLY_SENT).
export async function GET(request: Request) {
    const guard = await requireManager(request);
    if (!guard.ok) return guard.error;
    const { workspaceId } = guard.session;

    try {
        await getEntitlementService().assertEntitled(workspaceId, "exports", 0);
    } catch (error) {
        return entitlementErrorResponse(error)
            ?? NextResponse.json({ error: "entitlement_check_failed" }, { status: 500 });
    }
    if (!(await consumeWorkspaceExport(workspaceId))) return exportRateLimitedResponse();

    const repository = getRepository();
    const automationId = new URL(request.url).searchParams.get("automationId") || undefined;
    if (automationId && !await repository.getAutomation(workspaceId, automationId)) {
        return new Response("Automation not found", { status: 404 });
    }
    const [automations, savedTimeZone] = await Promise.all([
        repository.listAutomations(workspaceId),
        repository.getSavedTimeZone(workspaceId),
    ]);
    const names = new Map(automations.map(({ id, name }) => [id, name]));
    const timeZone = workspaceTimeZone(savedTimeZone);
    const time = (at: string | undefined) => at && localTime(new Date(at), timeZone);

    async function* lines() {
        yield CSV_HEADER.join(",");
        for await (const row of replyExportRows(repository, workspaceId, { automationId })) {
            yield [
                csvId(row.id),
                csvId(row.automationId),
                csvCell(row.state ?? "REPLY_SENT"),
                csvCell(row.matchedKeyword),
                csvId(row.mediaId),
                csvCell(time(row.createdAt)),
                csvCell(time(row.deliveredAt)),
                csvCell(time(row.clickedAt)),
                csvCell(row.instagramUsername),
                csvCell(row.automationId && (names.get(row.automationId) ?? "Deleted automation")),
                csvId(row.personId),
                String(row.repliesSent),
                csvCell(timeZone),
            ].join(",");
        }
    }
    return csvDownload(`linkar-participants-${localDay(new Date(), timeZone)}.csv`, lines());
}
