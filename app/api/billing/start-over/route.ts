import { NextResponse } from "next/server";
import { z } from "zod";

import { requireBillingOwner } from "@/src/lib/billing/authorization";
import { billingErrorResponse, ShownSubscriptionSchema } from "@/src/lib/billing/http";
import { getBillingService } from "@/src/lib/billing/service";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

const StartOverSchema = z.object({
  plan: z.enum(["creator", "growth", "agency"]),
  interval: z.enum(["MONTHLY", "ANNUAL"]),
  shown: ShownSubscriptionSchema,
}).strict();

// POST /api/billing/start-over - ends the current subscription at once and
// opens a checkout for the wanted plan, for subscriptions Razorpay cannot
// change (UPI, eMandate) and for ones stuck on a failed payment.
export async function POST(request: Request): Promise<NextResponse> {
  const guard = await requireBillingOwner(request);
  if (!guard.ok) return guard.error;
  const parsed = StartOverSchema.safeParse(await readJson(request).catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid_request" }, { status: 422 });
  try {
    const { plan, interval, shown } = parsed.data;
    return NextResponse.json(await getBillingService().startOver(guard.session.workspaceId, plan, interval, shown, guard.auditContext));
  } catch (error) {
    return billingErrorResponse(error);
  }
}
