-- M661: DVA payable eligibility and effective date. Ordinary sales retain
-- their existing fee records, timing, custody, refund and settlement rules.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE private.dva_rollout_657 IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.virtual_account_transfers IN SHARE ROW EXCLUSIVE MODE;
DO $inactive$
BEGIN
  IF EXISTS(SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled) THEN
    RAISE EXCEPTION 'M661 requires inactive DVA rollout';
  END IF;
END; $inactive$;
DO $m661_before$
DECLARE v record; found_fn record;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('private.payout_figures(uuid,text,uuid)','688976f0f48e6d64a8c5d6367ecc1b407eaba83f92b11325449f98ef8910cf89','95b86bf3a2c27196550e00b592a34a94','{postgres=X/postgres,service_role=X/postgres}','postgres','{"search_path=\"\""}',true,'v'),
    ('private.create_payout(jsonb)','5b99af12f7bb211af15f9977f0942634fde3299132207beb30d0410fe598cf3b','1bf6595977ae964749fc6e833b319192','{postgres=X/postgres,service_role=X/postgres}','postgres','{"search_path=\"\""}',true,'v'),
    ('private.sale_paid_out(uuid)','ec0e7a987b7641f76029c9cd92343facbf1a279b9bea868c33538b352aee2ab3','4eafd2e8034445af89837884d9137a7a','{postgres=X/postgres}','postgres','{"search_path=\"\""}',true,'s'),
    ('public.confirm_manual_settlement(uuid,text,boolean,uuid)','bb0b4e3ada2488700a9d430ec517d3b7916e05a4b8d002569bbbb7cc681f8705','4e1406111feff3b5af3a3bc403022c44','{postgres=X/postgres,service_role=X/postgres}','postgres','{"search_path=public, extensions"}',true,'v'),
    ('public.force_settle_executed_transfer(uuid,text,text,boolean,uuid)','6760ec41958771c5b9018785ea25be8788c84a2bfe6f084ad12f947185d5dbe1','3cd6d43d9f31540671e1265e209bc0a8','{postgres=X/postgres,service_role=X/postgres}','postgres','{"search_path=public, extensions"}',true,'v'),
    ('public.tax_refund_payout_projection_980(uuid,text)','b6f0a77a7da5e7ff290ecb6caaaab5913f9b037bbe7cd14963a834be00c5929c','699ebc989f8d34bc68e2901c68fce90b','{postgres=X/postgres,service_role=X/postgres}','postgres','{search_path=pg_catalog}',true,'v'),
    ('private.fee_only_sales(uuid,text,uuid)','fd214a5da247a3dbd75797282d2a7f58334bd4eadfd7f95db878bc05f7c58772','eece3c55171e01b4cbe052be70c3ebc7','{postgres=X/postgres}','postgres','{"search_path=\"\""}',true,'s')
  ) AS checks(sig,body_sha,def_md5,acl,owner,config,definer,volatility) LOOP
    SELECT p.* INTO found_fn FROM pg_proc p WHERE p.oid=to_regprocedure(v.sig);
    IF NOT FOUND OR encode(sha256(convert_to(found_fn.prosrc,'UTF8')),'hex') IS DISTINCT FROM v.body_sha
      OR md5(pg_get_functiondef(found_fn.oid)) IS DISTINCT FROM v.def_md5
      OR found_fn.proacl::text IS DISTINCT FROM v.acl OR pg_get_userbyid(found_fn.proowner) IS DISTINCT FROM v.owner
      OR found_fn.proconfig::text IS DISTINCT FROM v.config OR found_fn.prosecdef IS DISTINCT FROM v.definer
      OR found_fn.provolatile::text IS DISTINCT FROM v.volatility THEN
      RAISE EXCEPTION 'M661 payout authority drift: %',v.sig;
    END IF;
  END LOOP;
END; $m661_before$;
-- Keep ordinary payment fee timestamps exactly as recorded. A Stage 1 DVA
-- provider credit is merchant-payable only once the same exact apply and fee
-- authority completed. A retained review never becomes a payable sale merely
-- because a previous finalization attempt wrote its stock or fee.
CREATE FUNCTION private.dva_payable_at_661(p_payment public.payments,p_fee_created_at timestamptz)
RETURNS timestamptz LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF p_payment.metadata->'dva' IS DISTINCT FROM 'true'::jsonb THEN
    RETURN p_fee_created_at;
  END IF;
  IF p_payment.finalization_completed_at IS NULL OR p_payment.gateway_fee_claim_sealed_at IS NULL
    OR p_payment.verified_gateway_fee IS NULL OR p_payment.gateway_fee_claim_snapshot IS DISTINCT FROM p_payment.verified_gateway_fee
    OR p_payment.gateway_fee IS DISTINCT FROM p_payment.verified_gateway_fee
    OR p_payment.status NOT IN ('success','refunded') OR p_payment.gateway IS DISTINCT FROM 'paystack'
    OR p_payment.currency IS DISTINCT FROM 'NGN' OR p_payment.payment_method IS DISTINCT FROM 'dedicated_nuban'
    OR p_payment.metadata->>'payment_origin' IS DISTINCT FROM 'platform' THEN RETURN NULL; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.virtual_account_transfers t
    WHERE t.applied_payment_id=p_payment.id AND t.state='applied'
      AND t.business_id=p_payment.business_id AND t.customer_id=p_payment.user_id
      AND t.matched_order_id=p_payment.order_id AND t.currency=p_payment.currency
      AND t.custody_route='platform' AND t.account_id::text=p_payment.metadata->>'dva_account_id'
      AND t.id::text=p_payment.metadata->>'dva_transfer_id'
      AND t.applied_amount_kobo=p_payment.amount*100 AND t.applied_fee_kobo=p_payment.verified_gateway_fee*100
      AND NOT EXISTS (SELECT 1 FROM public.virtual_account_transfers other
        WHERE other.applied_payment_id=p_payment.id AND other.id<>t.id)) THEN RETURN NULL; END IF;
  -- A fee recorded before a cut-off must never retroactively earn a payout
  -- for a week in which the sale was still incomplete.
  RETURN greatest(p_fee_created_at,p_payment.finalization_completed_at);
