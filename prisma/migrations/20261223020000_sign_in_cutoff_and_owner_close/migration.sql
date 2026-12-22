-- Additive only: the previous release keeps working while this is applied.

-- "Sign out everywhere" from this release on also refuses sessions that began
-- before it and were refreshed since. Older revocations leave this empty, so
-- nobody who is signed in when it ships is signed out by it.
ALTER TABLE "PlatformUserControl" ADD COLUMN "signInInvalidBefore" TIMESTAMP(3);

-- When and by whom a workspace was closed from Settings. Its data goes at
-- "deletionScheduledAt" unless the owner undoes it first.
ALTER TABLE "Workspace" ADD COLUMN "closedAt" TIMESTAMP(3), ADD COLUMN "closedByUserId" TEXT;
