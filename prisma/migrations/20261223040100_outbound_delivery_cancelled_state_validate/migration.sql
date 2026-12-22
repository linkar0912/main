-- Checks the rows that were there before the wider check. On its own, so the
-- read of the whole table runs after the exclusive lock is released, under a
-- lock that lets messages keep going out.
ALTER TABLE "OutboundDelivery" VALIDATE CONSTRAINT "OutboundDelivery_state_check";