END; $$;
ALTER FUNCTION private.dva_payable_at_661(public.payments,timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_payable_at_661(public.payments,timestamptz) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.payout_figures(p_business_id uuid, p_currency text, p_payout_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: payout figures (one sum; waiting and approved refunds held back, withheld money left out, debt view).
DECLARE
  v_sales numeric; v_fees numeric; v_gw numeric; v_lines numeric; v_hold numeric; v_events numeric; v_commit numeric; v_owed numeric;
  v_withheld numeric; v_effect numeric;
  p record; v_without numeric; v_later numeric;
  w_sales numeric; w_fees numeric; w_gw numeric; w_lines numeric; w_hold numeric; w_events numeric; w_commit numeric; v_week_end numeric;
  v_result jsonb;
BEGIN
  IF p_business_id IS NULL THEN RAISE EXCEPTION 'payout_figures_business_required'; END IF;
  IF p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'payout_figures_currency_required'; END IF;
  PERFORM accounting_private.accounting_business_lock(p_business_id);

  -- Refuse and list, never guess. (Deferred refund exceptions are checked
  -- first: they exist only for enrolled payments, which also mean a hold.)
  IF EXISTS (SELECT 1 FROM public.refund_accounting_exceptions x WHERE x.business_id = p_business_id) THEN
    RETURN jsonb_build_object('refused', 'deferred_refunds');
  END IF;
  IF EXISTS (SELECT 1 FROM public.merchant_accounting_holds h WHERE h.business_id = p_business_id AND h.active)
     OR EXISTS (SELECT 1 FROM public.legacy_refund_accounting_membership m WHERE m.business_id = p_business_id) THEN
    RETURN jsonb_build_object('refused', 'accounting_hold');
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_fees f LEFT JOIN public.payments pay ON pay.id = f.payment_id
              WHERE f.business_id = p_business_id
                AND (f.is_direct_transfer IS NULL
                     OR (f.is_direct_transfer = false AND (pay.id IS NULL OR pay.business_id IS DISTINCT FROM p_business_id))))
     OR EXISTS (SELECT 1 FROM public.business_payouts b WHERE b.business_id = p_business_id
                  AND (b.currency IS NULL OR b.currency !~ '^[A-Z]{3}$'))
     OR EXISTS (SELECT 1 FROM public.payout_adjustments a WHERE a.business_id = p_business_id
                  AND (a.currency IS NULL OR a.currency !~ '^[A-Z]{3}$')) THEN
    RETURN jsonb_build_object('refused', 'old_records');
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_fees f JOIN public.payments pay ON pay.id = f.payment_id
              WHERE f.business_id = p_business_id AND f.is_direct_transfer = false
                AND (pay.currency IS NULL OR pay.currency !~ '^[A-Z]{3}$')) THEN
    RETURN jsonb_build_object('refused', 'currency_review');
  END IF;

  -- Owed now.
  SELECT COALESCE(sum(f.transaction_amount), 0), COALESCE(sum(CASE WHEN NOT f.waived THEN f.fee_total ELSE 0 END), 0),
         COALESCE(sum(f.gateway_fee), 0)
    INTO v_sales, v_fees, v_gw
    FROM public.platform_fees f JOIN public.payments pay ON pay.id = f.payment_id
   WHERE f.business_id = p_business_id AND pay.business_id = p_business_id AND pay.currency = p_currency
     AND f.is_direct_transfer = false AND f.refunded_at IS NULL
     AND private.dva_payable_at_661(pay, f.created_at) IS NOT NULL;
  SELECT COALESCE(sum(a.amount), 0) INTO v_lines FROM public.payout_adjustments a
   WHERE a.business_id = p_business_id AND a.currency = p_currency;
  -- Held back: refunds sent and not finished, waiting for approval, or
  -- approved and not yet sent (full amount); the debt view uses what each
  -- will change when it finishes.
  SELECT COALESCE(sum(r.amount), 0), COALESCE(sum(private.refund_owed_effect(r.id)), 0) INTO v_hold, v_effect
    FROM public.refunds r JOIN public.payments pay ON pay.id = r.payment_id
   WHERE r.business_id = p_business_id AND pay.business_id = p_business_id AND pay.currency = p_currency
     AND ((r.status = 'pending' AND (r.dispatched_at IS NOT NULL OR r.approved_at IS NOT NULL))
          OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'))
     AND EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = r.payment_id
                   AND f.business_id = p_business_id AND f.is_direct_transfer = false
                   AND private.dva_payable_at_661(pay, f.created_at) IS NOT NULL);
  SELECT COALESCE(sum(e.amount), 0) INTO v_events FROM public.outside_refund_events e
   WHERE e.business_id = p_business_id AND e.currency = p_currency AND e.state = 'reported'
     AND EXISTS (SELECT 1 FROM public.platform_fees f JOIN public.payments ep ON ep.id=f.payment_id WHERE f.payment_id = e.payment_id
                   AND f.business_id = p_business_id AND f.is_direct_transfer = false
                   AND private.dva_payable_at_661(ep, f.created_at) IS NOT NULL);
  SELECT COALESCE(sum(b.net_amount), 0) INTO v_commit FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency
     AND b.status IN ('paid', 'processing', 'review_required', 'approved', 'pending', 'held');
  -- Withheld at rejection and not released.
  SELECT COALESCE(sum(b.net_amount), 0) INTO v_withheld FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency
     AND b.status = 'rejected' AND b.withheld_at IS NOT NULL AND b.released_at IS NULL;
  v_owed := v_sales - v_fees - v_gw + v_lines - v_hold - v_events - v_commit - v_withheld;
  v_result := jsonb_build_object('owed_now', v_owed, 'sales', v_sales, 'platform_fees', v_fees, 'gateway_fees', v_gw,
                                 'lines', v_lines, 'hold_back', v_hold + v_events, 'outside_refunds', v_events, 'payouts', v_commit,
                                 'withheld', v_withheld, 'debt_view', v_owed + v_hold + v_effect);
  IF p_payout_id IS NULL THEN RETURN v_result; END IF;

  -- For payout P.
  SELECT b.id, b.status, b.net_amount, b.business_id, b.currency,
         COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) AS cut
    INTO p FROM public.business_payouts b WHERE b.id = p_payout_id;
  IF NOT FOUND OR p.business_id IS DISTINCT FROM p_business_id OR p.currency IS DISTINCT FROM p_currency THEN
    RAISE EXCEPTION 'payout_figures_payout_mismatch';
  END IF;
  v_without := v_owed + CASE WHEN p.status IN ('paid', 'processing', 'review_required', 'approved', 'pending', 'held')
                              THEN p.net_amount ELSE 0 END;
  SELECT COALESCE(sum(b.net_amount), 0) INTO v_later FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency AND b.id <> p.id
     AND b.status IN ('pending', 'held', 'approved')
     AND COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) > p.cut;

  SELECT COALESCE(sum(f.transaction_amount), 0), COALESCE(sum(CASE WHEN NOT f.waived THEN f.fee_total ELSE 0 END), 0),
         COALESCE(sum(f.gateway_fee), 0)
    INTO w_sales, w_fees, w_gw
    FROM public.platform_fees f JOIN public.payments pay ON pay.id = f.payment_id
   WHERE f.business_id = p_business_id AND pay.business_id = p_business_id AND pay.currency = p_currency
     AND f.is_direct_transfer = false AND f.refunded_at IS NULL AND private.dva_payable_at_661(pay, f.created_at) < p.cut;
  SELECT COALESCE(sum(a.amount), 0) INTO w_lines FROM public.payout_adjustments a
   WHERE a.business_id = p_business_id AND a.currency = p_currency AND a.created_at < p.cut;
  SELECT COALESCE(sum(r.amount), 0) INTO w_hold
    FROM public.refunds r JOIN public.payments pay ON pay.id = r.payment_id
   WHERE r.business_id = p_business_id AND pay.business_id = p_business_id AND pay.currency = p_currency
     AND r.created_at < p.cut
     AND ((r.status = 'pending' AND (r.dispatched_at IS NOT NULL OR r.approved_at IS NOT NULL))
          OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'))
     AND EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = r.payment_id
                   AND f.business_id = p_business_id AND f.is_direct_transfer = false
                   AND private.dva_payable_at_661(pay, f.created_at) IS NOT NULL);
  SELECT COALESCE(sum(e.amount), 0) INTO w_events FROM public.outside_refund_events e
   WHERE e.business_id = p_business_id AND e.currency = p_currency AND e.state = 'reported' AND e.created_at < p.cut
     AND EXISTS (SELECT 1 FROM public.platform_fees f JOIN public.payments ep ON ep.id=f.payment_id WHERE f.payment_id = e.payment_id
                   AND f.business_id = p_business_id AND f.is_direct_transfer = false
                   AND private.dva_payable_at_661(ep, f.created_at) IS NOT NULL);
  w_hold := w_hold + w_events;
  SELECT COALESCE(sum(b.net_amount), 0) INTO w_commit FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency AND b.id <> p.id
     AND (b.status IN ('paid', 'processing', 'review_required')
          OR (b.status IN ('pending', 'held', 'approved')
              AND COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) <= p.cut));
  v_week_end := w_sales - w_fees - w_gw + w_lines - w_hold - w_commit - v_withheld;

  RETURN v_result || jsonb_build_object(
    'owed_at_week_end', v_week_end,
    'owed_now_without_payout', v_without,
    'payable', greatest(0, least(v_week_end, v_without + v_later)));
