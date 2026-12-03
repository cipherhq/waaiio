-- ══════════════════════════════════════════════════════════
-- 580: Refund emails, the switch-on email and the refund preview (read only)
--
-- Adds read-only functions for the app (EXECUTE for service_role only, through
-- public.svc_* invoker wrappers over private SECURITY DEFINER bodies with
-- search_path ''), so the app never works these figures out itself:
--   private.refund_preview      what a refund of an amount would do (W1, W2, W3, N2)
--   private.refund_debt_email   W13 or N32 for one refund that created or deepened a debt
--   private.switch_on_email     the one switch-on email for a shop and currency (W13, N32, N36)
--   private.fee_only_sales      the sales behind a fee-only debt, one row each (internal)
--   private.refund_done_effect  what a finished refund did to owed now (internal)
-- private.fee_only_allowance (M573) is restated as the sum of private.fee_only_sales,
-- so the refund gate and the emails read one source; its result is unchanged.
-- Email marks gain W10 (once per stopped payout, a payout_id column),
-- debt_checked (a refund checked when it happened, with payouts on: never
-- emailed later by the switch-on run) and switch_on_run (one platform row: the
-- switch-on run happens once ever, claimed atomically); the kind and target
-- checks are widened, business_id and currency may be empty only for the
-- platform row, and three unique indexes are added; the three M573 unique
-- indexes are kept. private.claim_email_mark and its wrapper are restated with
-- an optional p_payout_id (signature change: dropped and created again with the
-- same attributes and grants). Source pins as M579. No data is changed.
-- Re-running the file changes nothing.
-- ══════════════════════════════════════════════════════════

-- ── 1. Source pins (the M573 bodies) ──
DROP TABLE IF EXISTS pg_temp.m580_before;
CREATE TEMP TABLE m580_before AS
SELECT p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace, p.provolatile, p.prolang
FROM pg_proc p WHERE p.oid = 'private.fee_only_allowance(uuid,text,uuid)'::regprocedure;

