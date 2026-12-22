-- Two comments of one person that arrive together: this key decides which of
-- them gets the campaign's message. The column is new and empty, so the build
-- only has nulls to pass over and cannot find a duplicate.
-- Built CONCURRENTLY so it never blocks live writes. This must stay the ONLY
-- statement in this file: CREATE/DROP INDEX CONCURRENTLY cannot run inside a
-- transaction block, and a multi-statement migration is sent as one.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "AutomationParticipant_oncePerPersonKey_key"
ON "AutomationParticipant"("oncePerPersonKey");