END
$function$;

CREATE OR REPLACE FUNCTION private.create_payout(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M579: create a payout for finished weeks from the one sum, with the caller's minimum (withheld money marks the next payout only once released).
DECLARE
  v_business uuid := (p->>'business_id')::uuid; v_currency text := p->>'currency';
  v_from timestamptz := (p->>'covered_from')::timestamptz; v_to timestamptz := (p->>'covered_to')::timestamptz;
  v_mode text; v_status text := p->>'status'; v_hold_reason text; v_last_one_sum timestamptz;
  v_id uuid; f jsonb; v_payable numeric; v_gross numeric; v_fees numeric; v_gw numeric; v_minimum numeric;
BEGIN
  IF v_business IS NULL OR v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'payout_create_refused: invalid_request'; END IF;
  IF p->>'period_start' IS NULL OR p->>'period_end' IS NULL OR (p->>'period_start')::date > (p->>'period_end')::date
     OR v_from IS NULL OR v_to IS NULL OR v_from >= v_to THEN
    RAISE EXCEPTION 'payout_create_refused: period_required';
  END IF;
  IF v_to > now() THEN RAISE EXCEPTION 'payout_create_refused: week_not_finished'; END IF;
  -- The minimum is the caller's setting (whole units); money under it waits and adds up.
  IF p ? 'minimum_amount' AND p->'minimum_amount' <> 'null'::jsonb THEN
    IF jsonb_typeof(p->'minimum_amount') <> 'number' OR (p->>'minimum_amount')::numeric < 0 THEN
      RAISE EXCEPTION 'payout_create_refused: invalid_request';
    END IF;
    v_minimum := (p->>'minimum_amount')::numeric;
  END IF;
  IF v_status IS NULL OR v_status NOT IN ('pending', 'held') OR jsonb_typeof(COALESCE(p->'flags', '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'payout_create_refused: invalid_state';
  END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT b.payout_mode INTO v_mode FROM public.businesses b WHERE b.id = v_business AND b.status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'payout_create_refused: shop_not_active'; END IF;
  IF p->>'payout_account_id' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.payout_accounts a
       WHERE a.id = (p->>'payout_account_id')::uuid AND a.business_id = v_business AND a.is_active) THEN
    RAISE EXCEPTION 'payout_create_refused: account_mismatch';
  END IF;
  f := private.payout_figures(v_business, v_currency);
  IF f ? 'refused' THEN RAISE EXCEPTION 'payout_create_refused: %', f->>'refused'; END IF;

  -- A week is made once; a stopped payout does not count, unless what stopped it is unfinished.
  IF EXISTS (SELECT 1 FROM public.business_payouts b
              WHERE b.business_id = v_business AND b.currency = v_currency
                AND b.stopped_by_refund_id IS NULL AND b.stopped_by_outside_event_id IS NULL
                AND COALESCE(b.covered_from, (b.period_start::timestamp AT TIME ZONE 'UTC')) < v_to
                AND COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) > v_from) THEN
    RAISE EXCEPTION 'payout_create_refused: week_exists';
  END IF;
  IF EXISTS (SELECT 1 FROM public.business_payouts b
              LEFT JOIN public.refunds r ON r.id = b.stopped_by_refund_id
              LEFT JOIN public.outside_refund_events e ON e.id = b.stopped_by_outside_event_id
              WHERE b.business_id = v_business AND b.currency = v_currency
                AND COALESCE(b.covered_from, (b.period_start::timestamp AT TIME ZONE 'UTC')) < v_to
                AND COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) > v_from
                AND (r.status IN ('pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval')
                     OR e.state IN ('deferred', 'reported'))) THEN
    RAISE EXCEPTION 'payout_create_refused: refund_unfinished';
  END IF;

  -- Held: a shop now on split (B22); the first payout under this sum (F31);
  -- money from a payout that did not go through (F26): rejected to pay later
  -- or failed since the last such payout, or released from withholding since.
  SELECT max(b.created_at) INTO v_last_one_sum FROM public.business_payouts b
   WHERE b.business_id = v_business AND b.currency = v_currency AND b.one_sum
     AND b.stopped_by_refund_id IS NULL AND b.stopped_by_outside_event_id IS NULL;
  IF v_last_one_sum IS NULL THEN
    v_status := 'held'; v_hold_reason := 'first_payout_new_sum';
  ELSIF EXISTS (SELECT 1 FROM public.business_payouts b
                 WHERE b.business_id = v_business AND b.currency = v_currency AND b.status IN ('rejected', 'failed')
                   AND b.stopped_by_refund_id IS NULL AND b.stopped_by_outside_event_id IS NULL
                   AND ((b.withheld_at IS NULL AND b.updated_at > v_last_one_sum) OR b.released_at > v_last_one_sum)) THEN
    v_status := 'held'; v_hold_reason := 'payout_did_not_go_through';
  END IF;
  IF v_mode IS DISTINCT FROM 'platform_managed' THEN v_status := 'held'; END IF;

  -- Sales and fees of its own dates.
  SELECT COALESCE(sum(fr.transaction_amount), 0), COALESCE(sum(CASE WHEN NOT fr.waived THEN fr.fee_total ELSE 0 END), 0),
         COALESCE(sum(fr.gateway_fee), 0)
    INTO v_gross, v_fees, v_gw
    FROM public.platform_fees fr JOIN public.payments pay ON pay.id = fr.payment_id
   WHERE fr.business_id = v_business AND pay.business_id = v_business AND pay.currency = v_currency
     AND fr.is_direct_transfer = false AND fr.refunded_at IS NULL AND private.dva_payable_at_661(pay, fr.created_at) >= v_from AND private.dva_payable_at_661(pay, fr.created_at) < v_to;

  INSERT INTO public.business_payouts (business_id, payout_account_id, period_start, period_end, covered_from, covered_to,
    gross_amount, platform_fee, gateway_fee, net_amount, currency, status, flags, auto_generated, one_sum, hold_reason)
  VALUES (v_business, (p->>'payout_account_id')::uuid, (p->>'period_start')::date, (p->>'period_end')::date, v_from, v_to,
    v_gross, v_fees, v_gw, 0, v_currency, v_status, COALESCE(p->'flags', '[]'::jsonb), COALESCE((p->>'auto_generated')::boolean, false),
    true, v_hold_reason)
  RETURNING id INTO v_id;
  v_payable := (private.payout_figures(v_business, v_currency, v_id)->>'payable')::numeric;
  IF v_payable <= 0 THEN RAISE EXCEPTION 'payout_create_refused: nothing_to_pay'; END IF;
  IF v_payable < v_minimum THEN RAISE EXCEPTION 'payout_create_refused: below_minimum'; END IF;
  IF p ? 'net_amount' AND (p->>'net_amount')::numeric IS DISTINCT FROM v_payable THEN
    RAISE EXCEPTION 'payout_create_refused: figure_changed';
  END IF;
  UPDATE public.business_payouts SET net_amount = v_payable WHERE id = v_id;
  RETURN jsonb_build_object('payout_id', v_id, 'status', v_status, 'hold_reason', v_hold_reason, 'net_amount', v_payable,
                            'gross_amount', v_gross, 'platform_fee', v_fees, 'gateway_fee', v_gw);