DO $m580_pin$
DECLARE v_oid oid;
BEGIN
  v_oid := to_regprocedure('private.fee_only_allowance(uuid,text,uuid)');
  IF v_oid IS NULL THEN RAISE EXCEPTION 'M580: private.fee_only_allowance is missing'; END IF;
  IF NOT (SELECT prosrc LIKE '%M580: fee-only allowance%' FROM pg_proc WHERE oid = v_oid) THEN
    IF (SELECT encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') FROM pg_proc WHERE oid = v_oid)
         IS DISTINCT FROM '0b96cf2e305ce0623c30101d8451257e2f25700c7ed406871a80a78faae75d10'
       OR md5(pg_get_functiondef(v_oid)) IS DISTINCT FROM '266ad025c97c066571949f1ea6ccc20d' THEN
      RAISE EXCEPTION 'M580: private.fee_only_allowance source drift';
    END IF;
  END IF;

  v_oid := to_regprocedure('private.claim_email_mark(text,uuid,uuid,text)');
  IF v_oid IS NULL THEN
    -- Already restated by this file (re-run).
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('private.claim_email_mark(text,uuid,uuid,text,uuid)')
                     AND prosrc LIKE '%M580: claim an email mark%') THEN
      RAISE EXCEPTION 'M580: private.claim_email_mark is missing';
    END IF;
  ELSIF (SELECT encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') FROM pg_proc WHERE oid = v_oid)
          IS DISTINCT FROM '07b58e5d639c6aaa8fd31eb7a7edeb7541c66c44d91ebd7d4c08695a37728880'
        OR md5(pg_get_functiondef(v_oid)) IS DISTINCT FROM '9ddced3fd488dab140bf949e8e0d55b8' THEN
    RAISE EXCEPTION 'M580: private.claim_email_mark source drift';
  END IF;
END $m580_pin$;

-- ── 2. Email marks: W10, once per stopped payout ──
ALTER TABLE public.payout_email_marks ADD COLUMN IF NOT EXISTS payout_id uuid REFERENCES public.business_payouts(id);
ALTER TABLE public.payout_email_marks DROP CONSTRAINT IF EXISTS payout_email_marks_kind_check;
ALTER TABLE public.payout_email_marks ADD CONSTRAINT payout_email_marks_kind_check
  CHECK (kind IN ('W13', 'N32', 'N24', 'switch_on', 'W10', 'debt_checked', 'switch_on_run'));
-- Only the platform row (switch_on_run) has no shop and currency; the target check below keeps the rest.
ALTER TABLE public.payout_email_marks ALTER COLUMN business_id DROP NOT NULL;
ALTER TABLE public.payout_email_marks ALTER COLUMN currency DROP NOT NULL;
ALTER TABLE public.payout_email_marks DROP CONSTRAINT IF EXISTS payout_email_mark_target;
ALTER TABLE public.payout_email_marks ADD CONSTRAINT payout_email_mark_target CHECK (CASE kind
  WHEN 'switch_on_run' THEN refund_id IS NULL AND payout_id IS NULL AND business_id IS NULL AND currency IS NULL
  WHEN 'switch_on' THEN refund_id IS NULL AND payout_id IS NULL AND business_id IS NOT NULL AND currency IS NOT NULL
  WHEN 'W10' THEN refund_id IS NULL AND payout_id IS NOT NULL AND business_id IS NOT NULL AND currency IS NOT NULL
  ELSE refund_id IS NOT NULL AND payout_id IS NULL AND business_id IS NOT NULL AND currency IS NOT NULL END);
CREATE UNIQUE INDEX IF NOT EXISTS payout_email_marks_w10_580 ON public.payout_email_marks (payout_id) WHERE kind = 'W10';
CREATE UNIQUE INDEX IF NOT EXISTS payout_email_marks_checked_580 ON public.payout_email_marks (refund_id) WHERE kind = 'debt_checked';
CREATE UNIQUE INDEX IF NOT EXISTS payout_email_marks_switch_on_run_580 ON public.payout_email_marks ((true)) WHERE kind = 'switch_on_run';

-- ── 3. The sales behind a fee-only debt (one source for the gate and the emails) ──
-- Provider fees of full refunds of never-paid-out held sales whose completing
-- refund was made after the shop's debt may last have been cleared (M573's
-- boundary, unchanged), one row per sale with its completing refund.
-- p_refund_id is counted when it completes its sale.
CREATE OR REPLACE FUNCTION private.fee_only_sales(p_business_id uuid, p_currency text, p_refund_id uuid)
 RETURNS TABLE(payment_id uuid, refund_id uuid, refund_amount numeric, gateway_fee numeric)
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M580: the sales behind a fee-only debt, one row each.
#variable_conflict use_column
DECLARE v_boundary timestamptz;
BEGIN
  SELECT greatest(
    (SELECT max(b.created_at) FROM public.business_payouts b
      WHERE b.business_id = p_business_id AND b.currency = p_currency
        AND (b.status IN ('paid', 'processing', 'review_required') OR (b.status = 'approved' AND b.transfer_method IS NOT NULL)
             OR (b.status = 'rejected' AND b.withheld_at IS NOT NULL AND b.released_at IS NULL))),
    (SELECT max(f.created_at) FROM public.platform_fees f JOIN public.payments pay ON pay.id = f.payment_id
      WHERE f.business_id = p_business_id AND f.is_direct_transfer = false AND f.refunded_at IS NULL
        AND pay.business_id = p_business_id AND pay.currency = p_currency
        AND NOT EXISTS (SELECT 1 FROM public.refunds r WHERE r.payment_id = pay.id
          AND (r.id = p_refund_id
               OR (r.status = 'pending' AND (r.dispatched_at IS NOT NULL OR r.approved_at IS NOT NULL))
               OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval')))),
    (SELECT max(a.created_at) FROM public.payout_adjustments a
      WHERE a.business_id = p_business_id AND a.currency = p_currency AND a.write_off_id IS NOT NULL))
    INTO v_boundary;
  RETURN QUERY
  SELECT pay.id, c.id, c.amount, COALESCE(sum(f.gateway_fee), 0)
    FROM public.payments pay
    JOIN public.platform_fees f ON f.payment_id = pay.id AND f.business_id = p_business_id AND f.is_direct_transfer = false
    CROSS JOIN LATERAL (
      SELECT r.id, r.amount FROM public.refunds r
       WHERE r.payment_id = pay.id AND r.business_id = p_business_id
         AND r.created_at > COALESCE(v_boundary, '-infinity'::timestamptz)
         AND (
           -- Finished: the latest succeeded refund of a fully refunded sale.
           (r.status = 'success' AND COALESCE(pay.refund_amount, 0) >= pay.amount
            AND NOT EXISTS (SELECT 1 FROM public.refunds r2 WHERE r2.payment_id = pay.id AND r2.status = 'success'
                              AND (r2.created_at, r2.id) > (r.created_at, r.id)))
           -- Unfinished, waiting, approved, or this refund: it completes the sale.
           OR ((r.id = p_refund_id
                OR (r.status = 'pending' AND (r.dispatched_at IS NOT NULL OR r.approved_at IS NOT NULL))
                OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'))
               AND COALESCE(pay.refund_amount, 0) + r.amount >= pay.amount))
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT 1) c
   WHERE pay.business_id = p_business_id AND pay.currency = p_currency
     AND NOT private.sale_paid_out(pay.id)
   GROUP BY pay.id, c.id, c.amount;
END
$function$;

-- ── 4. Fee-only allowance (M573), restated as the sum of those sales ──
CREATE OR REPLACE FUNCTION private.fee_only_allowance(p_business_id uuid, p_currency text, p_refund_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M580: fee-only allowance since the shop's debt may last have been cleared (the sum of private.fee_only_sales).
BEGIN
  RETURN (SELECT COALESCE(sum(s.gateway_fee), 0) FROM private.fee_only_sales(p_business_id, p_currency, p_refund_id) s);
END
$function$;

-- ── 5. Refund preview (W1, W2, W3, N2): display only; the refund path decides ──
-- The Waaiio fee already given back is read from the sale's settlement lines:
-- they add up to −(refunded so far) + (Waaiio fee given back), so no fee
-- formula is repeated here.
CREATE OR REPLACE FUNCTION private.refund_preview(p_payment_id uuid, p_business_id uuid, p_amount numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M580: refund preview for one payment and amount.
DECLARE pay record; v_prior numeric; v_held boolean; v_provider numeric; v_fee numeric; v_waived boolean; v_lines numeric;
BEGIN
  IF p_payment_id IS NULL OR p_business_id IS NULL OR p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'refund_preview_invalid'; END IF;
  SELECT x.id, x.amount, x.currency, x.refund_amount, x.tax_allocation INTO pay
    FROM public.payments x WHERE x.id = p_payment_id AND x.business_id = p_business_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'refund_preview_invalid'; END IF;
  v_prior := COALESCE(pay.refund_amount, 0);
  SELECT count(*) > 0, COALESCE(sum(f.gateway_fee), 0), COALESCE(sum(CASE WHEN f.waived THEN 0 ELSE f.fee_total END), 0),
         COALESCE(bool_and(f.waived), false)
    INTO v_held, v_provider, v_fee, v_waived
    FROM public.platform_fees f WHERE f.payment_id = pay.id AND f.business_id = p_business_id AND f.is_direct_transfer = false;
  IF NOT v_held THEN RETURN jsonb_build_object('held', false, 'currency', pay.currency); END IF;
  SELECT COALESCE(sum(a.amount), 0) INTO v_lines FROM public.payout_adjustments a
   WHERE a.payment_id = pay.id AND a.business_id = p_business_id AND a.currency = pay.currency AND a.write_off_id IS NULL
     AND CASE WHEN pay.tax_allocation IS NOT NULL THEN a.tax_refund_id IS NOT NULL ELSE a.tax_refund_id IS NULL END;
  RETURN jsonb_build_object(
    'held', true, 'currency', pay.currency,
    'full', v_prior + p_amount >= pay.amount,
    'partly_refunded_before', v_prior > 0,
    'provider_fee', v_provider,
    'fee_recorded', v_provider > 0,
    'waived', v_waived,
    'waaiio_fee_returned', CASE WHEN v_waived THEN 0 ELSE greatest(0, v_fee - greatest(0, v_lines + v_prior)) END);
END
$function$;

-- ── 5b. What a finished refund did to owed now (internal) ──
-- Its settlement lines, minus the sale's kept amount when it completed the sale
-- (the fee row then leaves the figures): a refund completing an earlier part
-- refund can have a positive line while it still lowers what the shop is owed.
CREATE OR REPLACE FUNCTION private.refund_done_effect(p_refund_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M580: what a finished refund did to owed now.
DECLARE r record; pay record; v_lines numeric; v_kept numeric := 0;
BEGIN
  SELECT x.id, x.payment_id, x.business_id, x.created_at INTO r FROM public.refunds x WHERE x.id = p_refund_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  SELECT x.id, x.amount, x.refund_amount INTO pay FROM public.payments x WHERE x.id = r.payment_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  SELECT COALESCE(sum(a.amount), 0) INTO v_lines FROM public.payout_adjustments a WHERE a.refund_id = r.id OR a.tax_refund_id = r.id;
  IF COALESCE(pay.refund_amount, 0) >= pay.amount
     AND NOT EXISTS (SELECT 1 FROM public.refunds r2 WHERE r2.payment_id = pay.id AND r2.status = 'success'
                       AND (r2.created_at, r2.id) > (r.created_at, r.id)) THEN
    SELECT COALESCE(sum(f.transaction_amount - CASE WHEN f.waived THEN 0 ELSE f.fee_total END - f.gateway_fee), 0) INTO v_kept
      FROM public.platform_fees f WHERE f.payment_id = pay.id AND f.business_id = r.business_id AND f.is_direct_transfer = false;
  END IF;
  RETURN v_lines - v_kept;
END
$function$;

-- ── 6. W13 or N32 for one refund that created or deepened a debt (F62) ──
-- Called once the provider has accepted the refund. The debt is the debt view
-- (an unfinished refund counted by its own effect). W13 when the sale had been
-- paid out; otherwise N32 when it completes a never-paid-out sale and the whole
-- debt is fee-only (F64); otherwise no email. No email while the debt exists
-- only because an approved bank payout is still waiting for its W16 answer
-- (F62): it is counted as paid, but may yet be "not sent". Answers carry the
-- shop and currency whenever the refund is of a held sale, so the app can
-- record a refund checked with no email.
CREATE OR REPLACE FUNCTION private.refund_debt_email(p_refund_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M580: W13 or N32 for one refund.
DECLARE r record; pay record; f jsonb; v_debt numeric; v_effect numeric; v_full boolean; v_fee numeric; v_rows integer; v_base jsonb; v_bank numeric;
BEGIN
  SELECT x.id, x.payment_id, x.business_id, x.amount, x.status INTO r FROM public.refunds x WHERE x.id = p_refund_id;
  IF NOT FOUND OR r.status NOT IN ('success', 'provider_pending', 'provider_success_unfinalized') THEN
    RETURN jsonb_build_object('kind', NULL);
  END IF;
  SELECT x.id, x.amount, x.currency, x.refund_amount INTO pay FROM public.payments x WHERE x.id = r.payment_id;
  IF NOT FOUND OR pay.currency IS NULL OR pay.currency !~ '^[A-Z]{3}$' THEN RETURN jsonb_build_object('kind', NULL); END IF;
  SELECT COALESCE(sum(fe.gateway_fee), 0), count(*) INTO v_fee, v_rows
    FROM public.platform_fees fe WHERE fe.payment_id = pay.id AND fe.business_id = r.business_id AND fe.is_direct_transfer = false;
  IF v_rows = 0 THEN RETURN jsonb_build_object('kind', NULL); END IF;
  v_base := jsonb_build_object('refund_id', r.id, 'business_id', r.business_id, 'currency', pay.currency, 'refund_amount', r.amount, 'fee', v_fee);
  f := private.payout_figures(r.business_id, pay.currency);
  IF f ? 'refused' THEN RETURN v_base || jsonb_build_object('kind', NULL, 'refused', f->>'refused'); END IF;
  v_debt := (f->>'debt_view')::numeric;
  IF r.status = 'success' THEN
    v_effect := private.refund_done_effect(r.id);
    v_full := COALESCE(pay.refund_amount, 0) >= pay.amount;
  ELSE
    v_effect := private.refund_owed_effect(r.id);
    v_full := COALESCE(pay.refund_amount, 0) + r.amount >= pay.amount;
  END IF;
  IF v_debt >= 0 OR v_effect >= 0 THEN RETURN v_base || jsonb_build_object('kind', NULL); END IF;
  SELECT COALESCE(sum(b.net_amount), 0) INTO v_bank FROM public.business_payouts b
   WHERE b.business_id = r.business_id AND b.currency = pay.currency AND b.status = 'approved' AND b.transfer_method = 'manual_bank';
  IF v_debt + v_bank >= 0 THEN RETURN v_base || jsonb_build_object('kind', NULL, 'reason', 'bank_payout_unanswered'); END IF;
  v_base := v_base || jsonb_build_object('debt', -v_debt);
  IF private.sale_paid_out(pay.id) THEN RETURN v_base || jsonb_build_object('kind', 'W13'); END IF;
  IF v_full AND v_debt + private.fee_only_allowance(r.business_id, pay.currency, r.id) >= 0 THEN
    RETURN v_base || jsonb_build_object('kind', 'N32');
  END IF;
  RETURN v_base || jsonb_build_object('kind', NULL);
END
$function$;

-- ── 7. The switch-on email for a shop and currency (F62, B30) ──
-- Only refunds with no W13, N32 or debt_checked mark count: a refund checked
-- when it happened (payouts on) is never emailed later, so it covers exactly
-- the refunds made while payouts were off. W13 for the latest such refund of a
-- paid-out sale; otherwise, for a fee-only debt, N32 for one refund or N36 for
-- several. Nothing while the debt exists only because of an approved bank
-- payout still waiting for its W16 answer. The app runs it once ever (the
-- switch_on_run mark); only refunds created before that run claimed it (the
-- switch-on time) count.
CREATE OR REPLACE FUNCTION private.switch_on_email(p_business_id uuid, p_currency text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M580: the switch-on email for a shop and currency.
DECLARE f jsonb; v_debt numeric; r record; v_effect numeric; v_count integer; v_total numeric; s record; v_bank numeric; v_switched_on timestamptz;
BEGIN
  IF p_business_id IS NULL OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'switch_on_email_invalid'; END IF;
  -- The switch-on time: when the one switch-on run claimed its mark (now, if asked before it).
  v_switched_on := COALESCE((SELECT m.claimed_at FROM public.payout_email_marks m WHERE m.kind = 'switch_on_run'), now());
  f := private.payout_figures(p_business_id, p_currency);
  IF f ? 'refused' THEN RETURN jsonb_build_object('kind', NULL, 'refused', f->>'refused'); END IF;
  v_debt := (f->>'debt_view')::numeric;
  IF v_debt >= 0 THEN RETURN jsonb_build_object('kind', NULL); END IF;
  SELECT COALESCE(sum(b.net_amount), 0) INTO v_bank FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency AND b.status = 'approved' AND b.transfer_method = 'manual_bank';
  IF v_debt + v_bank >= 0 THEN RETURN jsonb_build_object('kind', NULL, 'reason', 'bank_payout_unanswered'); END IF;

  FOR r IN SELECT x.id, x.amount, x.status FROM public.refunds x JOIN public.payments pay ON pay.id = x.payment_id
            WHERE x.business_id = p_business_id AND pay.currency = p_currency AND x.created_at < v_switched_on
              AND x.status IN ('success', 'provider_pending', 'provider_success_unfinalized')
              AND EXISTS (SELECT 1 FROM public.platform_fees fe WHERE fe.payment_id = pay.id AND fe.business_id = p_business_id
                            AND fe.is_direct_transfer = false)
              AND private.sale_paid_out(pay.id)
              AND NOT EXISTS (SELECT 1 FROM public.payout_email_marks m WHERE m.refund_id = x.id AND m.kind IN ('W13', 'N32', 'debt_checked'))
            ORDER BY x.created_at DESC, x.id DESC LOOP
    IF r.status = 'success' THEN
      v_effect := private.refund_done_effect(r.id);
    ELSE
      v_effect := private.refund_owed_effect(r.id);
    END IF;
    IF v_effect < 0 THEN
      RETURN jsonb_build_object('kind', 'W13', 'refund_id', r.id, 'refund_amount', r.amount, 'debt', -v_debt);
    END IF;
  END LOOP;

  -- Refund-money debt with no W13 to send: no email.
  IF v_debt + private.fee_only_allowance(p_business_id, p_currency, NULL) < 0 THEN RETURN jsonb_build_object('kind', NULL); END IF;
  SELECT count(*), COALESCE(sum(x.gateway_fee), 0) INTO v_count, v_total
    FROM private.fee_only_sales(p_business_id, p_currency, NULL) x
   WHERE NOT EXISTS (SELECT 1 FROM public.payout_email_marks m WHERE m.refund_id = x.refund_id AND m.kind IN ('W13', 'N32', 'debt_checked'))
     AND (SELECT rr.created_at FROM public.refunds rr WHERE rr.id = x.refund_id) < v_switched_on;
  IF v_count = 0 THEN RETURN jsonb_build_object('kind', NULL); END IF;
  IF v_count = 1 THEN
    SELECT x.refund_id, x.refund_amount, x.gateway_fee INTO s FROM private.fee_only_sales(p_business_id, p_currency, NULL) x
     WHERE NOT EXISTS (SELECT 1 FROM public.payout_email_marks m WHERE m.refund_id = x.refund_id AND m.kind IN ('W13', 'N32', 'debt_checked'))
       AND (SELECT rr.created_at FROM public.refunds rr WHERE rr.id = x.refund_id) < v_switched_on;
    RETURN jsonb_build_object('kind', 'N32', 'refund_id', s.refund_id, 'refund_amount', s.refund_amount, 'fee', s.gateway_fee, 'debt', -v_debt);
  END IF;
  RETURN jsonb_build_object('kind', 'N36', 'count', v_count, 'total_fee', v_total, 'debt', -v_debt);
END
$function$;

-- ── 8. Email marks: claim (restated with W10 and an optional payout) ──
DROP FUNCTION IF EXISTS public.svc_claim_email_mark(text, uuid, uuid, text);
DROP FUNCTION IF EXISTS private.claim_email_mark(text, uuid, uuid, text);
CREATE OR REPLACE FUNCTION private.claim_email_mark(p_kind text, p_refund_id uuid, p_business_id uuid, p_currency text,
  p_payout_id uuid DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M580: claim an email mark (once per refund, per stopped payout, per shop and currency, or once ever for the switch-on run).
DECLARE m record; v_id uuid;
BEGIN
  IF p_kind = 'switch_on_run' THEN
    IF p_refund_id IS NOT NULL OR p_business_id IS NOT NULL OR p_currency IS NOT NULL OR p_payout_id IS NOT NULL THEN
      RAISE EXCEPTION 'email_mark_invalid';
    END IF;
  ELSIF p_kind IS NULL OR p_kind NOT IN ('W13', 'N32', 'N24', 'switch_on', 'W10', 'debt_checked') OR p_business_id IS NULL
     OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$'
     OR (p_kind = 'switch_on' AND (p_refund_id IS NOT NULL OR p_payout_id IS NOT NULL))
     OR (p_kind = 'W10' AND (p_payout_id IS NULL OR p_refund_id IS NOT NULL))
     OR (p_kind IN ('W13', 'N32', 'N24', 'debt_checked') AND (p_refund_id IS NULL OR p_payout_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'email_mark_invalid';
  END IF;
  IF p_refund_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.refunds r JOIN public.payments pay ON pay.id = r.payment_id
       WHERE r.id = p_refund_id AND r.business_id = p_business_id AND pay.currency = p_currency) THEN
    RAISE EXCEPTION 'email_mark_invalid';
  END IF;
  IF p_payout_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.business_payouts b
       WHERE b.id = p_payout_id AND b.business_id = p_business_id AND b.currency = p_currency) THEN
    RAISE EXCEPTION 'email_mark_invalid';
  END IF;
  INSERT INTO public.payout_email_marks (kind, refund_id, business_id, currency, payout_id)
  VALUES (p_kind, p_refund_id, p_business_id, p_currency, p_payout_id)
  ON CONFLICT DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN RETURN jsonb_build_object('status', 'claimed', 'mark_id', v_id, 'kind', p_kind); END IF;
  SELECT x.* INTO m FROM public.payout_email_marks x
   WHERE CASE WHEN p_kind = 'switch_on_run' THEN x.kind = 'switch_on_run'
              WHEN p_kind = 'switch_on' THEN x.kind = 'switch_on' AND x.business_id = p_business_id AND x.currency = p_currency
              WHEN p_kind = 'W10' THEN x.kind = 'W10' AND x.payout_id = p_payout_id
              WHEN p_kind = 'debt_checked' THEN x.kind = 'debt_checked' AND x.refund_id = p_refund_id
              WHEN p_kind = 'N24' THEN x.kind = 'N24' AND x.refund_id = p_refund_id
              ELSE x.kind IN ('W13', 'N32') AND x.refund_id = p_refund_id END
   FOR UPDATE;
  IF m.sent_at IS NOT NULL THEN RETURN jsonb_build_object('status', 'already_sent', 'mark_id', m.id, 'kind', m.kind); END IF;
  -- The switch-on run is never retried: once claimed, later runs never run it.
  IF m.kind = p_kind AND p_kind <> 'switch_on_run' AND m.attempts < 2 AND m.claimed_at < now() - interval '1 hour' THEN
    UPDATE public.payout_email_marks SET claimed_at = now(), attempts = attempts + 1 WHERE id = m.id;
    RETURN jsonb_build_object('status', 'claimed', 'mark_id', m.id, 'kind', m.kind, 'retry', true);
  END IF;
  RETURN jsonb_build_object('status', 'in_progress', 'mark_id', m.id, 'kind', m.kind);
END
$function$;

-- ── 9. Wrappers for the app (M518 pattern) ──
CREATE OR REPLACE FUNCTION public.svc_claim_email_mark(p_kind text, p_refund_id uuid, p_business_id uuid, p_currency text,
  p_payout_id uuid DEFAULT NULL)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.claim_email_mark(p_kind, p_refund_id, p_business_id, p_currency, p_payout_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_refund_preview(p_payment_id uuid, p_business_id uuid, p_amount numeric)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.refund_preview(p_payment_id, p_business_id, p_amount) $function$;
CREATE OR REPLACE FUNCTION public.svc_refund_debt_email(p_refund_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.refund_debt_email(p_refund_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_switch_on_email(p_business_id uuid, p_currency text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.switch_on_email(p_business_id, p_currency) $function$;

-- ── 10. Grants ──
-- The internal row function: no EXECUTE for any app role.
REVOKE ALL ON FUNCTION private.fee_only_sales(uuid, text, uuid), private.refund_done_effect(uuid) FROM PUBLIC, anon, authenticated, service_role;
-- Bodies the wrappers call, and the wrappers: service_role only.
REVOKE ALL ON FUNCTION private.refund_preview(uuid, uuid, numeric), private.refund_debt_email(uuid),
  private.switch_on_email(uuid, text), private.claim_email_mark(text, uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.refund_preview(uuid, uuid, numeric), private.refund_debt_email(uuid),
  private.switch_on_email(uuid, text), private.claim_email_mark(text, uuid, uuid, text, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.svc_refund_preview(uuid, uuid, numeric), public.svc_refund_debt_email(uuid),
  public.svc_switch_on_email(uuid, text), public.svc_claim_email_mark(text, uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_refund_preview(uuid, uuid, numeric), public.svc_refund_debt_email(uuid),
  public.svc_switch_on_email(uuid, text), public.svc_claim_email_mark(text, uuid, uuid, text, uuid) TO service_role;

-- ── 11. The restated allowance kept its attributes (DB-002) ──
DO $m580_attributes$
BEGIN
  IF (SELECT (p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text, p.pronamespace, p.provolatile, p.prolang)
        FROM pg_proc p WHERE p.oid = 'private.fee_only_allowance(uuid,text,uuid)'::regprocedure)
     IS DISTINCT FROM (SELECT (b.prokind, b.prosecdef, b.proconfig, b.proowner, b.acl, b.pronamespace, b.provolatile, b.prolang)
                         FROM pg_temp.m580_before b) THEN
    RAISE EXCEPTION 'M580: private.fee_only_allowance lost an attribute';
  END IF;
END $m580_attributes$;
DROP TABLE pg_temp.m580_before;

-- ── 12. Verification ──
DO $m580_verify$
DECLARE v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY['private.fee_only_sales(uuid,text,uuid)', 'private.refund_done_effect(uuid)', 'private.fee_only_allowance(uuid,text,uuid)',
      'private.refund_preview(uuid,uuid,numeric)', 'private.refund_debt_email(uuid)', 'private.switch_on_email(uuid,text)',
      'private.claim_email_mark(text,uuid,uuid,text,uuid)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND prosecdef AND proconfig = ARRAY['search_path=""']
                     AND prosrc LIKE '%M580: %') THEN
      RAISE EXCEPTION 'M580 verify: % attributes', v_sig;
    END IF;
    IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M580 verify: % grants', v_sig;
    END IF;
  END LOOP;
  IF has_function_privilege('service_role', 'private.fee_only_sales(uuid,text,uuid)', 'EXECUTE')
     OR has_function_privilege('service_role', 'private.refund_done_effect(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M580 verify: internal function grants';
  END IF;
  FOREACH v_sig IN ARRAY ARRAY['public.svc_refund_preview(uuid,uuid,numeric)', 'public.svc_refund_debt_email(uuid)',
      'public.svc_switch_on_email(uuid,text)', 'public.svc_claim_email_mark(text,uuid,uuid,text,uuid)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND NOT prosecdef) THEN
      RAISE EXCEPTION 'M580 verify: % is not an invoker wrapper', v_sig;
    END IF;
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M580 verify: % grants', v_sig;
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY['private.refund_preview(uuid,uuid,numeric)', 'private.refund_debt_email(uuid)',
      'private.switch_on_email(uuid,text)', 'private.claim_email_mark(text,uuid,uuid,text,uuid)'] LOOP
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE') THEN RAISE EXCEPTION 'M580 verify: % service_role', v_sig; END IF;
  END LOOP;
  IF to_regprocedure('private.claim_email_mark(text,uuid,uuid,text)') IS NOT NULL
     OR to_regprocedure('public.svc_claim_email_mark(text,uuid,uuid,text)') IS NOT NULL THEN
    RAISE EXCEPTION 'M580 verify: the 4-argument claim is still present';
  END IF;
  IF (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'payout_email_marks'
        AND indexname IN ('payout_email_marks_debt_573', 'payout_email_marks_waiting_573', 'payout_email_marks_switch_on_573',
                          'payout_email_marks_w10_580', 'payout_email_marks_checked_580', 'payout_email_marks_switch_on_run_580')) <> 6 THEN
    RAISE EXCEPTION 'M580 verify: email mark indexes';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.payout_email_marks'::regclass) THEN
    RAISE EXCEPTION 'M580 verify: payout_email_marks RLS';
  END IF;
END $m580_verify$;
