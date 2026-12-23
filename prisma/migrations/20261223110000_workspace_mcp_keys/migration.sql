CREATE TABLE "WorkspaceMcpKey" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "memberId" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "canWrite" BOOLEAN NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "tokenPrefix" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "lastUsedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  CONSTRAINT "WorkspaceMcpKey_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "WorkspaceMcpKey_expires_after_creation" CHECK ("expiresAt" > "createdAt")
);

CREATE UNIQUE INDEX "WorkspaceMcpKey_tokenHash_key" ON "WorkspaceMcpKey"("tokenHash");
CREATE INDEX "WorkspaceMcpKey_workspaceId_createdAt_idx" ON "WorkspaceMcpKey"("workspaceId", "createdAt");
CREATE INDEX "WorkspaceMcpKey_memberId_idx" ON "WorkspaceMcpKey"("memberId");

ALTER TABLE "WorkspaceMcpKey" ADD CONSTRAINT "WorkspaceMcpKey_memberId_fkey"
  FOREIGN KEY ("memberId") REFERENCES "WorkspaceMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WorkspaceMcpKey" ENABLE ROW LEVEL SECURITY;
