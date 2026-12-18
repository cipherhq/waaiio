-- If installed, M641 must be rolled back first.
-- Rollback M637. Revert the app code that reads retired_bot_codes first.
-- Run this before any M627 rollback; restore M627 before re-applying M637.
-- Any authorized bot-code/batch repair must run at READ COMMITTED with normal trigger enforcement.
-- Never drop permanent retirement history. Once any row exists this rollback is refused.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.businesses, public.genuine_upload_batches IN ACCESS EXCLUSIVE MODE;
DO $m637_rollback$
BEGIN
  IF to_regclass('public.genuine_batch_jobs') IS NOT NULL THEN
    RAISE EXCEPTION 'M637 rollback refused: roll back M641 first';
  END IF;
  IF to_regclass('public.retired_bot_codes') IS NOT NULL THEN
    LOCK TABLE public.retired_bot_codes IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM public.retired_bot_codes) THEN
      RAISE EXCEPTION 'M637 rollback refused: retired bot-code reservations exist';
    END IF;
  END IF;
END $m637_rollback$;
DROP TRIGGER IF EXISTS trg_retire_bot_code_on_batch ON public.genuine_upload_batches;
DROP TRIGGER IF EXISTS trg_guard_genuine_bot_code ON public.businesses;
DROP FUNCTION IF EXISTS private.trg_retire_bot_code_on_batch();
DROP FUNCTION IF EXISTS private.trg_guard_genuine_bot_code();
DROP TABLE IF EXISTS public.retired_bot_codes;
COMMIT;
