import { NextResponse } from "next/server";
import { z } from "zod";

import { BillingServiceError, type BillingErrorCode } from "./service";
import type { ShownSubscription } from "./subscription-words";

export const privateJsonHeaders = { "cache-control": "private, no-store" } as const;

/** What the page showed when the customer agreed. A page that does not send it can't change anything. */
export const ShownSubscriptionSchema = z.object({
  standing: z.enum(["running", "ending", "starting", "payment_failed", "paused", "ended"]),
  planId: z.string().max(100),
  interval: z.enum(["MONTHLY", "ANNUAL"]),
  paidThroughAt: z.string().max(40).nullable(),
}).strict() satisfies z.ZodType<ShownSubscription>;

/** What each refusal means for the person who asked, and the status it is sent with. */
const ERRORS: Record<BillingErrorCode, { status: number; message: string }> = {
  billing_not_configured: { status: 503, message: "Payments are not set up yet. Nothing was changed." },
  invalid_checkout_signature: { status: 401, message: "This payment report could not be checked." },
  subscription_conflict: { status: 409, message: "The subscription does not allow this at the moment. Refresh to see how it stands." },
  subscription_exists: { status: 409, message: "This workspace already has a subscription. Use Change plan to switch plans instead of starting a new checkout." },
  subscription_ending: { status: 409, message: "This subscription is set to end, so its plan cannot be changed. Start a new one instead." },
  same_plan: { status: 409, message: "This workspace is already on that plan." },
  plan_unavailable: { status: 409, message: "This plan is no longer offered." },
  payment_processing: { status: 409, message: "An earlier payment is still being confirmed. Do not pay again." },
  provider_unavailable: { status: 503, message: "Razorpay could not be reached. Nothing was changed. Try again in a few minutes." },
  provider_busy: { status: 503, message: "Razorpay is still working on an earlier request. Nothing was changed. Try again in a minute." },
  provider_refused: { status: 409, message: "Razorpay refused the request. Nothing was changed." },
  change_refused: { status: 409, message: "Razorpay could not change this subscription. Nothing was changed or charged." },
  view_outdated: { status: 409, message: "Things have changed since this page was opened. Nothing was changed or charged." },
  not_confirmed: { status: 503, message: "Razorpay has not confirmed this yet. It may have worked: refresh in a few minutes before you try again." },
};

export function billingErrorResponse(error: unknown): NextResponse {
  if (!(error instanceof BillingServiceError)) {
    return NextResponse.json({ error: "billing_failed" }, { status: 500 });
  }
  const { status, message } = ERRORS[error.code];
  return NextResponse.json({ error: error.code, message }, { status });
}
