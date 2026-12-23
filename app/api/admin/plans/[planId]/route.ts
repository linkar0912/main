import { z } from "zod";

import { planAuditSnapshot } from "@/src/lib/admin/audit-snapshots";
import { adminJson, adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { bringBackAdminPlan, PlanValuesSchema, retireAdminPlan, updateAdminPlan } from "@/src/lib/admin/plan-service";
import { requireAdminWrite } from "@/src/lib/admin/request-guard";
import { readJson } from "@/src/lib/security/request-body";

const UpdatePlan = PlanValuesSchema.extend({ version: z.number().int().positive() });
const RetirePlan = z.object({ version: z.number().int().positive() }).strict();
const BringBackPlan = z.object({ action: z.literal("bring_back"), version: z.number().int().positive() }).strict();

export async function PATCH(request: Request, context: RouteContext<"/api/admin/plans/[planId]">) {
  try {
    const { planId } = await context.params; const input = UpdatePlan.parse(await readJson(request));
    const guard = await requireAdminWrite(request, { action: "plan.update", targetType: "plan", targetId: planId });
    return adminJson({ data: await runAuditedAdminMutation(guard, () => updateAdminPlan(planId, input), { before: await planAuditSnapshot(planId) }) });
  } catch (error) { return adminRouteError(error, "plan_update_failed"); }
}

export async function POST(request: Request, context: RouteContext<"/api/admin/plans/[planId]">) {
  try {
    const { planId } = await context.params; const input = BringBackPlan.parse(await readJson(request));
    const guard = await requireAdminWrite(request, { action: "plan.bring_back", targetType: "plan", targetId: planId });
    return adminJson({ data: await runAuditedAdminMutation(guard, () => bringBackAdminPlan(planId, input.version), { before: await planAuditSnapshot(planId) }) });
  } catch (error) { return adminRouteError(error, "plan_bring_back_failed"); }
}

export async function DELETE(request: Request, context: RouteContext<"/api/admin/plans/[planId]">) {
  try {
    const { planId } = await context.params; const input = RetirePlan.parse(await readJson(request));
    const guard = await requireAdminWrite(request, { action: "plan.retire", targetType: "plan", targetId: planId });
    return adminJson({ data: await runAuditedAdminMutation(guard, () => retireAdminPlan(planId, input.version), { before: await planAuditSnapshot(planId) }) });
  } catch (error) { return adminRouteError(error, "plan_retire_failed"); }
}
