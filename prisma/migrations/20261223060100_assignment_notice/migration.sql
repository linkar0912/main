-- Tells a teammate, in the app, that a chat was given to them. One row per
-- chat and teammate: giving it to them again renews the row, and opening the
-- chat sets "seenAt".
CREATE TABLE "AssignmentNotice" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "byUserId" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "seenAt" TIMESTAMP(3),

    CONSTRAINT "AssignmentNotice_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AssignmentNotice_contactId_userId_key" ON "AssignmentNotice"("contactId", "userId");
CREATE INDEX "AssignmentNotice_workspaceId_userId_seenAt_createdAt_idx" ON "AssignmentNotice"("workspaceId", "userId", "seenAt", "createdAt");

ALTER TABLE "AssignmentNotice" ADD CONSTRAINT "AssignmentNotice_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssignmentNotice" ADD CONSTRAINT "AssignmentNotice_contactId_workspaceId_fkey"
  FOREIGN KEY ("contactId", "workspaceId") REFERENCES "AutomationContact"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AssignmentNotice" ENABLE ROW LEVEL SECURITY;
