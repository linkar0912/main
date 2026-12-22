-- A short link the workspace deletes stays as a disabled row, so its clicks can
-- still be read and its public name cannot be taken by anyone else. "disabledAt"
-- alone cannot tell that apart from a link the owner console took offline.
ALTER TABLE "TrackedLink" ADD COLUMN "deletedAt" TIMESTAMP(3);
