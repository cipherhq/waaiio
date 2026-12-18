-- If installed, M641 must be rolled back first.
-- Rollback of M627 (Waaiio Verify genuine check phase 1 tables). NOT a migration: copy into a new, reviewed
-- migration with its own number, catalog delta and Owner approval. Tested by
-- lib/__tests__/genuine-check-tables-627.pg.test.ts.
--
-- READ FIRST:
--   * Revert the genuine-check app first (and any later genuine-check migration, M628 onward, that uses these
--     tables). The feature ships switched off.
--   * M637 attaches a trigger to genuine_upload_batches and guards changes to businesses.bot_code.
--     Roll back M637 first; re-apply M627 before M637. This script refuses if the M637 objects remain.
--   * Refused while any genuine-check table holds a row: dropping them would lose brands' codes, checks and
--     customers' reports. Removing data is a separate Owner decision; this file never deletes a row.
BEGIN;

-- Match M637 install lock order before checking for its dependent objects.
LOCK TABLE public.businesses IN SHARE ROW EXCLUSIVE MODE;

DO $m627_rollback_guard$
DECLARE v_table text; v_has boolean;
BEGIN
  IF to_regclass('public.genuine_batch_jobs') IS NOT NULL THEN
    RAISE EXCEPTION 'M627 rollback refused: roll back M641 first';
  END IF;
  IF to_regclass('public.retired_bot_codes') IS NOT NULL
     OR to_regprocedure('private.trg_guard_genuine_bot_code()') IS NOT NULL
     OR to_regprocedure('private.trg_retire_bot_code_on_batch()') IS NOT NULL THEN
    RAISE EXCEPTION 'M627 rollback refused: roll back M637 first';
  END IF;
  FOREACH v_table IN ARRAY ARRAY['genuine_product_lines', 'genuine_upload_batches', 'genuine_item_codes',
    'genuine_checker_records', 'genuine_check_events', 'genuine_reports', 'genuine_age_confirmations',
    'genuine_line_daily_counts', 'genuine_business_daily_counts'] LOOP
    IF to_regclass(format('public.%I', v_table)) IS NOT NULL THEN
      -- Held until COMMIT, so no row can be written between this check and the drops.
      EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', v_table);
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I)', v_table) INTO v_has;
      IF v_has THEN
        RAISE EXCEPTION 'M627 rollback refused: public.% has rows', v_table;
      END IF;
    END IF;
  END LOOP;
END $m627_rollback_guard$;

DROP TABLE IF EXISTS public.genuine_business_daily_counts;
DROP TABLE IF EXISTS public.genuine_line_daily_counts;
DROP TABLE IF EXISTS public.genuine_age_confirmations;
DROP TABLE IF EXISTS public.genuine_reports;
DROP TABLE IF EXISTS public.genuine_check_events;
DROP TABLE IF EXISTS public.genuine_checker_records;
DROP TABLE IF EXISTS public.genuine_item_codes;
DROP TABLE IF EXISTS public.genuine_upload_batches;
DROP TABLE IF EXISTS public.genuine_product_lines;

COMMIT;
