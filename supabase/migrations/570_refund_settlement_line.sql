-- ══════════════════════════════════════════════════════════
-- 570: One settlement line per refund of Waaiio-held money
--
-- A refund of a sale whose money Waaiio holds (platform_fees.is_direct_transfer
-- = false) now always writes one payout_adjustments line, keyed by the new
-- column refund_id, whatever the payout state:
--   * part refund: the sale's lines add up to -(total refunded so far); the
--     sale's fee row keeps its reduced Waaiio fee and the recorded provider fee;
--   * refund that brings the total refunded to the sale amount: the fee row is
--     marked refunded (as before) and the sale's lines add up to -(recorded
--     provider fee), so the merchant keeps that fee and Waaiio's fee is given
--     back;
--   * each new line is that target minus every earlier line of the sale, so
--     an earlier period-matched line is netted once.
-- The Waaiio fee reduction of part refunds is worked out from the total
-- refunded so far and rounded once to the cent (the merchant-tax path already
-- does this), so splitting a refund never changes the result.
-- The paid-period date match is removed: lines no longer depend on payouts.
-- The merchant-tax branch (tax_refund_id lines, tax ledger proof) is unchanged.
--
-- Also:
--   * payout_adjustments.refund_id (unique, references refunds); a line has
--     exactly one source (payout_id, tax_refund_id or refund_id); refund lines
--     are never linked to a payout; new trigger private.guard_refund_line
--     (no EXECUTE for any role) checks every refund line against its refund;
--   * service_role keeps SELECT and UPDATE(applied_to_payout_id) on
--     payout_adjustments; INSERT, DELETE and other UPDATE are revoked, so only
--     database functions write lines;
--   * service_role loses INSERT on business_payouts. Until the app creates
--     payouts through database functions, the app's period payout creation
--     fails closed. The owner-rights tax payout function keeps working.
-- public.force_settle_executed_transfer (staging only) is left as it is: its
-- line has no source, so the one-source check refuses it, as M532's check
-- already did. Its EXECUTE grant is removed by a later migration.
--
-- Refusal check: the migration stops (with counts only) if a fully refunded
-- held payment still carries an older-style line and no refund line, or a
-- succeeded held refund has no line at all. Other existing line kinds are
-- counted and left as they are.
--
-- Source pin: accounting_private.finalize_refund_accounting_modern(uuid) must
-- be the M550 body (sha256 of prosrc and md5 of its definition). Kind, SECURITY
-- DEFINER, search_path, owner and ACL are checked to be unchanged (DB-002).
-- Re-running the file changes nothing.
--
-- ROLLBACK: forward-only. A wrong line is corrected by a reviewed migration that
-- adds a balancing line (lines cannot be deleted, M500).
-- ══════════════════════════════════════════════════════════

-- ── 1. The refund_id column ──
ALTER TABLE public.payout_adjustments ADD COLUMN IF NOT EXISTS refund_id uuid;

DO $m570_columns$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass
                   AND conname = 'payout_adjustments_refund_id_key') THEN
    ALTER TABLE public.payout_adjustments ADD CONSTRAINT payout_adjustments_refund_id_key UNIQUE (refund_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass
                   AND conname = 'payout_adjustments_refund_id_fkey') THEN
    ALTER TABLE public.payout_adjustments ADD CONSTRAINT payout_adjustments_refund_id_fkey
      FOREIGN KEY (refund_id) REFERENCES public.refunds(id);
  END IF;
END $m570_columns$;

-- ── 2. Refusal check (counts only) ──
DO $m570_refusal$
DECLARE
  v_full_with_old_line bigint;
  v_refund_without_line bigint;
  v_other_lines bigint;
