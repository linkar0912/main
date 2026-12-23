import { z } from "zod";

import { userAuditSnapshot } from "@/src/lib/admin/audit-snapshots";
import { adminJson, adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { readAdminUserId } from "@/src/lib/admin/ids";
import { requireAdminWrite } from "@/src/lib/admin/request-guard";
import { setAdminUserAccess } from "@/src/lib/admin/user-service";
import { AdminWorkspaceError } from "@/src/lib/admin/workspace-service";
import { readJson } from "@/src/lib/security/request-body";

const Command = z.object({ action: z.enum(["SUSPEND", "RESTORE", "REVOKE_LINKAR_SESSIONS", "BAN", "UNBAN"]) }).strict();

export async function POST(request: Request, context: RouteContext<"/api/admin/users/[userId]/access">) {
  try {
    const userId = readAdminUserId((await context.params).userId);
    if (!userId) return adminJson({ error: "user_not_found" }, { status: 404 });
    const input = Command.parse(await readJson(request));
    const guard = await requireAdminWrite(request, { action: `user.access.${input.action.toLowerCase()}`, targetType: "user", targetId: userId });
    const before = await userAuditSnapshot(userId);
    const data = await runAuditedAdminMutation(guard, async () => {
      if (!before) throw new AdminWorkspaceError(404, "user_not_found");
      return setAdminUserAccess(userId, { ...input, reason: guard.reason, actorUserId: guard.owner.userId });
    }, { before });
    return adminJson({ data });
  } catch (error) { return adminRouteError(error, "user_access_failed"); }
}
