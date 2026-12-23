import { adminJson, adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { readAdminUserId } from "@/src/lib/admin/ids";
import { requireAdminWrite } from "@/src/lib/admin/request-guard";
import { sendAdminPasswordReset } from "@/src/lib/admin/user-service";
import { readJson } from "@/src/lib/security/request-body";

export async function POST(request: Request, context: RouteContext<"/api/admin/users/[userId]/reset">) {
  try {
    const userId = readAdminUserId((await context.params).userId);
    if (!userId) return adminJson({ error: "user_not_found" }, { status: 404 });
    const guard = await requireAdminWrite(request, { action: "user.password_reset", targetType: "user", targetId: userId });
    await readJson(request);
    return adminJson({ data: await runAuditedAdminMutation(guard, () => sendAdminPasswordReset(userId), { summarize: () => ({ userId, sent: true }) }) });
  } catch (error) { return adminRouteError(error, "password_reset_failed"); }
}
