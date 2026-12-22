-- Cancelling a broadcast stores the state CANCELLED on every message still
-- waiting, but the check from the ledger's first migration never allowed it.
-- The wider list holds everything the previous release writes too.
--
-- NOT VALID: the check is added without reading the table, so the exclusive
-- lock lasts only a moment however many rows there are. New and changed rows
-- are checked from here on; the next migration checks the existing ones.
ALTER TABLE "OutboundDelivery"
  DROP CONSTRAINT IF EXISTS "OutboundDelivery_state_check",
  ADD CONSTRAINT "OutboundDelivery_state_check" CHECK ("state" IN ('PENDING', 'CLAIMED', 'SENT', 'FAILED', 'UNKNOWN', 'CANCELLED')) NOT VALID;
