import { NextResponse } from "next/server";

import { requireBillingReader } from "@/src/lib/billing/authorization";
import { billingErrorResponse, privateJsonHeaders } from "@/src/lib/billing/http";
import { getBillingService } from "@/src/lib/billing/service";

export const runtime = "nodejs";

// POST /api/billing/refresh - the same answer as GET /api/billing, after asking
// Razorpay how the workspace's subscription and open checkouts stand. The page
// calls it while a payment or a change is being confirmed.
export async function POST(request: Request): Promise<NextResponse> {
  const guard = await requireBillingReader(request);
  if (!guard.ok) return guard.error;
  try {
    const data = await getBillingService().refreshBilling(guard.session.workspaceId, guard.role);
    return NextResponse.json({ data }, { headers: privateJsonHeaders });
  } catch (error) {
    return billingErrorResponse(error);
  }
}
