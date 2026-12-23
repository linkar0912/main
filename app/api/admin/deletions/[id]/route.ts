import { z } from "zod";
import { adminJson, adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { requireAdminRead, requireAdminWrite } from "@/src/lib/admin/request-guard";
import { getDeletionJob } from "@/src/lib/admin/deletion/repository";
import { changeDeletionJob } from "@/src/lib/admin/deletion/service";
import { deletedWorkspaceId } from "@/src/lib/admin/deletion/target-schema";
import { readJson } from "@/src/lib/security/request-body";

const Input = z.object({ action: z.enum(["cancel", "retry"]) }).strict();

function jobSummary(job: NonNullable<Awaited<ReturnType<typeof getDeletionJob>>>) {
  return { targetKind: job.targetKind, targetId: job.targetId, state: job.state, currentStage: job.currentStage, progress: job.progress };
}

export async function GET(request: Request, context: RouteContext<"/api/admin/deletions/[id]">) {
  try { await requireAdminRead(request); const { id } = await context.params; const data = await getDeletionJob(id); return data ? adminJson({ data }) : adminJson({ error: "deletion_job_not_found" }, { status: 404 }); }
  catch (error) { return adminRouteError(error, "deletion_status_failed"); }
}

export async function PATCH(request: Request, route: RouteContext<"/api/admin/deletions/[id]">) {
  try {
    const { id } = await route.params; const input = Input.parse(await readJson(request));
    const context = await requireAdminWrite(request, { action: `deletion.${input.action}`, targetType: "deletion_job", targetId: id });
    const before = await getDeletionJob(id);
    const data = await runAuditedAdminMutation({ ...context, workspaceId: before ? deletedWorkspaceId({ kind: before.targetKind, id: before.targetId }) : undefined }, async () => {
      if (!before) throw Object.assign(new Error("deletion_job_not_found"), { status: 404, code: "deletion_job_not_found", publicMessage: "There is no deletion with this ID." });
      return changeDeletionJob(id, input.action, context);
    }, { before: before ? jobSummary(before) : undefined, summarize: (job) => job ? jobSummary(job) : null });
    return adminJson({ data });
  } catch (error) { return adminRouteError(error, "deletion_command_failed"); }
}