END
$function$;

CREATE OR REPLACE FUNCTION private.sale_paid_out(p_payment_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: was this sale in a payout whose money has left or is leaving.
SELECT EXISTS (
  SELECT 1 FROM public.platform_fees f
    JOIN public.payments pay ON pay.id = f.payment_id
    JOIN public.business_payouts b ON b.business_id = f.business_id AND b.currency = pay.currency
   WHERE f.payment_id = p_payment_id AND f.is_direct_transfer = false
     AND (b.status IN ('paid', 'processing', 'review_required') OR (b.status = 'approved' AND b.transfer_method IS NOT NULL))
     AND private.dva_payable_at_661(pay, f.created_at) < COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')))
$function$;

CREATE OR REPLACE FUNCTION public.confirm_manual_settlement(p_payout_id uuid, p_transfer_ref text, p_attestation boolean, p_admin_id uuid)
 RETURNS TABLE(confirmed_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_payout RECORD;
  v_gross NUMERIC;
  v_fees NUMERIC;
  v_gw_fees NUMERIC;
  v_adj_sum NUMERIC;
  v_prior_paid NUMERIC;
  v_available NUMERIC;
  v_business UUID;
  v_figures JSONB;
BEGIN
  -- Validate inputs before any locking
  IF p_attestation IS NOT TRUE THEN
    RAISE EXCEPTION 'attestation_required'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_transfer_ref IS NULL OR trim(p_transfer_ref) = '' THEN
    RAISE EXCEPTION 'transfer_reference_required'
      USING ERRCODE = 'P0001';
  END IF;

  -- M571: shop lock first, before the payout row (one lock order).
  SELECT bp.business_id INTO v_business FROM public.business_payouts bp WHERE bp.id = p_payout_id;
  IF FOUND THEN
    PERFORM accounting_private.accounting_business_lock(v_business);
  END IF;

  -- Lock the payout row
  SELECT id, business_id, net_amount, status, transfer_method, currency
  INTO v_payout
  FROM public.business_payouts
  WHERE id = p_payout_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout_not_found'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_payout.status <> 'approved' THEN
    RAISE EXCEPTION 'ineligible_status: %', v_payout.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_payout.transfer_method <> 'manual_bank' THEN
    RAISE EXCEPTION 'ineligible_method: %', v_payout.transfer_method
      USING ERRCODE = 'P0001';
  END IF;

  -- Advisory lock: serializes against finalize_refund_execution for this business.
  -- Both RPCs acquire this lock before reading platform_fees or transitioning payouts.
  PERFORM pg_advisory_xact_lock(hashtext('payout_settle:' || v_payout.business_id::text));

 IF v_payout.currency IS NULL OR v_payout.currency !~ '^[A-Z]{3}$' THEN
   RAISE EXCEPTION 'currency_reconciliation_required:payout' USING ERRCODE='P0001';
 END IF;
 IF EXISTS (SELECT 1 FROM public.business_payouts h WHERE h.business_id=v_payout.business_id
  AND (h.currency IS NULL OR h.currency !~ '^[A-Z]{3}$')) THEN
   RAISE EXCEPTION 'currency_reconciliation_required:payout_history' USING ERRCODE='P0001';
 END IF;
 IF EXISTS (SELECT 1 FROM public.payout_adjustments h WHERE h.business_id=v_payout.business_id
  AND (h.currency IS NULL OR h.currency !~ '^[A-Z]{3}$')) THEN
   RAISE EXCEPTION 'currency_reconciliation_required:adjustments' USING ERRCODE='P0001';
 END IF;
 IF EXISTS (SELECT 1 FROM public.platform_fees f LEFT JOIN public.payments pay ON pay.id=f.payment_id
  WHERE f.business_id=v_payout.business_id AND f.is_direct_transfer=false AND f.refunded_at IS NULL
   AND (pay.id IS NULL OR pay.currency IS NULL OR pay.currency !~ '^[A-Z]{3}$'
    OR pay.business_id IS DISTINCT FROM v_payout.business_id)) THEN
   RAISE EXCEPTION 'currency_reconciliation_required:fees' USING ERRCODE='P0001';
 END IF;


  -- Authoritative balance check UNDER the advisory lock.
  -- Same formula as computePlatformHeldTotals in payable-fees.ts:
  --   eligible = platform_fees WHERE is_direct_transfer = false AND refunded_at IS NULL
  --   gross = SUM(transaction_amount)
  --   fees = SUM(fee_total) WHERE NOT waived
  --   gw = SUM(gateway_fee)
  --   adj = SUM(payout_adjustments.amount)
  --   prior = SUM(business_payouts.net_amount) WHERE status IN (paid,processing,review_required) AND id != this
  --   available = MAX(0, gross - fees - gw + adj - prior)

  SELECT COALESCE(SUM(f.transaction_amount),0),
    COALESCE(SUM(CASE WHEN NOT f.waived THEN f.fee_total ELSE 0 END),0),
    COALESCE(SUM(f.gateway_fee),0)
  INTO v_gross,v_fees,v_gw_fees
  FROM public.platform_fees f JOIN public.payments pay ON pay.id=f.payment_id
  WHERE f.business_id=v_payout.business_id AND f.is_direct_transfer=false
   AND f.refunded_at IS NULL AND pay.currency=v_payout.currency
   AND pay.business_id=v_payout.business_id
   AND private.dva_payable_at_661(pay, f.created_at) IS NOT NULL;

  SELECT COALESCE(SUM(amount), 0) INTO v_adj_sum
  FROM public.payout_adjustments
  WHERE business_id = v_payout.business_id AND currency = v_payout.currency;

  SELECT COALESCE(SUM(net_amount), 0) INTO v_prior_paid
  FROM public.business_payouts
  WHERE business_id = v_payout.business_id
    AND status IN ('paid', 'processing', 'review_required', 'approved')
    AND id <> p_payout_id AND currency = v_payout.currency;

  v_available := GREATEST(0, v_gross - v_fees - v_gw_fees + v_adj_sum - v_prior_paid);

  IF v_payout.net_amount > v_available + 0.01 THEN
    RAISE EXCEPTION 'insufficient_balance: payout=%, available=%', v_payout.net_amount, v_available
      USING ERRCODE = 'P0001';
  END IF;

  -- M571: never more than owed now without this payout (one sum). Under an
  -- accounting hold the existing hold guard decides, as before.
  v_figures := private.payout_figures(v_payout.business_id, v_payout.currency, p_payout_id);
  IF v_figures ? 'refused' THEN
    IF v_figures->>'refused' <> 'accounting_hold' THEN
      RAISE EXCEPTION 'payout_figures_refused: %', v_figures->>'refused' USING ERRCODE = 'P0001';
    END IF;
  ELSIF v_payout.net_amount > (v_figures->>'owed_now_without_payout')::numeric THEN
    RAISE EXCEPTION 'payout_exceeds_owed_now: payout=%, owed_now=%', v_payout.net_amount, v_figures->>'owed_now_without_payout'
      USING ERRCODE = 'P0001';
  END IF;

  -- Atomic transition: approved → paid
  UPDATE public.business_payouts
  SET status = 'paid',
      transfer_reference = trim(p_transfer_ref),
      paid_at = NOW(),
      updated_at = NOW()
  WHERE id = p_payout_id
    AND status = 'approved'
    AND transfer_method = 'manual_bank';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'cas_conflict'
      USING ERRCODE = 'P0001';
  END IF;

  -- Atomic audit log — same transaction, rolls back with status change
  INSERT INTO public.admin_audit_logs (
    actor_id, action, entity_type, entity_id, details
  ) VALUES (
    p_admin_id,
    'confirm_payout_settlement',
    'business_payout',
    p_payout_id,
    jsonb_build_object(
      'business_id', v_payout.business_id,
      'amount', v_payout.net_amount,
      'currency', v_payout.currency,
      'transfer_reference', trim(p_transfer_ref),
      'attestation', 'Admin attested that the bank transfer has been completed'
    )
  );

  RETURN QUERY SELECT p_payout_id AS confirmed_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.force_settle_executed_transfer(p_payout_id uuid, p_transfer_ref text, p_reason text, p_attestation boolean, p_admin_id uuid)
 RETURNS TABLE(settled_id uuid, adjustment_amount numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_payout RECORD;
  v_gross NUMERIC;
  v_fees NUMERIC;
  v_gw_fees NUMERIC;
  v_adj_sum NUMERIC;
  v_prior_paid NUMERIC;
  v_available NUMERIC;
  v_shortfall NUMERIC;
BEGIN
  -- Input validation
  IF p_attestation IS NOT TRUE THEN
    RAISE EXCEPTION 'attestation_required' USING ERRCODE = 'P0001';
  END IF;
  IF p_transfer_ref IS NULL OR trim(p_transfer_ref) = '' THEN
    RAISE EXCEPTION 'transfer_reference_required' USING ERRCODE = 'P0001';
  END IF;
  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = 'P0001';
  END IF;
  IF length(trim(p_transfer_ref)) > 100 THEN
    RAISE EXCEPTION 'transfer_reference_too_long' USING ERRCODE = 'P0001';
  END IF;

  -- Lock payout row
  SELECT id, business_id, net_amount, status, transfer_method, currency
  INTO v_payout
  FROM public.business_payouts
  WHERE id = p_payout_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_payout.status <> 'approved' THEN
    RAISE EXCEPTION 'ineligible_status: %', v_payout.status USING ERRCODE = 'P0001';
  END IF;
  IF v_payout.transfer_method <> 'manual_bank' THEN
    RAISE EXCEPTION 'ineligible_method: %', v_payout.transfer_method USING ERRCODE = 'P0001';
  END IF;

  -- Advisory lock: serializes against finalize_refund_execution
  PERFORM pg_advisory_xact_lock(hashtext('payout_settle:' || v_payout.business_id::text));

 IF v_payout.currency IS NULL OR v_payout.currency !~ '^[A-Z]{3}$' THEN
   RAISE EXCEPTION 'currency_reconciliation_required:payout' USING ERRCODE='P0001';
 END IF;
 IF EXISTS (SELECT 1 FROM public.business_payouts h WHERE h.business_id=v_payout.business_id
  AND (h.currency IS NULL OR h.currency !~ '^[A-Z]{3}$')) THEN
   RAISE EXCEPTION 'currency_reconciliation_required:payout_history' USING ERRCODE='P0001';
 END IF;
 IF EXISTS (SELECT 1 FROM public.payout_adjustments h WHERE h.business_id=v_payout.business_id
  AND (h.currency IS NULL OR h.currency !~ '^[A-Z]{3}$')) THEN
   RAISE EXCEPTION 'currency_reconciliation_required:adjustments' USING ERRCODE='P0001';
 END IF;
 IF EXISTS (SELECT 1 FROM public.platform_fees f LEFT JOIN public.payments pay ON pay.id=f.payment_id
  WHERE f.business_id=v_payout.business_id AND f.is_direct_transfer=false AND f.refunded_at IS NULL
   AND (pay.id IS NULL OR pay.currency IS NULL OR pay.currency !~ '^[A-Z]{3}$'
    OR pay.business_id IS DISTINCT FROM v_payout.business_id)) THEN
   RAISE EXCEPTION 'currency_reconciliation_required:fees' USING ERRCODE='P0001';
 END IF;


  -- Authoritative balance check
  SELECT COALESCE(SUM(f.transaction_amount),0),
    COALESCE(SUM(CASE WHEN NOT f.waived THEN f.fee_total ELSE 0 END),0),
    COALESCE(SUM(f.gateway_fee),0)
  INTO v_gross,v_fees,v_gw_fees
  FROM public.platform_fees f JOIN public.payments pay ON pay.id=f.payment_id
  WHERE f.business_id=v_payout.business_id AND f.is_direct_transfer=false
   AND f.refunded_at IS NULL AND pay.currency=v_payout.currency
   AND pay.business_id=v_payout.business_id
   AND private.dva_payable_at_661(pay, f.created_at) IS NOT NULL;

  SELECT COALESCE(SUM(amount), 0) INTO v_adj_sum
  FROM public.payout_adjustments WHERE business_id = v_payout.business_id AND currency = v_payout.currency;

  SELECT COALESCE(SUM(net_amount), 0) INTO v_prior_paid
  FROM public.business_payouts
  WHERE business_id = v_payout.business_id
    AND status IN ('paid', 'processing', 'review_required', 'approved')
    AND id <> p_payout_id AND currency = v_payout.currency;

  v_available := GREATEST(0, v_gross - v_fees - v_gw_fees + v_adj_sum - v_prior_paid);

  -- Calculate shortfall
  v_shortfall := v_payout.net_amount - v_available;

  -- If balance is sufficient, use normal settlement (no adjustment needed)
  -- If shortfall exists, create a reconciliation adjustment
  IF v_shortfall > 0.01 THEN
    INSERT INTO public.payout_adjustments (
      business_id, amount, reason, payment_id, currency
    ) VALUES (
      v_payout.business_id,
      -v_shortfall,
      'Force-settle reconciliation: ' || trim(p_reason),
      NULL,
      v_payout.currency
    );
  ELSE
    v_shortfall := 0;
  END IF;

  -- Transition: approved → paid
  UPDATE public.business_payouts
  SET status = 'paid',
      transfer_reference = trim(p_transfer_ref),
      paid_at = NOW(),
      updated_at = NOW()
  WHERE id = p_payout_id
    AND status = 'approved'
    AND transfer_method = 'manual_bank';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'cas_conflict' USING ERRCODE = 'P0001';
  END IF;

  -- Audit log with reconciliation details
  INSERT INTO public.admin_audit_logs (
    actor_id, action, entity_type, entity_id, details
  ) VALUES (
    p_admin_id,
    'force_settle_executed_transfer',
    'business_payout',
    p_payout_id,
    jsonb_build_object(
      'business_id', v_payout.business_id,
      'amount', v_payout.net_amount,
      'currency', v_payout.currency,
      'transfer_reference', trim(p_transfer_ref),
      'reason', trim(p_reason),
      'attestation', 'Admin attested that bank transfer was already executed',
      'shortfall', v_shortfall,
      'available_at_settlement', v_available,
      'reconciliation_adjustment', CASE WHEN v_shortfall > 0.01 THEN -v_shortfall ELSE 0 END
    )
  );

  RETURN QUERY SELECT p_payout_id, CASE WHEN v_shortfall > 0.01 THEN -v_shortfall ELSE 0::NUMERIC END;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tax_refund_payout_projection_980(p_business_id uuid, p_currency text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE affected boolean; gross numeric; fees numeric; gateway numeric; adjustments numeric; commitments numeric;
BEGIN
  IF p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'currency_required'; END IF;
  PERFORM accounting_private.accounting_business_lock(p_business_id);
  SELECT EXISTS(SELECT 1 FROM public.payout_adjustments WHERE business_id=p_business_id
    AND currency=p_currency AND tax_refund_id IS NOT NULL) INTO affected;
  IF NOT affected THEN RETURN jsonb_build_object('affected',false); END IF;
  IF EXISTS(SELECT 1 FROM public.business_payouts WHERE business_id=p_business_id AND (currency IS NULL OR currency !~ '^[A-Z]{3}$'))
    OR EXISTS(SELECT 1 FROM public.payout_adjustments WHERE business_id=p_business_id AND (currency IS NULL OR currency !~ '^[A-Z]{3}$'))
    OR EXISTS(SELECT 1 FROM public.platform_fees f LEFT JOIN public.payments p ON p.id=f.payment_id
      WHERE f.business_id=p_business_id AND f.refunded_at IS NULL AND
       (f.is_direct_transfer IS NULL OR (f.is_direct_transfer=false AND
        (p.id IS NULL OR p.currency IS NULL OR p.currency !~ '^[A-Z]{3}$' OR p.business_id IS DISTINCT FROM p_business_id))))
    THEN RAISE EXCEPTION 'tax_payout_history_reconciliation_required'; END IF;
  SELECT COALESCE(sum(f.transaction_amount),0),COALESCE(sum(CASE WHEN NOT f.waived THEN f.fee_total ELSE 0 END),0),COALESCE(sum(f.gateway_fee),0)
  INTO gross,fees,gateway FROM public.platform_fees f JOIN public.payments p ON p.id=f.payment_id
  WHERE f.business_id=p_business_id AND p.business_id=p_business_id AND p.currency=p_currency
    AND f.is_direct_transfer=false AND f.refunded_at IS NULL
    AND private.dva_payable_at_661(p, f.created_at) IS NOT NULL;
  SELECT COALESCE(sum(amount),0) INTO adjustments FROM public.payout_adjustments
    WHERE business_id=p_business_id AND currency=p_currency;
  SELECT COALESCE(sum(net_amount),0) INTO commitments FROM public.business_payouts
    WHERE business_id=p_business_id AND currency=p_currency
      AND status IN ('paid','pending','held','approved','processing','review_required');
  RETURN jsonb_build_object('affected',true,'gross',gross,'platformFee',fees,'gatewayFee',gateway,
    'adjustments',adjustments,'commitments',commitments,
    'netAvailable',greatest(0,gross-fees-gateway+adjustments-commitments));
END $function$;

CREATE OR REPLACE FUNCTION private.fee_only_sales(p_business_id uuid, p_currency text, p_refund_id uuid)
 RETURNS TABLE(payment_id uuid, refund_id uuid, refund_amount numeric, gateway_fee numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
-- M580: the sales behind a fee-only debt, one row each.
#variable_conflict use_column
DECLARE v_boundary timestamptz;
BEGIN
  SELECT greatest(
    (SELECT max(b.created_at) FROM public.business_payouts b
      WHERE b.business_id = p_business_id AND b.currency = p_currency
        AND (b.status IN ('paid', 'processing', 'review_required') OR (b.status = 'approved' AND b.transfer_method IS NOT NULL)
             OR (b.status = 'rejected' AND b.withheld_at IS NOT NULL AND b.released_at IS NULL))),
    (SELECT max(private.dva_payable_at_661(pay, f.created_at)) FROM public.platform_fees f JOIN public.payments pay ON pay.id = f.payment_id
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
           (r.status = 'success' AND COALESCE(pay.refund_amount, 0) >= pay.amount - COALESCE(pay.waaiio_delivery_amount, 0)
            AND NOT EXISTS (SELECT 1 FROM public.refunds r2 WHERE r2.payment_id = pay.id AND r2.status = 'success'
                              AND (r2.created_at, r2.id) > (r.created_at, r.id)))
           -- Unfinished, waiting, approved, or this refund: it completes the sale.
           OR ((r.id = p_refund_id
                OR (r.status = 'pending' AND (r.dispatched_at IS NOT NULL OR r.approved_at IS NOT NULL))
                OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'))
               AND COALESCE(pay.refund_amount, 0) + r.amount >= pay.amount - COALESCE(pay.waaiio_delivery_amount, 0)))
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT 1) c
   WHERE pay.business_id = p_business_id AND pay.currency = p_currency
     AND private.dva_payable_at_661(pay, f.created_at) IS NOT NULL
     AND NOT private.sale_paid_out(pay.id)
   GROUP BY pay.id, c.id, c.amount;
END
$function$;

DO $m661_after$
DECLARE v record; found_fn record;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('private.payout_figures(uuid,text,uuid)','e000065595fab2c6850004715caff72ece132356056d384dc54dee7f918815e9','2a78776dc02253b7e01e28fafee09bbf','{postgres=X/postgres,service_role=X/postgres}','postgres','{"search_path=\"\""}',true,'v'),
    ('private.create_payout(jsonb)','401da78e1cdedc16bd4acc42b2fe355be8f3871b3e6a8b8e6ebcd9c372772429','f5b573d588198639f31c1553cb89108f','{postgres=X/postgres,service_role=X/postgres}','postgres','{"search_path=\"\""}',true,'v'),
    ('private.sale_paid_out(uuid)','9bec5dddce7d559d90961d60712f453df741eda36704896f3b1fafb86e35ddd6','3b7900c7a459ab8be9e5ad9977b66f8c','{postgres=X/postgres}','postgres','{"search_path=\"\""}',true,'s'),
    ('public.confirm_manual_settlement(uuid,text,boolean,uuid)','7a81d5cdbde8d423d145a0fc3aa293e1d48755892d763184682c4138230609a0','325d62d0e9b8276fef403478f03e10e4','{postgres=X/postgres,service_role=X/postgres}','postgres','{"search_path=public, extensions"}',true,'v'),
    ('public.force_settle_executed_transfer(uuid,text,text,boolean,uuid)','261618f9fa296b94264cbdf51f65c8c503bf19a95905392ca7d693c45b94ce29','d59e3257cb9aa02f66be7ce405dcecf2','{postgres=X/postgres,service_role=X/postgres}','postgres','{"search_path=public, extensions"}',true,'v'),
    ('public.tax_refund_payout_projection_980(uuid,text)','6f01e6b9161ee6c490d24c01a3277021374d853587cfb8401b66f22a81b362e2','8dc01716ab201dcad3e88e2eb802c874','{postgres=X/postgres,service_role=X/postgres}','postgres','{search_path=pg_catalog}',true,'v'),
    ('private.fee_only_sales(uuid,text,uuid)','2f25f626bd4264f56d9ad762f926cf885a5f626e6a5543b865ea9ce3917d0ffa','93763ad82bf45571597a027c2957fd0f','{postgres=X/postgres}','postgres','{"search_path=\"\""}',true,'s')
  ) AS checks(sig,body_sha,def_md5,acl,owner,config,definer,volatility) LOOP
    SELECT p.* INTO found_fn FROM pg_proc p WHERE p.oid=to_regprocedure(v.sig);
    IF NOT FOUND OR encode(sha256(convert_to(found_fn.prosrc,'UTF8')),'hex') IS DISTINCT FROM v.body_sha
      OR md5(pg_get_functiondef(found_fn.oid)) IS DISTINCT FROM v.def_md5
      OR found_fn.proacl::text IS DISTINCT FROM v.acl OR pg_get_userbyid(found_fn.proowner) IS DISTINCT FROM v.owner
      OR found_fn.proconfig::text IS DISTINCT FROM v.config OR found_fn.prosecdef IS DISTINCT FROM v.definer
      OR found_fn.provolatile::text IS DISTINCT FROM v.volatility THEN
      RAISE EXCEPTION 'M661 payout authority drift: %',v.sig;
    END IF;
  END LOOP;
END; $m661_after$;
COMMIT;
