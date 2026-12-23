import { z } from "zod";

import { adminJson, adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { requireAdminRead, requireAdminWrite } from "@/src/lib/admin/request-guard";
import { checkWorkspaceBilling, loadWorkspaceBilling, stopWorkspaceRenewal } from "@/src/lib/admin/workspace-billing";
import { readJson } from "@/src/lib/security/request-body";

const BillingCommand = z.object({ action: z.enum(["check", "stop_renewal"]) }).strict();

export async function GET(request: Request, context: RouteContext<"/api/admin/workspaces/[workspaceId]/billing">) {
  try {
    await requireAdminRead(request);
    const { workspaceId } = await context.params;
    return adminJson({ data: await loadWorkspaceBilling(workspaceId) });
  } catch (error) {
    return adminRouteError(error, "workspace_billing_unavailable");
  }
}

export async function POST(request: Request, context: RouteContext<"/api/admin/workspaces/[workspaceId]/billing">) {
  try {
    const { workspaceId } = await context.params;
    const { action } = BillingCommand.parse(await readJson(request));
    const guard = await requireAdminWrite(request, { action: `workspace.billing.${action}`, targetType: "workspace", targetId: workspaceId, workspaceId });
    const data = await runAuditedAdminMutation(
      guard,
      async () => action === "check" ? checkWorkspaceBilling(workspaceId) : { renewal: await stopWorkspaceRenewal(workspaceId) },
      { before: await loadWorkspaceBilling(workspaceId) },
    );
    return adminJson({ data });
  } catch (error) {
    return adminRouteError(error, "workspace_billing_failed");
  }
}
