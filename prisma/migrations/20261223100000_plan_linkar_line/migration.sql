-- Additive only: the previous release keeps working while this is applied.
-- Whether messages sent on this plan end with "Powered by Linkar". On for
-- every plan there is and every new one, until the owner switches it off.
ALTER TABLE "PlanDefinition" ADD COLUMN "linkarLineEnabled" BOOLEAN NOT NULL DEFAULT true;
