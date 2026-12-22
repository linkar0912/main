-- Somebody who said STOP stays opted out when their contact is deleted
-- (MessagingOptOut keeps it), so a contact that is created again starts opted
-- out. A trigger, like the ones for the username and the last message, because
-- contacts are created in several places.
CREATE OR REPLACE FUNCTION public.linkar_contact_opt_out_on_create()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  SELECT o."optedOutAt" INTO NEW."suppressedAt"
  FROM public."MessagingOptOut" o
  WHERE o."workspaceId" = NEW."workspaceId"
    AND o."instagramAccountId" = NEW."instagramAccountId"
    AND o."igScopedUserId" = NEW."igScopedUserId";
  IF FOUND THEN
    NEW."tags" := array_append(array_remove(NEW."tags", 'opted_out'), 'opted_out');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "AutomationContact_opt_out_on_create" ON "AutomationContact";
CREATE TRIGGER "AutomationContact_opt_out_on_create"
BEFORE INSERT ON "AutomationContact"
FOR EACH ROW
WHEN (NEW."suppressedAt" IS NULL)
EXECUTE FUNCTION public.linkar_contact_opt_out_on_create();
