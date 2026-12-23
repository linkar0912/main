import { z } from "zod";

import { workspaceAuditSnapshot } from "@/src/lib/admin/audit-snapshots";
import { adminJson, adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { requireAdminWrite } from "@/src/lib/admin/request-guard";
import { settleRenewalBeforeSuspending } from "@/src/lib/admin/workspace-billing";
import { setAdminWorkspaceLifecycle } from "@/src/lib/admin/workspace-service";
import { readJson } from "@/src/lib/security/request-body";

const LifecycleCommand = z.object({ action: z.enum(["SUSPEND", "RESTORE"]), version: z.number().int().positive(), stopRenewal: z.boolean().optional() }).strict();

export async function POST(request: Request, context: RouteContext<"/api/admin/workspaces/[workspaceId]/lifecycle">) {
  try {
    const { workspaceId } = await context.params;
    const { stopRenewal, ...input } = LifecycleCommand.parse(await readJson(request));
    const guard = await requireAdminWrite(request, { action: `workspace.${input.action.toLowerCase()}`, targetType: "workspace", targetId: workspaceId, workspaceId });
    const workspace = await runAuditedAdminMutation(guard, async () => {
      let renewal: Awaited<ReturnType<typeof settleRenewalBeforeSuspending>>;
      const changed = await setAdminWorkspaceLifecycle(workspaceId, {
        ...input,
        reason: guard.reason,
        actorUserId: guard.owner.userId,
        beforeSuspending: async () => { renewal = await settleRenewalBeforeSuspending(workspaceId, stopRenewal); },
      });
      return renewal ? { ...changed, renewal } : changed;
    }, { before: await workspaceAuditSnapshot(workspaceId) });
    return adminJson({ data: workspace });
  } catch (error) {
    return adminRouteError(error, "workspace_lifecycle_failed");
  }
}
