-- A broadcast chooses its people when it starts, not when it is saved.
-- Optional columns only: a broadcast saved before this keeps them empty and
-- goes out through the messages already queued for it.
ALTER TABLE "Broadcast"
  ADD COLUMN "startsAt" TIMESTAMP(3),
  ADD COLUMN "queuedAt" TIMESTAMP(3),
  ADD COLUMN "usageReleasedAt" TIMESTAMP(3),
  ADD COLUMN "closedReason" TEXT;

-- The worker looks for broadcasts that are due twice a minute.
CREATE INDEX "Broadcast_status_startsAt_idx" ON "Broadcast"("status", "startsAt");
