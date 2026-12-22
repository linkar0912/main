-- Additive only: the previous release keeps working while this is applied.
-- username: the commenter's Instagram name, for {username} in later messages.
-- oncePerPersonKey: the person's one turn in a campaign (unique index: next file).
-- deliveryVariantLabel: which version of the link message went out.
ALTER TABLE "AutomationParticipant"
  ADD COLUMN "username" TEXT,
  ADD COLUMN "oncePerPersonKey" TEXT,
  ADD COLUMN "deliveryVariantLabel" TEXT;