BEGIN
  -- Held payments refunded in full that still carry an older-style line
  -- (no refund or tax source) and were never settled by a refund line.
  SELECT count(*) INTO v_full_with_old_line
  FROM public.payments p
  WHERE (p.status = 'refunded' OR COALESCE(p.refund_amount, 0) >= p.amount)
    AND EXISTS (SELECT 1 FROM public.platform_fees f
                WHERE f.payment_id = p.id AND f.is_direct_transfer = false)
    AND EXISTS (SELECT 1 FROM public.payout_adjustments a
                WHERE a.payment_id = p.id AND a.tax_refund_id IS NULL AND a.refund_id IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.payout_adjustments a
                    WHERE a.payment_id = p.id AND a.refund_id IS NOT NULL);

  -- Succeeded refunds of held payments with no line for that payment at all.
  -- Refunds settled through the accounting-hold exception path are left out:
  -- they are checked by hand.
  SELECT count(*) INTO v_refund_without_line
  FROM public.refunds r
  WHERE r.status = 'success'
    AND EXISTS (SELECT 1 FROM public.platform_fees f
                WHERE f.payment_id = r.payment_id AND f.is_direct_transfer = false)
    AND NOT EXISTS (SELECT 1 FROM public.payout_adjustments a WHERE a.payment_id = r.payment_id)
    AND NOT EXISTS (SELECT 1 FROM public.refund_accounting_exceptions e WHERE e.refund_id = r.id);

  SELECT count(*) INTO v_other_lines
  FROM public.payout_adjustments a
  WHERE a.tax_refund_id IS NULL AND a.refund_id IS NULL;

  IF v_full_with_old_line > 0 OR v_refund_without_line > 0 THEN
    RAISE EXCEPTION 'M570 refused: % fully refunded held payment(s) with an older-style line, % succeeded held refund(s) with no line',
      v_full_with_old_line, v_refund_without_line;
  END IF;
  RAISE NOTICE 'M570: % existing line(s) without a refund source kept as they are', v_other_lines;
END $m570_refusal$;

-- ── 3. One source per line; refund lines never linked to a payout ──
ALTER TABLE public.payout_adjustments DROP CONSTRAINT IF EXISTS tax_adjustment_source_980;

DO $m570_checks$
DECLARE v_bad bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass
                   AND conname = 'payout_adjustment_one_source_570') THEN
    ALTER TABLE public.payout_adjustments ADD CONSTRAINT payout_adjustment_one_source_570
      CHECK (num_nonnulls(payout_id, tax_refund_id, refund_id) = 1) NOT VALID;
  END IF;
  SELECT count(*) INTO v_bad FROM public.payout_adjustments
  WHERE num_nonnulls(payout_id, tax_refund_id, refund_id) <> 1;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'M570 refused: % line(s) without exactly one source', v_bad;
  END IF;
  ALTER TABLE public.payout_adjustments VALIDATE CONSTRAINT payout_adjustment_one_source_570;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass
                   AND conname = 'refund_adjustment_unlinked_570') THEN
    ALTER TABLE public.payout_adjustments ADD CONSTRAINT refund_adjustment_unlinked_570
      CHECK (refund_id IS NULL OR applied_to_payout_id IS NULL);
  END IF;
END $m570_checks$;

-- ── 4. Refund line guard ──
CREATE OR REPLACE FUNCTION private.guard_refund_line()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.refund_id IS NOT NULL THEN RAISE EXCEPTION 'refund_line_append_only'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND (OLD.refund_id IS NOT NULL OR NEW.refund_id IS NOT NULL) AND
    (NEW.refund_id, NEW.business_id, NEW.payment_id, NEW.currency, NEW.amount, NEW.payout_id, NEW.tax_refund_id)
      IS DISTINCT FROM
    (OLD.refund_id, OLD.business_id, OLD.payment_id, OLD.currency, OLD.amount, OLD.payout_id, OLD.tax_refund_id) THEN
    RAISE EXCEPTION 'refund_line_identity_immutable';
  END IF;
  -- A refund line needs a succeeded (or provider-confirmed) refund of the same
  -- payment, shop and currency, without a merchant-tax allocation (those keep
  -- their tax_refund_id lines).
  IF NEW.refund_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.refunds r JOIN public.payments p ON p.id = r.payment_id
    WHERE r.id = NEW.refund_id AND r.payment_id = NEW.payment_id
      AND r.business_id = NEW.business_id AND p.business_id = NEW.business_id
      AND p.currency = NEW.currency
      AND r.status IN ('provider_success_unfinalized', 'success')
      AND r.tax_allocation IS NULL
  ) THEN
    RAISE EXCEPTION 'refund_line_refund_mismatch';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.guard_refund_line() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS guard_refund_line_570 ON public.payout_adjustments;
CREATE TRIGGER guard_refund_line_570 BEFORE INSERT OR UPDATE OR DELETE ON public.payout_adjustments
FOR EACH ROW EXECUTE FUNCTION private.guard_refund_line();

