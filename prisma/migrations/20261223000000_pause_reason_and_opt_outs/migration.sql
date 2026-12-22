-- Additive only: the previous release keeps working while this is applied.
ALTER TABLE "Automation" ADD COLUMN "pausedAt" TIMESTAMP(3), ADD COLUMN "pausedReason" TEXT;
ALTER TABLE "AutomationSequence" ADD COLUMN "pausedAt" TIMESTAMP(3), ADD COLUMN "pausedReason" TEXT;

CREATE TABLE "MessagingOptOut" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "instagramAccountId" TEXT NOT NULL,
  "igScopedUserId" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "optedOutAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MessagingOptOut_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MessagingOptOut_person_key" ON "MessagingOptOut"("workspaceId", "instagramAccountId", "igScopedUserId");
CREATE INDEX "MessagingOptOut_instagramAccountId_idx" ON "MessagingOptOut"("instagramAccountId");

ALTER TABLE "MessagingOptOut" ADD CONSTRAINT "MessagingOptOut_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MessagingOptOut" ENABLE ROW LEVEL SECURITY;
