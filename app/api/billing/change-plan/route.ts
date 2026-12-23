import { NextResponse } from "next/server";
import { z } from "zod";

import { requireBillingOwner } from "@/src/lib/billing/authorization";
import { billingErrorResponse, ShownSubscriptionSchema } from "@/src/lib/billing/http";
import { getBillingService } from "@/src/lib/billing/service";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

const ChangePlanSchema = z.object({
  plan: z.enum(["creator", "growth", "agency"]),
  interval: z.enum(["MONTHLY", "ANNUAL"]),
  when: z.enum(["now", "cycle_end"]),
  shown: ShownSubscriptionSchema,
}).strict();

export async function POST(request: Request): Promise<NextResponse> {
  const guard = await requireBillingOwner(request);
  if (!guard.ok) return guard.error;
  const parsed = ChangePlanSchema.safeParse(await readJson(request).catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid_request" }, { status: 422 });
  try {
    return NextResponse.json(await getBillingService().changePlan(
      guard.session.workspaceId,
      parsed.data.plan,
      parsed.data.interval,
      { when: parsed.data.when, shown: parsed.data.shown },
      guard.auditContext,
    ));
  } catch (error) {
    return billingErrorResponse(error);
  }
}

/** Drops a change that waits for the end of the paid period. */
export async function DELETE(request: Request): Promise<NextResponse> {
  const guard = await requireBillingOwner(request);
  if (!guard.ok) return guard.error;
  try {
    return NextResponse.json(await getBillingService().undoPlanChange(guard.session.workspaceId, guard.auditContext));
  } catch (error) {
    return billingErrorResponse(error);
  }
}
