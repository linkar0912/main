-- Answers people give to an automation's questions, each kept with the
-- question it answers, so they still make sense after the automation is
-- edited or deleted. "fields" (answers by field id) stays as it is; answers
-- collected before this are read from there.
--
-- Nullable column only (catalog-only, no table rewrite).
ALTER TABLE "AutomationContact"
ADD COLUMN IF NOT EXISTS "fieldAnswers" JSONB;
