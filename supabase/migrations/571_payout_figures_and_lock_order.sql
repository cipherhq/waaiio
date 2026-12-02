-- ══════════════════════════════════════════════════════════
-- 571: Payout figures from one database function, and one lock order
--
-- Figures. New private.payout_figures(shop, currency[, payout]) works out, per
-- shop and currency, from Waaiio-held money only:
--   * owed now = held sales - Waaiio fees - recorded provider fees
--     + settlement lines - hold-back - every payout that is paid, being sent,
--     needing review, approved, pending or held (can be below 0);
--   * for a payout P: owed at week end (sales, lines and hold-back up to P's
--     covered_to, minus payouts paid, being sent or needing review, minus open
--     payouts that end on or before P), owed now without P, and payable for P
--     = max(0, the smaller of owed at week end and owed now without P and
--     without the open payouts that end after P).
-- A sale counts as Waaiio-held only through its own fee row
-- (platform_fees.is_direct_transfer = false, joined by payment_id); a payment
-- with no fee row, or a direct fee row, is never in the figures. Fee rows of
-- sales refunded in full are left out (their settlement line carries the
-- provider fee). Hold-back = refunds of Waaiio-held sales sent and not
-- finished (pending and sent, provider_pending, provider_ambiguous,
-- provider_success_unfinalized), at their full amount; it ends in the same
-- transaction that writes the refund's line. The figures refuse a shop rather
-- than guess: deferred refund exceptions; accounting hold or enrolled
-- payments; fee rows with no payment, unknown custody or another shop's
-- payment, payouts or lines with no currency (old records); a held sale whose
-- payment currency is not valid (currency review).
--
-- Stop at sending. public.claim_refund_dispatch takes the shop lock first and,
-- for a refund of a Waaiio-held sale, re-checks the shop's open payouts
-- (pending, held, or approved with no method): oldest first, each must be
-- within its own payable; then, while owed now is below 0, the newest is
-- stopped. A stopped payout becomes 'rejected' with stopped_by_refund_id set,
-- its linked older-style lines are released, and one audit row records the
-- refund, the earlier status and amount. The refund itself never fails because
-- of a payout. Refunds of connected, own-key or split sales stop nothing.
--
-- Lock order. accounting_private.accounting_business_lock is taken before any
-- payout row lock in: claim_payout_for_transfer and confirm_manual_settlement
-- (restated, search_path kept), the 2-argument reject (body moved to a private
-- owner-rights function; the public function stays an invoker wrapper), and
-- new functions for manual approve, release from hold, and the Paystack and
-- Stripe transfer status changes, each behind a public.svc_* invoker wrapper.
-- The three claim-token marks (provider submitted, transfer failed, review
-- required) are restated to take the same lock before their row update.
-- Claim, approve and release compare the payout with owed now without it,
-- inside the lock: too much stops it (claim then returns no row); confirm
-- refuses with payout_exceeds_owed_now.
--
-- Marks. New columns business_payouts.stopped_by_refund_id and hold_reason.
-- service_role keeps UPDATE on the columns that existed before only; the new
-- columns are written by these functions.
--
-- Access follows M481 (service_role has USAGE on schema private) and M518
-- (private SECURITY DEFINER bodies with EXECUTE for service_role only, called
-- through public SECURITY INVOKER wrappers).
--
-- No data is changed. Re-running the file changes nothing.
-- ══════════════════════════════════════════════════════════

-- ── 1. Marks ──
ALTER TABLE public.business_payouts ADD COLUMN IF NOT EXISTS stopped_by_refund_id uuid;
ALTER TABLE public.business_payouts ADD COLUMN IF NOT EXISTS hold_reason text;

DO $m571_marks$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.business_payouts'::regclass
                   AND conname = 'business_payouts_stopped_by_refund_id_fkey') THEN
    ALTER TABLE public.business_payouts ADD CONSTRAINT business_payouts_stopped_by_refund_id_fkey
      FOREIGN KEY (stopped_by_refund_id) REFERENCES public.refunds(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.business_payouts'::regclass
                   AND conname = 'payout_stopped_is_rejected_571') THEN
    ALTER TABLE public.business_payouts ADD CONSTRAINT payout_stopped_is_rejected_571
      CHECK (stopped_by_refund_id IS NULL OR status = 'rejected');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.business_payouts'::regclass
                   AND conname = 'payout_hold_reason_571') THEN
    ALTER TABLE public.business_payouts ADD CONSTRAINT payout_hold_reason_571
      CHECK (hold_reason IS NULL OR hold_reason IN ('first_payout_new_sum', 'payout_did_not_go_through'));
  END IF;
END $m571_marks$;

-- service_role keeps UPDATE on the columns that existed before, not on the marks.
DO $m571_column_grants$
DECLARE v_cols text;
BEGIN
  IF has_table_privilege('service_role', 'public.business_payouts', 'UPDATE') THEN
    SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO v_cols
    FROM pg_attribute
    WHERE attrelid = 'public.business_payouts'::regclass AND attnum > 0 AND NOT attisdropped
      AND attname NOT IN ('stopped_by_refund_id', 'hold_reason');
    REVOKE UPDATE ON public.business_payouts FROM service_role;
    EXECUTE format('GRANT UPDATE (%s) ON public.business_payouts TO service_role', v_cols);
  END IF;
END $m571_column_grants$;

