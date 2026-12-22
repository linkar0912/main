import { NextResponse } from "next/server";

import { requireBillingReader } from "@/src/lib/billing/authorization";
import { getBillingService } from "@/src/lib/billing/service";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";

export const runtime = "nodejs";

// GET /api/billing/fix-payment - a link the owner opens in a new tab: goes on
// to Razorpay's page for the subscription, where an open amount can be paid or
// the card changed. It changes nothing here, so it needs no Origin check.
export async function GET(request: Request): Promise<NextResponse> {
  const guard = await requireBillingReader(request);
  if (!guard.ok) return guard.error;
  const billing = new URL("/settings?section=billing", getServerEnv().appUrl);
  if (guard.role !== "OWNER") return NextResponse.redirect(billing, 303);
  let page: string | null = null;
  try {
    page = await getBillingService().getPaymentPage(guard.session.workspaceId);
  } catch (error) {
    logger.warn("Razorpay's payment page could not be looked up", {
      workspaceId: guard.session.workspaceId, error: error instanceof Error ? error.message : String(error),
    });
  }
  if (!page) billing.searchParams.set("billing", "payment-page-unavailable");
  const response = NextResponse.redirect(page ?? billing, 303);
  response.headers.set("cache-control", "private, no-store");
  return response;
}
