-- Additive only: the previous release keeps working while this is applied.
ALTER TABLE "AdminIncident"
  ADD COLUMN "notifiedSeverity" "AdminIncidentSeverity",
  ADD COLUMN "escalatedAt" TIMESTAMP(3);
