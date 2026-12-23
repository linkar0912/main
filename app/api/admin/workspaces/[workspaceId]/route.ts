import { z } from "zod";

import { getAdminAccountsRepository } from "@/src/lib/admin/accounts-provider";
import { workspaceAuditSnapshot } from "@/src/lib/admin/audit-snapshots";
import { adminJson, adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { requireAdminRead, requireAdminWrite } from "@/src/lib/admin/request-guard";
import { updateAdminWorkspace } from "@/src/lib/admin/workspace-service";
import { readJson } from "@/src/lib/security/request-body";

const UpdateWorkspace = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  slug: z.string().trim().min(3).max(64).optional(),
  version: z.number().int().positive(),
}).strict().refine((input) => input.name !== undefined || input.slug !== undefined, "change_required");

export async function GET(request: Request, context: RouteContext<"/api/admin/workspaces/[workspaceId]">) {
  try {
    await requireAdminRead(request);
    const { workspaceId } = await context.params;
    const workspace = await getAdminAccountsRepository().getAdminWorkspace(workspaceId);
    return workspace ? adminJson({ data: workspace }) : adminJson({ error: "workspace_not_found" }, { status: 404 });
  } catch (error) {
    return adminRouteError(error, "workspace_unavailable");
  }
}

export async function PATCH(request: Request, context: RouteContext<"/api/admin/workspaces/[workspaceId]">) {
  try {
    const { workspaceId } = await context.params;
    const input = UpdateWorkspace.parse(await readJson(request));
    const guard = await requireAdminWrite(request, { action: "workspace.update", targetType: "workspace", targetId: workspaceId, workspaceId });
    const before = await workspaceAuditSnapshot(workspaceId);
    const workspace = await runAuditedAdminMutation(guard, () => updateAdminWorkspace(workspaceId, input), {
      before: before && { name: before.name, slug: before.slug, version: before.version },
      summarize: (result) => ({ id: result.id, name: result.name, slug: result.slug, status: result.status, version: result.version }),
    });
    return adminJson({ data: workspace });
  } catch (error) {
    return adminRouteError(error, "workspace_update_failed");
  }
}
