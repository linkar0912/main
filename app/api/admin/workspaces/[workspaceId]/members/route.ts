import { z } from "zod";

import { membershipAuditSnapshot } from "@/src/lib/admin/audit-snapshots";
import { adminJson, adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { AdminUserId, readAdminUserId } from "@/src/lib/admin/ids";
import { requireAdminWrite } from "@/src/lib/admin/request-guard";
import { changeAdminWorkspaceMember, removeAdminWorkspaceMember } from "@/src/lib/admin/workspace-service";
import { readJson } from "@/src/lib/security/request-body";

const MemberCommand = z.object({
  action: z.enum(["ADD", "CHANGE_ROLE", "TRANSFER_OWNERSHIP"]),
  userId: AdminUserId,
  role: z.enum(["ADMIN", "MEMBER"]).optional(),
}).strict();

export async function POST(request: Request, context: RouteContext<"/api/admin/workspaces/[workspaceId]/members">) {
  try {
    const { workspaceId } = await context.params;
    const input = MemberCommand.parse(await readJson(request));
    const guard = await requireAdminWrite(request, { action: `workspace.member.${input.action.toLowerCase()}`, targetType: "workspace_member", targetId: input.userId, workspaceId });
    const member = await runAuditedAdminMutation(guard, () => changeAdminWorkspaceMember(workspaceId, input), { before: await membershipAuditSnapshot(workspaceId, input.userId) });
    return adminJson({ data: member });
  } catch (error) {
    return adminRouteError(error, "workspace_member_update_failed");
  }
}

export async function DELETE(request: Request, context: RouteContext<"/api/admin/workspaces/[workspaceId]/members">) {
  try {
    const { workspaceId } = await context.params;
    const userId = readAdminUserId(new URL(request.url).searchParams.get("userId") ?? "");
    if (!userId) return adminJson({ error: "invalid_user_id" }, { status: 422 });
    const guard = await requireAdminWrite(request, { action: "workspace.member.remove", targetType: "workspace_member", targetId: userId, workspaceId });
    return adminJson({ data: await runAuditedAdminMutation(guard, () => removeAdminWorkspaceMember(workspaceId, userId), { before: await membershipAuditSnapshot(workspaceId, userId) }) });
  } catch (error) {
    return adminRouteError(error, "workspace_member_remove_failed");
  }
}
