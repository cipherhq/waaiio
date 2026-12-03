-- ══════════════════════════════════════════════════════════
-- 579: Payout creation with the caller's minimum
--
-- private.create_payout (M573) is restated in place with one change: an
-- optional key minimum_amount (a number, whole units, 0 or more). When the
-- payable amount of the new payout is below it, the call is refused with
-- payout_create_refused: below_minimum and nothing is written, so the money
-- waits and adds up with later sales. Without the key, behaviour is as before.
-- Signature, kind, security, search_path, owner and grants are unchanged
-- (checked below). No data is changed. Re-running the file changes nothing.
-- ══════════════════════════════════════════════════════════

-- ── 1. Source pin (the M573 body) ──
DROP TABLE IF EXISTS pg_temp.m579_before;
CREATE TEMP TABLE m579_before AS
SELECT p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace
FROM pg_proc p WHERE p.oid = 'private.create_payout(jsonb)'::regprocedure;

DO $m579_pin$
DECLARE v_oid oid := to_regprocedure('private.create_payout(jsonb)');
BEGIN
  IF v_oid IS NULL THEN RAISE EXCEPTION 'M579: private.create_payout is missing'; END IF;
  IF (SELECT prosrc LIKE '%M579: create a payout%' FROM pg_proc WHERE oid = v_oid) THEN RETURN; END IF;
  IF (SELECT encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') FROM pg_proc WHERE oid = v_oid)
       IS DISTINCT FROM 'c50de0014007eaac4d128273383e66318770f1349ba03a330c0b2606436e4d31'
     OR md5(pg_get_functiondef(v_oid)) IS DISTINCT FROM '601776a7543931b54b4043414962a9b1' THEN
    RAISE EXCEPTION 'M579: private.create_payout source drift';
  END IF;
END $m579_pin$;

-- ── 2. Create a payout, with the caller's minimum ──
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
     AND fr.is_direct_transfer = false AND fr.refunded_at IS NULL AND fr.created_at >= v_from AND fr.created_at < v_to;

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

-- ── 3. Attributes unchanged (DB-002) ──
DO $m579_attributes$
DECLARE b record; a record;
BEGIN
  SELECT * INTO b FROM m579_before;
  SELECT p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace INTO a
    FROM pg_proc p WHERE p.oid = 'private.create_payout(jsonb)'::regprocedure;
  IF (a.prokind, a.prosecdef, a.proconfig, a.proowner, a.acl, a.pronamespace)
     IS DISTINCT FROM (b.prokind, b.prosecdef, b.proconfig, b.proowner, b.acl, b.pronamespace) THEN
    RAISE EXCEPTION 'M579: private.create_payout lost an attribute';
  END IF;
END $m579_attributes$;
DROP TABLE pg_temp.m579_before;

-- ── 4. Verification ──
DO $m579_verify$
DECLARE v_sig text := 'private.create_payout(jsonb)';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND prosecdef AND proconfig = ARRAY['search_path=""']
                   AND prosrc LIKE '%M579: create a payout%' AND prosrc LIKE '%below_minimum%') THEN
    RAISE EXCEPTION 'M579 verify: create_payout not restated';
  END IF;
  IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
     OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.svc_create_payout(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M579 verify: create_payout grants';
  END IF;
END $m579_verify$;
