import { adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { requireAdminWrite } from "@/src/lib/admin/request-guard";
import { prepareAuditExport } from "@/src/lib/admin/audit/repository";
import { AuditExportFilterSchema } from "@/src/lib/admin/audit/query-schema";
import { auditCsvStream } from "@/src/lib/admin/audit/export";
import { readJson } from "@/src/lib/security/request-body";

export async function POST(request: Request) {
  try {
    const input = AuditExportFilterSchema.parse(await readJson(request));
    const context = await requireAdminWrite(request, { action: "audit.export", targetType: "audit", targetId: "filtered" });
    // Rows written from here on are left out, so the file has the number of rows that is logged.
    const now = new Date().toISOString();
    const filter = { ...input, to: input.to && Date.parse(input.to) < Date.parse(now) ? input.to : now };
    const prepared = await runAuditedAdminMutation(context, () => prepareAuditExport(filter), { summarize: ({ rowCount }) => ({ rowCount, filters: input }) });
    return new Response(auditCsvStream(prepared.batches()), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="linkar-audit-${now.slice(0, 10)}.csv"`, "cache-control": "private, no-store" } });
  } catch (error) {
    return adminRouteError(error, "audit_export_failed");
  }
}
