import { z } from "zod";
import { adminJson, adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { requireAdminRead, requireAdminWrite } from "@/src/lib/admin/request-guard";
import { executeQueueCommand, listQueueFailedJobs } from "@/src/lib/admin/system/commands";
import { readJson } from "@/src/lib/security/request-body";
const Command = z.object({
  action: z.enum(["pause", "resume", "retry_failed_jobs", "discard_failed_jobs"]),
  jobIds: z.array(z.string().min(1).max(200)).max(100).optional(),
  // Discards every job that had failed by this time, instead of picked ones.
  failedBefore: z.iso.datetime().optional(),
}).strict().refine((command) => command.action === "discard_failed_jobs"
  ? Boolean(command.jobIds) !== Boolean(command.failedBefore)
  : command.failedBefore === undefined, { message: "Pick the jobs to discard, or a time, not both." });
export async function GET(request: Request, context: RouteContext<"/api/admin/system/queues/[queue]">) { try { await requireAdminRead(request); const { queue } = await context.params; return adminJson({ data: await listQueueFailedJobs(queue) }); } catch (error) { return adminRouteError(error, "queue_failed_jobs_unavailable"); } }
export async function PATCH(request: Request, context: RouteContext<"/api/admin/system/queues/[queue]">) { try { const { queue } = await context.params; const input = Command.parse(await readJson(request)); const guard = await requireAdminWrite(request, { action: `system.queue.${input.action}`, targetType: "queue", targetId: queue }); return adminJson({ data: await runAuditedAdminMutation(guard, () => executeQueueCommand(queue, input), input.action === "discard_failed_jobs" ? { before: { jobIds: input.jobIds, failedBefore: input.failedBefore } } : {}) }); } catch (error) { return adminRouteError(error, "queue_command_failed"); } }
