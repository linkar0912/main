-- Additive only: the previous release keeps working while this is applied.

-- The last day a payment is known to cover, apart from the dates in a failure
-- or pause event, and what was last asked of Razorpay without an answer.
ALTER TABLE "BillingSubscription"
  ADD COLUMN "paidThroughAt" TIMESTAMP(3),
  ADD COLUMN "paymentMethod" TEXT,
  ADD COLUMN "lastCheckedAt" TIMESTAMP(3),
  ADD COLUMN "unconfirmedAction" TEXT,
  ADD COLUMN "unconfirmedAt" TIMESTAMP(3);

-- A checkout keeps the payment the browser reported and the plan it was sold
-- on; "settledAt" means its Razorpay subscription can no longer be paid here.
ALTER TABLE "BillingCheckoutAttempt"
  ADD COLUMN "providerPlanId" TEXT,
  ADD COLUMN "paymentId" TEXT,
  ADD COLUMN "verifiedAt" TIMESTAMP(3),
  ADD COLUMN "lastCheckedAt" TIMESTAMP(3),
  ADD COLUMN "settledAt" TIMESTAMP(3);

-- A plan the owner gives, apart from the plan that is paid for. "overrideFloors"
-- lists the custom limits that are extras ("at least"); null keeps the old
-- meaning, where a custom limit replaces the plan's.
ALTER TABLE "WorkspaceEntitlement"
  ADD COLUMN "grantPlanId" TEXT,
  ADD COLUMN "overrideFloors" JSONB;
CREATE INDEX "WorkspaceEntitlement_grantPlanId_idx" ON "WorkspaceEntitlement"("grantPlanId");
ALTER TABLE "WorkspaceEntitlement" ADD CONSTRAINT "WorkspaceEntitlement_grantPlanId_fkey"
  FOREIGN KEY ("grantPlanId") REFERENCES "PlanDefinition"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- An account beyond the plan's limit stays connected but does not answer.
ALTER TABLE "InstagramConnection" ADD COLUMN "planLimitedAt" TIMESTAMP(3);
ALTER TABLE "FacebookPageConnection" ADD COLUMN "planLimitedAt" TIMESTAMP(3);
