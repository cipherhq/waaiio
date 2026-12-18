-- If installed, M641 must be rolled back first.
-- ═══════════════════════════════════════════════════════
-- Rollback for migration 628 (Waaiio Verify genuine check function, limit state and not-found ceiling).
--
-- Order: roll back the genuine-check app first (it calls svc_genuine_check), then this file, and only then
-- M627 (docs/ops/627-genuine-check-tables-rollback.sql).
-- Refused while a not-found ceiling or a ceiling change is recorded (a Waaiio admin's setting and its audit,
-- F25): export and clear them first, on the Owner's decision. The hour counters, the once-per-hour notices and
-- the silent misses are limit state only and are dropped with their rows (the limits start again).
-- 'invalid' promo attempts written by the ask-code pre-check stay: they are ordinary promo attempts.
-- M627's tables and rows are not touched. The private schema and its USAGE grant pre-date M628 and stay.
-- ═══════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.businesses IN SHARE ROW EXCLUSIVE MODE;
DO $m628_rollback$
BEGIN
  IF to_regclass('public.genuine_batch_jobs') IS NOT NULL THEN
    RAISE EXCEPTION 'M628 rollback refused: roll back M641 first';
  END IF;
  IF to_regclass('public.genuine_not_found_ceilings') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.genuine_not_found_ceilings) THEN
    RAISE EXCEPTION 'M628 rollback refused: a not-found ceiling is recorded';
  END IF;
  IF to_regclass('public.genuine_not_found_ceiling_changes') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.genuine_not_found_ceiling_changes) THEN
    RAISE EXCEPTION 'M628 rollback refused: a not-found ceiling change is recorded';
  END IF;
END $m628_rollback$;

DROP FUNCTION IF EXISTS public.svc_genuine_check(uuid, text, text, text, text, text, text);
DROP FUNCTION IF EXISTS public.svc_genuine_claim_notice(text, text);
DROP FUNCTION IF EXISTS public.svc_genuine_set_not_found_ceiling(uuid, uuid, integer);
DROP FUNCTION IF EXISTS private.genuine_check(uuid, text, text, text, text, text, text);
DROP FUNCTION IF EXISTS private.genuine_set_not_found_ceiling(uuid, uuid, integer);
DROP FUNCTION IF EXISTS private.genuine_claim_notice(text, text);
DROP FUNCTION IF EXISTS private.genuine_check_answer(text, uuid, uuid, boolean);

DROP TABLE IF EXISTS public.genuine_not_found_ceiling_changes;
DROP TABLE IF EXISTS public.genuine_not_found_ceilings;
DROP TABLE IF EXISTS public.genuine_silent_misses;
DROP TABLE IF EXISTS public.genuine_notices;
DROP TABLE IF EXISTS public.genuine_business_hours;
DROP TABLE IF EXISTS public.genuine_phone_hours;
COMMIT;