-- ── 2. Figures ──
CREATE OR REPLACE FUNCTION private.payout_figures(p_business_id uuid, p_currency text, p_payout_id uuid DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M571: payout figures (one sum).
DECLARE
  v_sales numeric; v_fees numeric; v_gw numeric; v_lines numeric; v_hold numeric; v_commit numeric; v_owed numeric;
  p record; v_without numeric; v_later numeric;
  w_sales numeric; w_fees numeric; w_gw numeric; w_lines numeric; w_hold numeric; w_commit numeric; v_week_end numeric;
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
     AND f.is_direct_transfer = false AND f.refunded_at IS NULL;
  SELECT COALESCE(sum(a.amount), 0) INTO v_lines FROM public.payout_adjustments a
   WHERE a.business_id = p_business_id AND a.currency = p_currency;
  SELECT COALESCE(sum(r.amount), 0) INTO v_hold
    FROM public.refunds r JOIN public.payments pay ON pay.id = r.payment_id
   WHERE r.business_id = p_business_id AND pay.business_id = p_business_id AND pay.currency = p_currency
     AND ((r.status = 'pending' AND r.dispatched_at IS NOT NULL)
          OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized'))
     AND EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = r.payment_id
                   AND f.business_id = p_business_id AND f.is_direct_transfer = false);
  SELECT COALESCE(sum(b.net_amount), 0) INTO v_commit FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency
     AND b.status IN ('paid', 'processing', 'review_required', 'approved', 'pending', 'held');
  v_owed := v_sales - v_fees - v_gw + v_lines - v_hold - v_commit;
  v_result := jsonb_build_object('owed_now', v_owed, 'sales', v_sales, 'platform_fees', v_fees, 'gateway_fees', v_gw,
                                 'lines', v_lines, 'hold_back', v_hold, 'payouts', v_commit);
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
     AND f.is_direct_transfer = false AND f.refunded_at IS NULL AND f.created_at < p.cut;
  SELECT COALESCE(sum(a.amount), 0) INTO w_lines FROM public.payout_adjustments a
   WHERE a.business_id = p_business_id AND a.currency = p_currency AND a.created_at < p.cut;
  SELECT COALESCE(sum(r.amount), 0) INTO w_hold
    FROM public.refunds r JOIN public.payments pay ON pay.id = r.payment_id
   WHERE r.business_id = p_business_id AND pay.business_id = p_business_id AND pay.currency = p_currency
     AND r.created_at < p.cut
     AND ((r.status = 'pending' AND r.dispatched_at IS NOT NULL)
          OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized'))
     AND EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = r.payment_id
                   AND f.business_id = p_business_id AND f.is_direct_transfer = false);
  SELECT COALESCE(sum(b.net_amount), 0) INTO w_commit FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency AND b.id <> p.id
     AND (b.status IN ('paid', 'processing', 'review_required')
          OR (b.status IN ('pending', 'held', 'approved')
              AND COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) <= p.cut));
  v_week_end := w_sales - w_fees - w_gw + w_lines - w_hold - w_commit;

  RETURN v_result || jsonb_build_object(
    'owed_at_week_end', v_week_end,
    'owed_now_without_payout', v_without,
    'payable', greatest(0, least(v_week_end, v_without + v_later)));
END
$function$;

-- ── 3. Stop ──
-- Stops one payout for a refund: rejected, marked, linked older-style lines
-- released, one audit row. Callers hold the shop lock.
CREATE OR REPLACE FUNCTION private.stop_payout(p_payout_id uuid, p_refund_id uuid, p_cause text, p_figure numeric)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M571: stop a payout for a refund.
DECLARE v record; v_actor uuid;
BEGIN
  SELECT b.id, b.business_id, b.currency, b.status, b.net_amount INTO v
    FROM public.business_payouts b WHERE b.id = p_payout_id FOR UPDATE;
  IF NOT FOUND OR v.status NOT IN ('pending', 'held', 'approved') THEN RETURN false; END IF;
  UPDATE public.business_payouts
     SET status = 'rejected', stopped_by_refund_id = p_refund_id, rejected_reason = 'stopped_by_refund', updated_at = now()
   WHERE id = p_payout_id;
  UPDATE public.payout_adjustments SET applied_to_payout_id = NULL WHERE applied_to_payout_id = p_payout_id;
  SELECT pr.id INTO v_actor FROM public.refunds r JOIN public.profiles pr ON pr.id = r.initiated_by WHERE r.id = p_refund_id;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES (v_actor, 'payout_stopped_by_refund', 'business_payout', p_payout_id,
          jsonb_build_object('refund_id', p_refund_id, 'business_id', v.business_id, 'currency', v.currency,
                             'old_status', v.status, 'old_amount', v.net_amount, 'cause', p_cause, 'figure', p_figure));
  RETURN true;
END
$function$;