-- ── 5. Settlement: source pin, then the new body ──
DO $m570_pin$
DECLARE
  v_oid oid := to_regprocedure('accounting_private.finalize_refund_accounting_modern(uuid)');
  v_src text;
BEGIN
  IF v_oid IS NULL THEN RAISE EXCEPTION 'M570: finalize_refund_accounting_modern is missing'; END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = v_oid;
  IF v_src LIKE '%M570: one refund line%' THEN
    RETURN; -- already applied
  END IF;
  IF encode(sha256(convert_to(v_src, 'UTF8')), 'hex')
       IS DISTINCT FROM 'a4c36cb180d2579d4552f05283188b52d0ca97820d3d3e9ae1e721eb3a56b46f'
     OR md5(pg_get_functiondef(v_oid)) IS DISTINCT FROM 'c84766bd177399f35e8e16e4f4667bc4' THEN
    RAISE EXCEPTION 'M570: finalize_refund_accounting_modern source drift';
  END IF;
END $m570_pin$;

DROP TABLE IF EXISTS pg_temp.m570_before;
CREATE TEMP TABLE m570_before AS
SELECT p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace
FROM pg_proc p WHERE p.oid = 'accounting_private.finalize_refund_accounting_modern(uuid)'::regprocedure;

CREATE OR REPLACE FUNCTION accounting_private.finalize_refund_accounting_modern(p_refund_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_refund RECORD; v_payment RECORD;
  v_new_refund_amount NUMERIC; v_prior_refund_amount NUMERIC; v_is_fully_refunded BOOLEAN;
  v_fee_entity_col TEXT; v_fee_entity_val UUID;
  v_fee RECORD; v_fee_reduction NUMERIC;
  v_payment_currency VARCHAR(3);
  v_legacy_fee_id UUID;
  v_legacy_fee_count INTEGER;
  v_entity_payment_count INTEGER;
  v_linked_only BOOLEAN := false;
  v_linked_count integer;
  v_tax_prior_net numeric; v_tax_prior_gross numeric;
  v_tax_net numeric; v_tax_gross numeric; v_tax_basis jsonb;
  v_tax_percentage numeric; v_tax_flat numeric;
  v_tax_adjustment_target numeric; v_tax_adjustment_prior numeric;
  v_line_target numeric; v_line_prior numeric;
BEGIN
  SELECT r.* INTO v_refund FROM public.refunds r WHERE r.id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('finalized', false, 'reason', 'refund_not_found'); END IF;
  IF v_refund.status = 'success' THEN RETURN jsonb_build_object('finalized', true, 'reason', 'already_finalized'); END IF;
  IF v_refund.status != 'provider_success_unfinalized' THEN
    RETURN jsonb_build_object('finalized', false, 'reason', 'invalid_state', 'current_status', v_refund.status);
  END IF;

  SELECT p.* INTO v_payment FROM public.payments p WHERE p.id = v_refund.payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('finalized', false, 'reason', 'payment_not_found'); END IF;

  IF v_payment.business_id IS DISTINCT FROM v_refund.business_id THEN
    RAISE EXCEPTION 'refund_business_mismatch' USING ERRCODE='P0001';
  END IF;
  v_payment_currency := v_payment.currency;
  IF v_payment_currency IS NULL OR v_payment_currency !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'refund_currency_unclassified' USING ERRCODE='P0001';
  END IF;
  -- Advisory lock: serializes against confirm_manual_settlement for this business.
  PERFORM pg_advisory_xact_lock(hashtext('payout_settle:' || v_refund.business_id::text));

  IF v_payment.tax_allocation IS NOT NULL THEN
    IF v_refund.tax_allocation IS NULL OR v_payment.tax_fee_basis IS NULL THEN
      RAISE EXCEPTION 'tax_refund_fee_basis_required';
    END IF;
    v_tax_basis:=v_payment.tax_fee_basis;
    v_tax_net:=(v_tax_basis->>'netAmount')::numeric;
    v_tax_gross:=(v_tax_basis->>'grossAmount')::numeric;
    v_tax_percentage:=(v_tax_basis->>'percentageMinor')::numeric;
    v_tax_flat:=(v_tax_basis->>'flatMinor')::numeric;
    SELECT COALESCE(sum((tax_allocation->>'netAmount')::numeric),0),
      COALESCE(sum((tax_allocation->>'grossAmount')::numeric),0)
      INTO v_tax_prior_net,v_tax_prior_gross FROM public.refunds
      WHERE payment_id=v_payment.id AND status='success';
  END IF;

  v_prior_refund_amount := COALESCE(v_payment.refund_amount, 0);
  v_new_refund_amount := v_prior_refund_amount + v_refund.amount;
  v_is_fully_refunded := v_new_refund_amount >= v_payment.amount;

  UPDATE public.payments
  SET refund_amount = v_new_refund_amount, refund_reason = v_refund.reason,
      refunded_at = now(), refunded_by = v_refund.initiated_by,
      status = CASE WHEN v_is_fully_refunded THEN 'refunded'::public.payment_status ELSE status END
  WHERE id = v_refund.payment_id;

  IF v_is_fully_refunded AND v_payment.booking_id IS NOT NULL THEN
    UPDATE public.bookings SET deposit_status = 'refunded' WHERE id = v_payment.booking_id;
  END IF;
  IF v_is_fully_refunded AND v_payment.reservation_id IS NOT NULL THEN
    UPDATE public.reservations SET deposit_status = 'refunded' WHERE id = v_payment.reservation_id;
  END IF;

  -- Scope fee reversal to the original payment. Legacy fees with a NULL
  -- payment_id may be used only when there is exactly one fee and one payment
  -- for the same business and whitelisted entity. Do not backfill payment_id.
  IF v_payment.booking_id IS NOT NULL THEN
    v_fee_entity_col := 'booking_id'; v_fee_entity_val := v_payment.booking_id;
  ELSIF v_payment.invoice_id IS NOT NULL THEN
    v_fee_entity_col := 'invoice_id'; v_fee_entity_val := v_payment.invoice_id;
  ELSIF v_payment.order_id IS NOT NULL THEN
    v_fee_entity_col := 'order_id'; v_fee_entity_val := v_payment.order_id;
  END IF;

  IF EXISTS(SELECT 1 FROM public.merchant_accounting_holds WHERE business_id=v_refund.business_id AND active)
  AND EXISTS(SELECT 1 FROM public.platform_fees WHERE payment_id=v_payment.id AND is_direct_transfer=false) THEN
    SELECT count(*) INTO v_linked_count FROM public.platform_fees WHERE payment_id=v_payment.id;
    IF v_linked_count<>1 OR EXISTS(SELECT 1 FROM public.platform_fees WHERE payment_id=v_payment.id
      AND (business_id IS DISTINCT FROM v_refund.business_id OR is_direct_transfer IS DISTINCT FROM false)) THEN
      RAISE EXCEPTION 'refund_strict_linked_proof_required';
    END IF;
    IF v_fee_entity_col IS NOT NULL THEN
      EXECUTE format('SELECT count(*) FROM public.platform_fees WHERE %I=$1 AND (business_id IS DISTINCT FROM $2 OR is_direct_transfer IS DISTINCT FROM false)',v_fee_entity_col)
      INTO v_linked_count USING v_fee_entity_val,v_refund.business_id;
      IF v_linked_count<>0 THEN RAISE EXCEPTION 'refund_strict_linked_proof_required'; END IF;
    END IF;
    v_linked_only:=true;
  END IF;
  IF v_fee_entity_col IS NOT NULL AND NOT v_linked_only THEN
    EXECUTE format('SELECT COUNT(*) FROM public.payments WHERE business_id=$1 AND %I=$2',v_fee_entity_col)
      INTO v_entity_payment_count USING v_refund.business_id,v_fee_entity_val;
    EXECUTE format('SELECT COUNT(*),MIN(id::text)::uuid FROM public.platform_fees WHERE business_id=$1 AND %I=$2 AND payment_id IS NULL',v_fee_entity_col)
      INTO v_legacy_fee_count,v_legacy_fee_id USING v_refund.business_id,v_fee_entity_val;
    IF v_legacy_fee_count > 0 AND
       (v_legacy_fee_count <> 1 OR v_entity_payment_count <> 1) THEN
      RAISE EXCEPTION 'refund_fee_payment_provenance_required' USING ERRCODE='P0001';
    END IF;
  END IF;

  IF v_is_fully_refunded THEN
    UPDATE public.platform_fees SET fee_total=0,refunded_at=now()
    WHERE business_id=v_refund.business_id
      AND (payment_id=v_payment.id OR id=v_legacy_fee_id)
      AND refunded_at IS NULL;
  ELSE
    FOR v_fee IN SELECT id,fee_total,fee_percentage,fee_flat,transaction_amount
      FROM public.platform_fees
      WHERE business_id=v_refund.business_id
        AND (payment_id=v_payment.id OR id=v_legacy_fee_id)
        AND refunded_at IS NULL
    LOOP
      IF v_fee.transaction_amount > 0 THEN
        IF v_payment.tax_allocation IS NOT NULL THEN
          -- Allocate original charged components, not a fresh rate. Percentage
          -- follows refunded net; the existing proportional flat policy follows
          -- gross. Cumulative rounding reconciles exactly on the final refund.
          v_fee_reduction := (
            CASE WHEN v_tax_net=0 THEN 0 ELSE
              round((v_tax_prior_net+(v_refund.tax_allocation->>'netAmount')::numeric)*v_tax_percentage/v_tax_net)
                -round(v_tax_prior_net*v_tax_percentage/v_tax_net) END
            +round((v_tax_prior_gross+(v_refund.tax_allocation->>'grossAmount')::numeric)*v_tax_flat/v_tax_gross)
                -round(v_tax_prior_gross*v_tax_flat/v_tax_gross)
          )/100;
        ELSE
          -- M570: one refund line. The reduction is worked out from the total
          -- refunded so far and rounded once to the cent, so several part
          -- refunds take off exactly what one refund of their sum would.
          -- (M550: cent rounding is kept; this marker lets M550 re-run as a no-op.)
          v_fee_reduction := ROUND(
              (v_fee.fee_percentage / 100.0 * v_new_refund_amount)
              + (v_fee.fee_flat::NUMERIC * v_new_refund_amount / v_fee.transaction_amount), 2)
            - ROUND(
              (v_fee.fee_percentage / 100.0 * v_prior_refund_amount)
              + (v_fee.fee_flat::NUMERIC * v_prior_refund_amount / v_fee.transaction_amount), 2);
        END IF;
        UPDATE public.platform_fees
        SET fee_total=GREATEST(0,fee_total-v_fee_reduction)
        WHERE id=v_fee.id;
      END IF;
    END LOOP;
  END IF;

  IF EXISTS (SELECT 1 FROM public.platform_fees f WHERE
    (f.payment_id=v_payment.id OR f.id=v_legacy_fee_id)
    AND f.business_id=v_refund.business_id AND f.is_direct_transfer=false) THEN
    IF v_payment.tax_allocation IS NOT NULL THEN
      -- Partial refunds retain the fee row, so remove refunded gross once.
      -- Full refunds exclude that row entirely; only the retained gateway cost
      -- remains a liability. Reconcile by append-only delta, including reversals
      -- of earlier partial-refund adjustments when the final refund completes.
      IF v_is_fully_refunded THEN
        SELECT -COALESCE(sum(f.gateway_fee),0) INTO v_tax_adjustment_target
        FROM public.platform_fees f WHERE f.payment_id=v_payment.id
          AND f.business_id=v_refund.business_id AND f.is_direct_transfer=false;
      ELSE v_tax_adjustment_target := -v_new_refund_amount;
      END IF;
      SELECT COALESCE(sum(a.amount),0) INTO v_tax_adjustment_prior
      FROM public.payout_adjustments a WHERE a.payment_id=v_payment.id
        AND a.business_id=v_refund.business_id AND a.currency=v_payment_currency
        AND a.tax_refund_id IS NOT NULL;
      INSERT INTO public.payout_adjustments(business_id,payment_id,amount,reason,currency,tax_refund_id)
      VALUES(v_refund.business_id,v_payment.id,v_tax_adjustment_target-v_tax_adjustment_prior,
        'Tax refund settlement reconciliation',v_payment_currency,v_refund.id);
    ELSE
      -- Same settlement without merchant tax, whatever the payout state. A part
      -- refund keeps the fee row (with its reduced Waaiio fee), so the sale's
      -- lines add up to -(total refunded). A full refund excludes the fee row,
      -- so the sale's lines add up to -(recorded provider fee). The new line is
      -- that target minus every earlier non-tax line of the sale, including an
      -- older period-matched line.
      IF v_is_fully_refunded THEN
        SELECT -COALESCE(sum(f.gateway_fee),0) INTO v_line_target
        FROM public.platform_fees f WHERE (f.payment_id=v_payment.id OR f.id=v_legacy_fee_id)
          AND f.business_id=v_refund.business_id AND f.is_direct_transfer=false;
      ELSE v_line_target := -v_new_refund_amount;
      END IF;
      SELECT COALESCE(sum(a.amount),0) INTO v_line_prior
      FROM public.payout_adjustments a WHERE a.payment_id=v_payment.id
        AND a.business_id=v_refund.business_id AND a.currency=v_payment_currency
        AND a.tax_refund_id IS NULL;
      INSERT INTO public.payout_adjustments(business_id,payment_id,amount,reason,currency,refund_id)
      VALUES(v_refund.business_id,v_payment.id,v_line_target-v_line_prior,
        'Refund settlement',v_payment_currency,v_refund.id);
    END IF;
  END IF;
  UPDATE public.refunds SET status = 'success', finalized_at = now() WHERE id = p_refund_id;
  RETURN jsonb_build_object('finalized', true, 'fully_refunded', v_is_fully_refunded);
END;
$function$
;
REVOKE ALL ON FUNCTION accounting_private.finalize_refund_accounting_modern(uuid) FROM PUBLIC, anon, authenticated, service_role;

DO $m570_attributes$
DECLARE b record; a record;
BEGIN
  SELECT * INTO b FROM m570_before;
  SELECT p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace INTO a
  FROM pg_proc p WHERE p.oid = 'accounting_private.finalize_refund_accounting_modern(uuid)'::regprocedure;
  IF (a.prokind, a.prosecdef, a.proconfig, a.proowner, a.acl, a.pronamespace)
     IS DISTINCT FROM (b.prokind, b.prosecdef, b.proconfig, b.proowner, b.acl, b.pronamespace) THEN
    RAISE EXCEPTION 'M570: finalize_refund_accounting_modern lost an attribute';
  END IF;
END $m570_attributes$;
DROP TABLE pg_temp.m570_before;

-- ── 6. Grants ──
-- Lines are written only by database functions.
REVOKE ALL ON public.payout_adjustments FROM service_role;
GRANT SELECT ON public.payout_adjustments TO service_role;
GRANT UPDATE (applied_to_payout_id) ON public.payout_adjustments TO service_role;
-- Payouts are no longer created by the app directly.
REVOKE INSERT ON public.business_payouts FROM service_role;

-- ── 7. Verification ──
DO $m570_verify$
DECLARE v_fn oid := 'accounting_private.finalize_refund_accounting_modern(uuid)'::regprocedure;
        v_guard oid := 'private.guard_refund_line()'::regprocedure;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_fn AND prosecdef
                   AND proconfig = ARRAY['search_path=""'] AND prosrc LIKE '%M570: one refund line%') THEN
    RAISE EXCEPTION 'M570 verify: settlement function';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_guard AND prosecdef AND proconfig = ARRAY['search_path=pg_catalog']) THEN
    RAISE EXCEPTION 'M570 verify: guard function';
  END IF;
  IF has_function_privilege('service_role', v_fn, 'EXECUTE') OR has_function_privilege('anon', v_fn, 'EXECUTE')
     OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
     OR has_function_privilege('service_role', v_guard, 'EXECUTE') OR has_function_privilege('anon', v_guard, 'EXECUTE')
     OR has_function_privilege('authenticated', v_guard, 'EXECUTE') THEN
    RAISE EXCEPTION 'M570 verify: function EXECUTE exposed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.payout_adjustments'::regclass
                   AND tgname = 'guard_refund_line_570' AND tgfoid = v_guard AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'M570 verify: guard trigger';
  END IF;
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass AND convalidated
        AND conname IN ('payout_adjustments_refund_id_key', 'payout_adjustments_refund_id_fkey',
                        'payout_adjustment_one_source_570', 'refund_adjustment_unlinked_570')) <> 4
     OR EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass
                  AND conname = 'tax_adjustment_source_980') THEN
    RAISE EXCEPTION 'M570 verify: constraints';
  END IF;
  IF has_table_privilege('service_role', 'public.payout_adjustments', 'INSERT')
     OR has_table_privilege('service_role', 'public.payout_adjustments', 'DELETE')
     OR has_column_privilege('service_role', 'public.payout_adjustments', 'amount', 'UPDATE')
     OR has_table_privilege('service_role', 'public.business_payouts', 'INSERT') THEN
    RAISE EXCEPTION 'M570 verify: service_role still writes lines or payouts';
  END IF;
  RAISE NOTICE 'M570: refund settlement line installed';
END $m570_verify$;
