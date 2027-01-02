-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for Migration 722 — customer delete clears Scan to Pay contact details (#1764).
--
-- Drops public.svc_erase_scan_to_pay_contacts(uuid, text). Nothing else was created or changed
-- by M722. Payments already cleared stay cleared (the keys are not restored: they were erased on
-- the customer's request). After rollback POST /api/customers/delete fails at that step with a 500
-- until the route change is reverted too, so roll back the app first.
-- Idempotent: running it twice leaves the same catalog.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
DROP FUNCTION IF EXISTS public.svc_erase_scan_to_pay_contacts(uuid, text);
DO $verify_r722$
BEGIN
  IF to_regprocedure('public.svc_erase_scan_to_pay_contacts(uuid,text)') IS NOT NULL THEN
    RAISE EXCEPTION 'M722 rollback verification FAILED: function still present';
  END IF;
END $verify_r722$;
COMMIT;
