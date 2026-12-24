-- Rollback for M684 (Waaiio Verify warranty and registration storage, #1383 phase 2 slice 1).
-- Removes only what M684 added. M684 revokes nothing from any predecessor, so unlike
-- 649-genuine-rollout-maintenance-rollback.sql this file restores no grant: there is none to
-- restore. The slice that revokes the M649 line writers must re-grant them here instead.
-- Destructive: dropping the table discards stored warranty registrations.
BEGIN;
SET LOCAL lock_timeout='5s';

DROP FUNCTION IF EXISTS public.svc_genuine_create_line_684(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text);
DROP FUNCTION IF EXISTS public.svc_genuine_edit_line_684(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text);
DROP FUNCTION IF EXISTS private.genuine_service_create_line_684(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text);
DROP FUNCTION IF EXISTS private.genuine_service_edit_line_684(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text);
DROP FUNCTION IF EXISTS private.genuine_create_line_684(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text);
DROP FUNCTION IF EXISTS private.genuine_edit_line_684(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text);

DROP TABLE IF EXISTS public.genuine_warranty_registrations;

ALTER TABLE public.genuine_product_lines DROP CONSTRAINT IF EXISTS genuine_line_warranty_684;
ALTER TABLE public.genuine_product_lines
  DROP COLUMN IF EXISTS warranty_privacy_url,
  DROP COLUMN IF EXISTS warranty_months,
  DROP COLUMN IF EXISTS warranty_enabled;

DO $m684_rollback_verify$
BEGIN
  IF to_regclass('public.genuine_warranty_registrations') IS NOT NULL THEN
    RAISE EXCEPTION 'M684 rollback: registration table still present';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
               AND table_name='genuine_product_lines' AND column_name LIKE 'warranty\_%') THEN
    RAISE EXCEPTION 'M684 rollback: warranty columns still present';
  END IF;
  -- the predecessors M684 built over must be untouched and still granted
  IF NOT has_function_privilege('service_role',
        'public.svc_genuine_create_line_649(uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean)','EXECUTE') THEN
    RAISE EXCEPTION 'M684 rollback: the M649 line writers lost their grant';
  END IF;
  RAISE NOTICE 'M684 rollback: complete';
END
$m684_rollback_verify$;

COMMIT;
