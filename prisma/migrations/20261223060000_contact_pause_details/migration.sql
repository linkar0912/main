-- Who paused automations for a person, and when, so the inbox and the contact
-- window can say so. "automationsPausedUntil" and "automationsPausedReason"
-- stay as they are.
--
-- Nullable columns only (catalog-only, no table rewrite).
ALTER TABLE "AutomationContact"
ADD COLUMN IF NOT EXISTS "automationsPausedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "automationsPausedBy" TEXT;