-- The stop test for one refund at sending (§2.2 of the plan).
CREATE OR REPLACE FUNCTION private.stop_payouts_for_refund(p_refund_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M571: stop at sending.
DECLARE r record; v_currency text; f jsonb; q record; n integer := 0;
BEGIN
  SELECT x.id, x.business_id, x.payment_id INTO r FROM public.refunds x WHERE x.id = p_refund_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  -- Waaiio-held is decided by the sale's own fee row.
  IF NOT EXISTS (SELECT 1 FROM public.platform_fees fr WHERE fr.payment_id = r.payment_id
                   AND fr.business_id = r.business_id AND fr.is_direct_transfer = false) THEN
    RETURN 0;
  END IF;
  PERFORM accounting_private.accounting_business_lock(r.business_id);
  SELECT pay.currency INTO v_currency FROM public.payments pay WHERE pay.id = r.payment_id;

  IF v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$' THEN
    f := jsonb_build_object('refused', 'currency_review');
  ELSE
    f := private.payout_figures(r.business_id, v_currency);
  END IF;
  IF f ? 'refused' THEN
    -- The figures cannot be trusted: stop what may still be stopped under any
    -- hold (pending and held), in the refund's currency or, if that is not
    -- known, in every currency.
    FOR q IN SELECT b.id FROM public.business_payouts b
              WHERE b.business_id = r.business_id AND b.status IN ('pending', 'held')
                AND (v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$' OR b.currency = v_currency)
              ORDER BY b.created_at, b.id LOOP
      IF private.stop_payout(q.id, r.id, 'figures_refused:' || (f->>'refused'), NULL) THEN n := n + 1; END IF;
    END LOOP;
    RETURN n;
  END IF;

  -- Oldest first: each open payout within its own payable.
  FOR q IN SELECT b.id FROM public.business_payouts b
            WHERE b.business_id = r.business_id AND b.currency = v_currency
              AND (b.status IN ('pending', 'held') OR (b.status = 'approved' AND b.transfer_method IS NULL))
            ORDER BY COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')), b.created_at, b.id LOOP
    f := private.payout_figures(r.business_id, v_currency, q.id);
    IF (SELECT b.net_amount FROM public.business_payouts b WHERE b.id = q.id) > (f->>'payable')::numeric THEN
      IF private.stop_payout(q.id, r.id, 'over_payable', (f->>'payable')::numeric) THEN n := n + 1; END IF;
    END IF;
  END LOOP;

  -- Then all together within owed now: stop the newest first.
  LOOP
    f := private.payout_figures(r.business_id, v_currency);
    EXIT WHEN (f->>'owed_now')::numeric >= 0;
    SELECT b.id INTO q FROM public.business_payouts b
     WHERE b.business_id = r.business_id AND b.currency = v_currency
       AND (b.status IN ('pending', 'held') OR (b.status = 'approved' AND b.transfer_method IS NULL))
     ORDER BY COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) DESC, b.created_at DESC, b.id DESC
     LIMIT 1;
    EXIT WHEN NOT FOUND;
    IF private.stop_payout(q.id, r.id, 'over_owed_now', (f->>'owed_now')::numeric) THEN n := n + 1; ELSE EXIT; END IF;
  END LOOP;
  RETURN n;
END
$function$;

-- Claim, approve and release: the payout must be within owed now without it.
-- Returns 'ok', 'hold' (accounting hold: the existing hold guard decides),
-- 'stopped' (too much: stopped for the shop's latest refund of a held sale),
-- or 'refused:<reason>'. Callers hold the shop lock and the payout row.
CREATE OR REPLACE FUNCTION private.check_payout_owed_now(p_payout_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M571: amount check inside the lock.
DECLARE p record; f jsonb; v_refund uuid;
BEGIN
  SELECT b.business_id, b.currency, b.net_amount INTO p FROM public.business_payouts b WHERE b.id = p_payout_id;
  IF NOT FOUND THEN RETURN 'refused:payout_not_found'; END IF;
  IF p.currency IS NULL OR p.currency !~ '^[A-Z]{3}$' THEN RETURN 'refused:old_records'; END IF;
  f := private.payout_figures(p.business_id, p.currency, p_payout_id);
  IF f ? 'refused' THEN
    RETURN CASE WHEN f->>'refused' = 'accounting_hold' THEN 'hold' ELSE 'refused:' || (f->>'refused') END;
  END IF;
  IF p.net_amount <= (f->>'owed_now_without_payout')::numeric THEN RETURN 'ok'; END IF;
  SELECT r.id INTO v_refund FROM public.refunds r JOIN public.payments pay ON pay.id = r.payment_id
   WHERE r.business_id = p.business_id AND pay.currency = p.currency
     AND EXISTS (SELECT 1 FROM public.platform_fees fr WHERE fr.payment_id = r.payment_id
                   AND fr.business_id = p.business_id AND fr.is_direct_transfer = false)
   ORDER BY r.created_at DESC, r.id DESC LIMIT 1;
  IF v_refund IS NOT NULL
     AND private.stop_payout(p_payout_id, v_refund, 'over_owed_now_at_check', (f->>'owed_now_without_payout')::numeric) THEN
    RETURN 'stopped';
  END IF;
  RETURN 'refused:over_owed_now';
END
$function$;

-- ── 4. Restated functions: source pins ──
DO $m571_pin$
DECLARE
  v record;
BEGIN
  FOR v IN SELECT * FROM (VALUES
      ('public.claim_refund_dispatch(uuid,uuid)',
       'a8e9515b536ae964af521c447bbfffed5419f49ac948efca2635deca799107df', '759fc12a1dff3c8f4900851662409fea'),
      ('public.claim_payout_for_transfer(uuid,text,uuid)',
       'd2efb99ccc55749cf22e653fc1887fc10c559605a8728cfbdb5c1338c2d54cc9', '594733770d710de1633b11d65f4c3163'),
      ('public.confirm_manual_settlement(uuid,text,boolean,uuid)',
       '6c7f7a3031bdaf66516c414a964b108e3e938b95bd9709aea9509b3fff7b212b', 'd095e0ca41bddf791a32a8b80cd498b1'),
      ('public.reject_payout_and_release_adjustments(uuid,text)',
       '1f97fddb1a7f59656bc3f045c3d6a235bd4f596d589c407cfd30663e346baa77', '2b47c48f89a351162652f2d8314176b7'),
      ('public.mark_payout_provider_submitted(uuid,uuid,text)',
       '955c46d8655af71c4b3ae61652859f82746c787a269540b3a2e53b8005e5cefb', 'ef1042f7ff55d788e8dc88d8d2f14abb'),
      ('public.mark_payout_transfer_failed(uuid,uuid)',
       'f804254a89143991b28a12263505385dc48776cdcedce4b7be35c8f73f171463', '822dc1539751804fe7bc4d2d2f8f73e9'),
      ('public.mark_payout_review_required(uuid,uuid)',
       'd91dccc3dc1200a0a61b66f28e2f4e672de9a7ce75c8f0ac06a9b92cc49cf22b', 'd0d3826c2fb6f283b63bbc22cc8b9662')
    ) AS t(sig, body_sha, def_md5) LOOP
    IF to_regprocedure(v.sig) IS NULL THEN RAISE EXCEPTION 'M571: % is missing', v.sig; END IF;
    CONTINUE WHEN (SELECT prosrc LIKE '%M571: shop lock first%' FROM pg_proc WHERE oid = to_regprocedure(v.sig));
    IF (SELECT encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') FROM pg_proc WHERE oid = to_regprocedure(v.sig)) IS DISTINCT FROM v.body_sha
       OR md5(pg_get_functiondef(to_regprocedure(v.sig))) IS DISTINCT FROM v.def_md5 THEN
      RAISE EXCEPTION 'M571: % source drift', v.sig;
    END IF;
  END LOOP;
END $m571_pin$;

DROP TABLE IF EXISTS pg_temp.m571_before;
CREATE TEMP TABLE m571_before AS
SELECT p.oid::regprocedure::text AS sig, p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace
FROM pg_proc p WHERE p.oid IN ('public.claim_refund_dispatch(uuid,uuid)'::regprocedure,
                               'public.claim_payout_for_transfer(uuid,text,uuid)'::regprocedure,
                               'public.confirm_manual_settlement(uuid,text,boolean,uuid)'::regprocedure,
                               'public.reject_payout_and_release_adjustments(uuid,text)'::regprocedure,
                               'public.mark_payout_provider_submitted(uuid,uuid,text)'::regprocedure,
                               'public.mark_payout_transfer_failed(uuid,uuid)'::regprocedure,
                               'public.mark_payout_review_required(uuid,uuid)'::regprocedure);

-- ── 5. claim_refund_dispatch: shop lock first, stop at sending ──
CREATE OR REPLACE FUNCTION public.claim_refund_dispatch(p_refund_id uuid, p_recovery_token uuid DEFAULT NULL::uuid)
 RETURNS TABLE(claimed boolean, refund_id uuid, payment_id uuid, amount numeric, gateway text, gateway_reference text, refund_type text, is_direct_split boolean, connect_account_id text, provider_connection_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_refund RECORD; v_business UUID;
BEGIN
  -- M571: shop lock first, before the refund row (one lock order with payouts).
  SELECT r.business_id INTO v_business FROM public.refunds r WHERE r.id = p_refund_id;
  IF v_business IS NOT NULL THEN
    PERFORM accounting_private.accounting_business_lock(v_business);
  END IF;

  IF p_recovery_token IS NOT NULL THEN
    -- Token-bound claim: only the holder of the active recovery token can dispatch.
    -- PRESERVE dispatched_at: the replay-safety window is anchored to the FIRST
    -- provider dispatch, never refreshed by recovery/replay claims. This prevents
    -- repeated recoveries from extending eligibility beyond the provider's idempotency
    -- window (e.g., Stripe's 24h key pruning).
    UPDATE public.refunds r
    SET recovery_token = NULL, recovery_claimed_at = NULL
    WHERE r.id = p_refund_id AND r.status = 'pending' AND r.recovery_token = p_recovery_token
    RETURNING r.id, r.payment_id, r.amount, r.gateway, r.refund_type, r.is_direct_split, r.connect_account_id, r.provider_connection_id
    INTO v_refund;
  ELSE
    -- Normal claim: pending + never dispatched
    UPDATE public.refunds r
    SET dispatched_at = now()
    WHERE r.id = p_refund_id AND r.status = 'pending' AND r.dispatched_at IS NULL AND r.recovery_token IS NULL
    RETURNING r.id, r.payment_id, r.amount, r.gateway, r.refund_type, r.is_direct_split, r.connect_account_id, r.provider_connection_id
    INTO v_refund;
  END IF;

  IF NOT FOUND THEN
    claimed := false; RETURN NEXT; RETURN;
  END IF;

  claimed := true;
  refund_id := v_refund.id; payment_id := v_refund.payment_id; amount := v_refund.amount;
  gateway := v_refund.gateway; refund_type := v_refund.refund_type; is_direct_split := v_refund.is_direct_split;
  connect_account_id := v_refund.connect_account_id; provider_connection_id := v_refund.provider_connection_id;

  SELECT p.gateway_reference INTO gateway_reference FROM public.payments p WHERE p.id = v_refund.payment_id;

  -- M571: stop at sending. A refund never fails because of a payout: a failed
  -- stop is rolled back on its own and recorded; claim, approve, release and
  -- confirm re-check the amount before money leaves.
  BEGIN
    PERFORM private.stop_payouts_for_refund(v_refund.id);
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES (NULL, 'payout_stop_failed', 'refund', v_refund.id, jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
  END;
  RETURN NEXT;
END;
$function$;

-- ── 6. claim_payout_for_transfer: shop lock first, owed-now check ──
CREATE OR REPLACE FUNCTION public.claim_payout_for_transfer(p_payout_id uuid, p_transfer_method text, p_approved_by uuid DEFAULT NULL::uuid)
 RETURNS TABLE(claimed_id uuid, claimed_token uuid, idempotency_key text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_token UUID;
  v_key TEXT;
  v_business UUID;
  v_status TEXT;
  v_method TEXT;
BEGIN
  -- Only automated transfer methods may claim
  IF p_transfer_method NOT IN ('paystack_transfer', 'stripe_transfer') THEN
    RAISE EXCEPTION 'Unsupported transfer method: %', p_transfer_method
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- M571: shop lock first, then the payout row; a claimable payout must be
  -- within owed now without it, or it is stopped (or refused) and no row is
  -- returned. Under an accounting hold the existing hold guard decides.
  SELECT bp.business_id INTO v_business FROM public.business_payouts bp WHERE bp.id = p_payout_id;
  IF FOUND THEN
    PERFORM accounting_private.accounting_business_lock(v_business);
    SELECT bp.status, bp.transfer_method INTO v_status, v_method
      FROM public.business_payouts bp WHERE bp.id = p_payout_id FOR UPDATE;
    IF v_status IN ('pending', 'approved', 'held') AND (v_method IS NULL OR v_method IS DISTINCT FROM 'manual_bank')
       AND private.check_payout_owed_now(p_payout_id) NOT IN ('ok', 'hold') THEN
      RETURN;
    END IF;
  END IF;

  -- Generate server-side values
  v_token := gen_random_uuid();
  v_key := 'payout_' || p_payout_id::text;

  -- RETURN QUERY: returns zero rows when CAS predicate fails (M292 contract).
  -- DO NOT use INTO + RETURN NEXT — that returns one NULL row on miss.
  RETURN QUERY
  UPDATE public.business_payouts
  SET status = 'processing',
    claim_token = v_token,
    provider_idempotency_key = v_key,
    processing_started_at = NOW(),
    transfer_method = p_transfer_method,
    approved_by = COALESCE(p_approved_by, approved_by),
    approved_at = COALESCE(approved_at, NOW()),
    updated_at = NOW()
  WHERE id = p_payout_id
    AND status IN ('pending', 'approved', 'held')
    AND (transfer_method IS NULL OR transfer_method IS DISTINCT FROM 'manual_bank')
  RETURNING
    id AS claimed_id,
    claim_token AS claimed_token,
    provider_idempotency_key AS idempotency_key;
END;
$function$;

-- ── 7. confirm_manual_settlement: shop lock first, owed-now check ──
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
   AND pay.business_id=v_payout.business_id;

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

-- ── 8. Reject: owner-rights body with the shop lock first; public wrapper ──
CREATE OR REPLACE FUNCTION private.reject_payout(p_payout_id uuid, p_reason text)
 RETURNS TABLE(rejected_id uuid, adjustments_released integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M571: 2-argument reject ("pay later") with the shop lock first.
DECLARE
  v_business      uuid;
  v_payout        record;
  v_has_pending   boolean;
  v_has_failed    boolean;
  v_released      int := 0;
BEGIN
  SELECT bp.business_id INTO v_business FROM public.business_payouts bp WHERE bp.id = p_payout_id;
  IF FOUND THEN
    PERFORM accounting_private.accounting_business_lock(v_business);
  END IF;

  -- Lock the payout row to prevent concurrent modifications
  SELECT id, status, transfer_method, flags
    INTO v_payout
    FROM public.business_payouts
   WHERE id = p_payout_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout_not_found';
  END IF;

  -- Only eligible statuses can be rejected
  IF v_payout.status NOT IN ('pending', 'approved', 'held') THEN
    RAISE EXCEPTION 'ineligible_status: %', v_payout.status;
  END IF;

  -- Approval may commit after the route precheck while this RPC waits for
  -- its row lock. Recheck the manual settlement state under that same lock.
  IF v_payout.status = 'approved' AND v_payout.transfer_method = 'manual_bank' THEN
    RAISE EXCEPTION 'manual_settlement_in_flight';
  END IF;

  -- A payout with a pending or failed linkage flag represents an unresolved
  -- adjustment state: rejecting it would orphan the deductions.
  v_has_pending := public.payout_flag_present(v_payout.flags, 'adjustment_link_pending');
  v_has_failed  := public.payout_flag_present(v_payout.flags, 'adjustment_link_failed');

  IF v_has_pending OR v_has_failed THEN
    RAISE EXCEPTION 'linkage_flag_blocks_rejection: %',
      CASE WHEN v_has_failed THEN 'adjustment_link_failed'
           ELSE 'adjustment_link_pending'
      END;
  END IF;

  UPDATE public.business_payouts
     SET status          = 'rejected',
         rejected_reason = p_reason,
         updated_at      = now()
   WHERE id = p_payout_id;

  -- Release linked adjustments so they roll into the next payout
  UPDATE public.payout_adjustments
     SET applied_to_payout_id = NULL
   WHERE applied_to_payout_id = p_payout_id;

  GET DIAGNOSTICS v_released = ROW_COUNT;

  RETURN QUERY SELECT p_payout_id, v_released;
END;
$function$;

CREATE OR REPLACE FUNCTION public.reject_payout_and_release_adjustments(p_payout_id uuid, p_reason text)
 RETURNS TABLE(rejected_id uuid, adjustments_released integer)
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  -- M571: shop lock first, in the owner-rights body (service_role has no
  -- access to accounting_private).
  RETURN QUERY SELECT r.rejected_id, r.adjustments_released FROM private.reject_payout(p_payout_id, p_reason) r;
END;
$function$;

-- ── 8b. Claim-token marks: shop lock first (bodies otherwise unchanged) ──
CREATE OR REPLACE FUNCTION public.mark_payout_provider_submitted(p_payout_id uuid, p_claim_token uuid, p_gateway_transfer_code text)
 RETURNS TABLE(submitted_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_business uuid;
BEGIN
  IF p_gateway_transfer_code IS NULL OR p_gateway_transfer_code = '' THEN
    RAISE EXCEPTION 'gateway_transfer_code is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- M571: shop lock first, before the payout row (one lock order).
  SELECT bp.business_id INTO v_business FROM business_payouts bp WHERE bp.id = p_payout_id;
  IF FOUND THEN
    PERFORM pg_advisory_xact_lock(hashtext('payout_settle:' || v_business::text));
  END IF;

  RETURN QUERY
  UPDATE business_payouts
  SET
    gateway_transfer_code = p_gateway_transfer_code,
    updated_at = NOW()
  WHERE id = p_payout_id
    AND claim_token = p_claim_token
    AND status = 'processing'
  RETURNING id AS submitted_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.mark_payout_transfer_failed(p_payout_id uuid, p_claim_token uuid)
 RETURNS TABLE(failed_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_business uuid;
BEGIN
  -- M571: shop lock first, before the payout row (one lock order).
  SELECT bp.business_id INTO v_business FROM business_payouts bp WHERE bp.id = p_payout_id;
  IF FOUND THEN
    PERFORM pg_advisory_xact_lock(hashtext('payout_settle:' || v_business::text));
  END IF;

  RETURN QUERY
  UPDATE business_payouts
  SET
    status = 'failed',
    updated_at = NOW()
  WHERE id = p_payout_id
    AND claim_token = p_claim_token
    AND status = 'processing'
  RETURNING id AS failed_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.mark_payout_review_required(p_payout_id uuid, p_claim_token uuid)
 RETURNS TABLE(review_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_business uuid;
BEGIN
  -- M571: shop lock first, before the payout row (one lock order).
  SELECT bp.business_id INTO v_business FROM business_payouts bp WHERE bp.id = p_payout_id;
  IF FOUND THEN
    PERFORM pg_advisory_xact_lock(hashtext('payout_settle:' || v_business::text));
  END IF;

  RETURN QUERY
  UPDATE business_payouts
  SET
    status = 'review_required',
    updated_at = NOW()
  WHERE id = p_payout_id
    AND claim_token = p_claim_token
    AND status = 'processing'
  RETURNING id AS review_id;
END;
$function$;

-- ── 9. New payout writers, shop lock first ──
CREATE OR REPLACE FUNCTION private.approve_manual_payout(p_payout_id uuid, p_admin_id uuid, p_reference text DEFAULT NULL, p_notes text DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M571: manual (bank) approve with the shop lock first and the owed-now check.
DECLARE v_business uuid; p record; v_check text;
BEGIN
  SELECT b.business_id INTO v_business FROM public.business_payouts b WHERE b.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT b.status, b.transfer_method INTO p FROM public.business_payouts b WHERE b.id = p_payout_id FOR UPDATE;
  IF p.status = 'approved' AND p.transfer_method = 'manual_bank' THEN
    RETURN jsonb_build_object('status', 'already_approved');
  END IF;
  IF p.status NOT IN ('pending', 'held') THEN
    RETURN jsonb_build_object('status', 'conflict', 'current_status', p.status);
  END IF;
  v_check := private.check_payout_owed_now(p_payout_id);
  IF v_check = 'stopped' THEN RETURN jsonb_build_object('status', 'stopped'); END IF;
  IF v_check = 'hold' THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'accounting_hold'); END IF;
  IF v_check <> 'ok' THEN RETURN jsonb_build_object('status', 'refused', 'reason', substr(v_check, 9)); END IF;
  UPDATE public.business_payouts
     SET status = 'approved', approved_by = p_admin_id, approved_at = now(), transfer_method = 'manual_bank',
         transfer_reference = NULLIF(p_reference, ''), notes = NULLIF(p_notes, ''), updated_at = now()
   WHERE id = p_payout_id;
  RETURN jsonb_build_object('status', 'approved');
END
$function$;

CREATE OR REPLACE FUNCTION private.release_held_payout(p_payout_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M571: release from hold (held to pending) with the shop lock first and the owed-now check.
DECLARE v_business uuid; v_status text; v_check text;
BEGIN
  SELECT b.business_id INTO v_business FROM public.business_payouts b WHERE b.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT b.status INTO v_status FROM public.business_payouts b WHERE b.id = p_payout_id FOR UPDATE;
  IF v_status <> 'held' THEN RETURN jsonb_build_object('status', 'conflict', 'current_status', v_status); END IF;
  v_check := private.check_payout_owed_now(p_payout_id);
  IF v_check = 'stopped' THEN RETURN jsonb_build_object('status', 'stopped'); END IF;
  IF v_check = 'hold' THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'accounting_hold'); END IF;
  IF v_check <> 'ok' THEN RETURN jsonb_build_object('status', 'refused', 'reason', substr(v_check, 9)); END IF;
  UPDATE public.business_payouts SET status = 'pending', hold_reason = NULL, updated_at = now() WHERE id = p_payout_id;
  RETURN jsonb_build_object('status', 'released');
END
$function$;

CREATE OR REPLACE FUNCTION private.apply_paystack_transfer_status(p_payout_id uuid, p_event text, p_reason text DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M571: the Paystack transfer webhook's status change, shop lock first (same transitions as the route).
DECLARE v_business uuid; v_status text;
BEGIN
  IF p_event NOT IN ('transfer.success', 'transfer.failed', 'transfer.reversed') THEN
    RETURN jsonb_build_object('result', 'skipped');
  END IF;
  SELECT b.business_id INTO v_business FROM public.business_payouts b WHERE b.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('result', 'not_found'); END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT b.status INTO v_status FROM public.business_payouts b WHERE b.id = p_payout_id FOR UPDATE;

  IF p_event = 'transfer.success' THEN
    IF v_status IN ('paid', 'failed') THEN RETURN jsonb_build_object('result', 'skipped'); END IF;
    IF v_status NOT IN ('approved', 'processing', 'review_required', 'pending') THEN
      RETURN jsonb_build_object('result', 'conflict', 'current_status', v_status);
    END IF;
    UPDATE public.business_payouts SET status = 'paid', paid_at = now() WHERE id = p_payout_id;
  ELSIF p_event = 'transfer.failed' THEN
    IF v_status IN ('paid', 'failed') THEN RETURN jsonb_build_object('result', 'skipped'); END IF;
    IF v_status NOT IN ('approved', 'processing', 'review_required', 'pending') THEN
      RETURN jsonb_build_object('result', 'conflict', 'current_status', v_status);
    END IF;
    UPDATE public.business_payouts SET status = 'failed', flags = jsonb_build_array(COALESCE(p_reason, 'Transfer failed'))
     WHERE id = p_payout_id;
  ELSE
    IF v_status = 'failed' THEN RETURN jsonb_build_object('result', 'skipped'); END IF;
    IF v_status NOT IN ('paid', 'approved', 'processing', 'review_required', 'pending') THEN
      RETURN jsonb_build_object('result', 'conflict', 'current_status', v_status);
    END IF;
    UPDATE public.business_payouts
       SET status = 'failed', flags = jsonb_build_array('Reversed: ' || COALESCE(p_reason, 'Transfer reversed'))
     WHERE id = p_payout_id;
  END IF;
  RETURN jsonb_build_object('result', 'applied');
END
$function$;

CREATE OR REPLACE FUNCTION private.apply_stripe_transfer_status(p_payout_id uuid, p_amount bigint, p_amount_reversed bigint, p_reversed boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M571: the Stripe transfer.reversed status change, shop lock first (same transitions as the route).
DECLARE
  v_business uuid; v_status text;
  v_valid boolean := COALESCE(p_amount > 0 AND p_amount_reversed > 0 AND p_amount_reversed <= p_amount, false);
  v_full boolean; v_partial boolean; v_target text; v_reason text;
BEGIN
  v_full := v_valid AND p_reversed IS TRUE AND p_amount_reversed = p_amount;
  v_partial := v_valid AND p_reversed IS FALSE AND p_amount_reversed < p_amount;
  v_target := CASE WHEN v_full THEN 'failed' ELSE 'review_required' END;
  v_reason := CASE WHEN v_full THEN 'Stripe transfer fully reversed; review payout liabilities and historical paid_at'
                   WHEN v_partial THEN 'Stripe transfer partially reversed; amount requires financial reconciliation'
                   ELSE 'Stripe transfer reversal amount unverified; manual financial review required' END;
  SELECT b.business_id INTO v_business FROM public.business_payouts b WHERE b.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('result', 'not_found'); END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT b.status INTO v_status FROM public.business_payouts b WHERE b.id = p_payout_id FOR UPDATE;
  IF v_status = 'failed' OR (v_status = 'review_required' AND NOT v_full) THEN
    RETURN jsonb_build_object('result', 'skipped');
  END IF;
  IF v_status NOT IN ('paid', 'approved', 'processing', 'pending')
     AND NOT (v_full AND v_status = 'review_required') THEN
    RETURN jsonb_build_object('result', 'conflict', 'current_status', v_status);
  END IF;
  UPDATE public.business_payouts SET status = v_target, flags = jsonb_build_array(v_reason) WHERE id = p_payout_id;
  RETURN jsonb_build_object('result', 'applied', 'issue_reason', v_reason);
END
$function$;

-- Invoker wrappers for the app (M518 pattern).
CREATE OR REPLACE FUNCTION public.svc_payout_figures(p_business_id uuid, p_currency text, p_payout_id uuid DEFAULT NULL)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.payout_figures(p_business_id, p_currency, p_payout_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_approve_manual_payout(p_payout_id uuid, p_admin_id uuid, p_reference text DEFAULT NULL, p_notes text DEFAULT NULL)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.approve_manual_payout(p_payout_id, p_admin_id, p_reference, p_notes) $function$;
CREATE OR REPLACE FUNCTION public.svc_release_held_payout(p_payout_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.release_held_payout(p_payout_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_apply_paystack_transfer_status(p_payout_id uuid, p_event text, p_reason text DEFAULT NULL)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.apply_paystack_transfer_status(p_payout_id, p_event, p_reason) $function$;
CREATE OR REPLACE FUNCTION public.svc_apply_stripe_transfer_status(p_payout_id uuid, p_amount bigint, p_amount_reversed bigint, p_reversed boolean)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.apply_stripe_transfer_status(p_payout_id, p_amount, p_amount_reversed, p_reversed) $function$;

-- ── 10. Grants ──
-- Internal helpers: no EXECUTE for any app role.
REVOKE ALL ON FUNCTION private.stop_payout(uuid,uuid,text,numeric), private.stop_payouts_for_refund(uuid),
  private.check_payout_owed_now(uuid) FROM PUBLIC, anon, authenticated, service_role;
-- Bodies reached through the wrappers: service_role only.
REVOKE ALL ON FUNCTION private.payout_figures(uuid,text,uuid), private.reject_payout(uuid,text),
  private.approve_manual_payout(uuid,uuid,text,text), private.release_held_payout(uuid),
  private.apply_paystack_transfer_status(uuid,text,text), private.apply_stripe_transfer_status(uuid,bigint,bigint,boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.payout_figures(uuid,text,uuid), private.reject_payout(uuid,text),
  private.approve_manual_payout(uuid,uuid,text,text), private.release_held_payout(uuid),
  private.apply_paystack_transfer_status(uuid,text,text), private.apply_stripe_transfer_status(uuid,bigint,bigint,boolean)
  TO service_role;
REVOKE ALL ON FUNCTION public.svc_payout_figures(uuid,text,uuid), public.svc_approve_manual_payout(uuid,uuid,text,text),
  public.svc_release_held_payout(uuid), public.svc_apply_paystack_transfer_status(uuid,text,text),
  public.svc_apply_stripe_transfer_status(uuid,bigint,bigint,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_payout_figures(uuid,text,uuid), public.svc_approve_manual_payout(uuid,uuid,text,text),
  public.svc_release_held_payout(uuid), public.svc_apply_paystack_transfer_status(uuid,text,text),
  public.svc_apply_stripe_transfer_status(uuid,bigint,bigint,boolean) TO service_role;
-- Restated functions keep their grants (checked below).
REVOKE ALL ON FUNCTION public.claim_refund_dispatch(uuid,uuid), public.claim_payout_for_transfer(uuid,text,uuid),
  public.confirm_manual_settlement(uuid,text,boolean,uuid), public.reject_payout_and_release_adjustments(uuid,text),
  public.mark_payout_provider_submitted(uuid,uuid,text), public.mark_payout_transfer_failed(uuid,uuid),
  public.mark_payout_review_required(uuid,uuid)
  FROM PUBLIC, anon, authenticated;

-- ── 11. Attributes of the restated functions (DB-002) ──
DO $m571_attributes$
DECLARE b record; a record;
BEGIN
  FOR b IN SELECT * FROM m571_before LOOP
    SELECT p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace INTO a
      FROM pg_proc p WHERE p.oid = b.sig::regprocedure;
    IF (a.prokind, a.prosecdef, a.proconfig, a.proowner, a.acl, a.pronamespace)
       IS DISTINCT FROM (b.prokind, b.prosecdef, b.proconfig, b.proowner, b.acl, b.pronamespace) THEN
      RAISE EXCEPTION 'M571: % lost an attribute', b.sig;
    END IF;
  END LOOP;
END $m571_attributes$;
DROP TABLE pg_temp.m571_before;

-- ── 12. Verification ──
DO $m571_verify$
DECLARE v_sig text; v_role text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY['public.claim_refund_dispatch(uuid,uuid)', 'public.claim_payout_for_transfer(uuid,text,uuid)',
      'public.confirm_manual_settlement(uuid,text,boolean,uuid)', 'public.reject_payout_and_release_adjustments(uuid,text)',
      'public.mark_payout_provider_submitted(uuid,uuid,text)', 'public.mark_payout_transfer_failed(uuid,uuid)',
      'public.mark_payout_review_required(uuid,uuid)'] LOOP
    IF NOT (SELECT prosrc LIKE '%M571: shop lock first%' FROM pg_proc WHERE oid = v_sig::regprocedure) THEN
      RAISE EXCEPTION 'M571 verify: % not restated', v_sig;
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY['private.payout_figures(uuid,text,uuid)', 'private.stop_payout(uuid,uuid,text,numeric)',
      'private.stop_payouts_for_refund(uuid)', 'private.check_payout_owed_now(uuid)', 'private.reject_payout(uuid,text)',
      'private.approve_manual_payout(uuid,uuid,text,text)', 'private.release_held_payout(uuid)',
      'private.apply_paystack_transfer_status(uuid,text,text)', 'private.apply_stripe_transfer_status(uuid,bigint,bigint,boolean)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND prosecdef AND proconfig = ARRAY['search_path=""']) THEN
      RAISE EXCEPTION 'M571 verify: % must be SECURITY DEFINER with an empty search_path', v_sig;
    END IF;
    IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M571 verify: % exposed', v_sig;
    END IF;
  END LOOP;
  IF has_function_privilege('service_role', 'private.stop_payout(uuid,uuid,text,numeric)', 'EXECUTE')
     OR has_function_privilege('service_role', 'private.stop_payouts_for_refund(uuid)', 'EXECUTE')
     OR has_function_privilege('service_role', 'private.check_payout_owed_now(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M571 verify: internal helper executable by service_role';
  END IF;
  FOREACH v_sig IN ARRAY ARRAY['public.svc_payout_figures(uuid,text,uuid)', 'public.svc_approve_manual_payout(uuid,uuid,text,text)',
      'public.svc_release_held_payout(uuid)', 'public.svc_apply_paystack_transfer_status(uuid,text,text)',
      'public.svc_apply_stripe_transfer_status(uuid,bigint,bigint,boolean)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND NOT prosecdef
                     AND proconfig = ARRAY['search_path=public, pg_temp']) THEN
      RAISE EXCEPTION 'M571 verify: % must be an invoker wrapper', v_sig;
    END IF;
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M571 verify: % grants', v_sig;
    END IF;
  END LOOP;
  FOREACH v_role IN ARRAY ARRAY['service_role', 'authenticated', 'anon'] LOOP
    IF has_column_privilege(v_role, 'public.business_payouts', 'stopped_by_refund_id', 'UPDATE')
       OR has_column_privilege(v_role, 'public.business_payouts', 'hold_reason', 'UPDATE')
       OR has_column_privilege(v_role, 'public.business_payouts', 'stopped_by_refund_id', 'INSERT')
       OR has_column_privilege(v_role, 'public.business_payouts', 'hold_reason', 'INSERT') THEN
      RAISE EXCEPTION 'M571 verify: % can write the payout marks', v_role;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.business_payouts'::regclass AND convalidated
        AND conname IN ('business_payouts_stopped_by_refund_id_fkey', 'payout_stopped_is_rejected_571', 'payout_hold_reason_571')) <> 3 THEN
    RAISE EXCEPTION 'M571 verify: payout mark constraints';
  END IF;
END $m571_verify$;
