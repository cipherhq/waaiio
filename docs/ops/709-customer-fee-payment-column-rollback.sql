-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for M709 (the pass-on payment fee on the payment itself, S1/S2).
--
-- Reverses, in order:
--   • the two validate_fee_basis additions, in place and attribute-preserving (the optional
--     `customer_fee_amount` allowlist key and its positive-number validation block),
--   • the creation guard: its trigger on public.payments and the private function,
--   • the column and its CHECK.
--
-- M709 only APPENDED deterministic text to existing anchors in validate_fee_basis, so removing
-- exactly that text returns the function to its pre-M709 form — which is M689's, not M609's:
-- M689's `country` key is NOT touched here and must survive this rollback. Idempotent, and it
-- mirrors the M689/M687 rollback style.
--
-- ORDER MATTERS, and it is not a preference. Run this BEFORE M689's rollback, never after. M689's
-- rollback strips its `country` entry by matching the exact text it appended, and M709 appends its
-- own entry directly after that text, so while M709 is applied M689's strip no longer matches and
-- M689's rollback stops with "validate_fee_basis still has M689 text after strip". Measured, both
-- ways, on a full replay (PostgreSQL 17): M709 then M689 leaves the function exactly as M609 left
-- it; M689 then M709 is refused outright. Nothing is silently corrupted either way, but only one
-- order completes. Highest migration number first.
--
-- That ordering rule says WHEN to run M689's rollback relative to this file, not THAT you
-- should run it. Read its own header first: it carries a warning of its own about M690,
-- which has no rollback script. This file is independent of that: M709 can be rolled back on
-- its own, and reversing M709 never requires reversing M689.
--
-- Dropping the column destroys any figure stored in it. Nothing writes it today (no country carries
-- an allowed reading, B5, and no shop can be switched on, M706), so on any database this rollback
-- can reach, every row's value is empty. Check that before running it anywhere that is not:
--   SELECT count(*) FROM public.payments WHERE customer_fee_amount IS NOT NULL;
-- must be 0. Revert the app first, as with every migration here.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.m709_rewrite(p_sig text, p_def text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_oid oid; v_before record; v_after record;
BEGIN
  v_oid := p_sig::regprocedure;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
  EXECUTE p_def;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
  IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
     IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
    RAISE EXCEPTION 'M709 rollback: % lost an attribute', p_sig;
  END IF;
END $$;

-- 1. validate_fee_basis: strip the allowlist key and the validation block, and nothing else.
DO $rb709$
DECLARE v_def text; v_had_m689 boolean;
BEGIN
  -- Idempotent: nothing to do if the marker is already gone.
  IF (SELECT prosrc FROM pg_proc WHERE oid = 'public.validate_fee_basis()'::regprocedure) NOT LIKE '%M709%' THEN
    RETURN;
  END IF;
  v_def := pg_get_functiondef('public.validate_fee_basis()'::regprocedure);
  -- Whether M689's own additions are still in place, so the check below compares before with after
  -- rather than asserting they must be there: an operator who has already rolled M689 back is not
  -- doing anything wrong, and must not be stopped by this file.
  v_had_m689 := v_def LIKE '%M689%';
  v_def := replace(v_def,
    E',\n    ''customer_fee_amount'' /* M709 S2: optional, the payment fee the customer paid on this payment */',
    '');
  v_def := replace(v_def,
    E'-- M709 S2: customer_fee_amount, when present, is a positive number; the guard checks it against the column.\n'
    || E'    IF NEW.fee_basis ? ''customer_fee_amount'' AND (jsonb_typeof(NEW.fee_basis -> ''customer_fee_amount'') <> ''number''\n'
    || E'       OR (NEW.fee_basis ->> ''customer_fee_amount'')::numeric <= 0) THEN\n'
    || E'      RAISE EXCEPTION ''fee_basis.customer_fee_amount must be a positive number'';\n'
    || E'    END IF;\n    ',
    '');
  IF v_def LIKE '%M709%' OR v_def LIKE '%customer_fee_amount%' THEN
    RAISE EXCEPTION 'M709 rollback: validate_fee_basis still carries M709 text after the strip';
  END IF;
  -- Whatever M689 put there must survive: this rollback returns the function to the form it had
  -- before M709, which is M689's, not M609's.
  IF v_had_m689 AND v_def NOT LIKE '%M689%' THEN
    RAISE EXCEPTION 'M709 rollback: the strip removed M689 text, which it must never touch';
  END IF;
  PERFORM pg_temp.m709_rewrite('public.validate_fee_basis()', v_def);
END $rb709$;

-- 2. The creation guard.
DROP TRIGGER IF EXISTS payments_customer_fee_guard ON public.payments;
DROP FUNCTION IF EXISTS private.customer_fee_payment_guard();

-- 3. The column and its CHECK.
ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_customer_fee_amount_check;
ALTER TABLE public.payments DROP COLUMN IF EXISTS customer_fee_amount;

COMMIT;
