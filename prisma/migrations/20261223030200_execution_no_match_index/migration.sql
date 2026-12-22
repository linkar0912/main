-- Linkar used to write one AutomationExecution row for every automation an event
-- was not for. It no longer does, and the worker clears the old ones at night
-- (src/lib/automation/run-history-cleanup.ts). This partial index finds them
-- without reading the table, and is empty once they are gone. Partial indexes
-- cannot be declared in schema.prisma.
-- Built CONCURRENTLY so it never blocks live writes. This must stay the ONLY
-- statement in this file: CREATE/DROP INDEX CONCURRENTLY cannot run inside a
-- transaction block, and a multi-statement migration is sent as one.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "AutomationExecution_no_match_createdAt_idx"
ON "AutomationExecution"("createdAt") WHERE "status" = 'SKIPPED' AND "reason" = 'trigger did not match';
