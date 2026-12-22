-- Additive only: the previous release keeps working while this is applied.

-- Meta has two ids for one Instagram account. Linkar stored the professional
-- account id; its deauthorize and data deletion callbacks may use the other.
ALTER TABLE "InstagramConnection" ADD COLUMN "appScopedUserId" TEXT;
-- One row per connected account, so a plain index is quick.
CREATE INDEX "InstagramConnection_appScopedUserId_idx" ON "InstagramConnection"("appScopedUserId");

-- Which workspace an account or Page belonged to before it was disconnected,
-- so that a deletion request that comes later still finds the data.
CREATE TABLE "DisconnectedMetaAccount" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "provider" "AutomationProvider" NOT NULL,
  "accountId" TEXT NOT NULL,
  "metaUserId" TEXT,
  "disconnectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DisconnectedMetaAccount_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DisconnectedMetaAccount_workspaceId_provider_accountId_key" ON "DisconnectedMetaAccount"("workspaceId", "provider", "accountId");
CREATE INDEX "DisconnectedMetaAccount_provider_accountId_idx" ON "DisconnectedMetaAccount"("provider", "accountId");
CREATE INDEX "DisconnectedMetaAccount_provider_metaUserId_idx" ON "DisconnectedMetaAccount"("provider", "metaUserId");

ALTER TABLE "DisconnectedMetaAccount" ADD CONSTRAINT "DisconnectedMetaAccount_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DisconnectedMetaAccount" ENABLE ROW LEVEL SECURITY;

-- A deletion request is written down first and worked on by the worker, so it
-- has to say whose data it is about and how far it got.
ALTER TABLE "DataDeletionRequest"
  ADD COLUMN "provider" "AutomationProvider",
  ADD COLUMN "metaUserId" TEXT,
  ADD COLUMN "accountIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "matchedAccounts" INTEGER,
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastAttemptAt" TIMESTAMP(3),
  ADD COLUMN "lastErrorCode" TEXT;
