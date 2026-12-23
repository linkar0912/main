import { z } from "zod";

import { adminJson, adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { requireAdminWrite } from "@/src/lib/admin/request-guard";
import { RESUME_AUDIT_ACTION, resumeAdminWorkspaceAutomations } from "@/src/lib/admin/workspace-service";
import { readJson } from "@/src/lib/security/request-body";

const ResumeCommand = z.object({ version: z.number().int().positive() }).strict();

export async function POST(request: Request, context: RouteContext<"/api/admin/workspaces/[workspaceId]/automations/resume">) {
  try {
    const { workspaceId } = await context.params;
    const input = ResumeCommand.parse(await readJson(request));
    const guard = await requireAdminWrite(request, { action: RESUME_AUDIT_ACTION, targetType: "workspace", targetId: workspaceId, workspaceId });
    const result = await runAuditedAdminMutation(guard, () => resumeAdminWorkspaceAutomations(workspaceId, input.version), { before: { version: input.version } });
    return adminJson({ data: { resumed: result.resumed, overPlanLimit: result.overPlanLimit, accountDisconnected: result.accountDisconnected, version: result.version } });
  } catch (error) {
    return adminRouteError(error, "workspace_resume_failed");
  }
}
