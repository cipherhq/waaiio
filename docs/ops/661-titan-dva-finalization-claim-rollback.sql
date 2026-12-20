-- M660 rollback is permitted only before DVA finalization has been used.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE private.dva_rollout_657 IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.virtual_account_transfers IN SHARE ROW EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled)
    OR EXISTS (SELECT 1 FROM public.virtual_account_transfers WHERE applied_payment_id IS NOT NULL) THEN
    RAISE EXCEPTION 'M660 rollback requires inactive unused payment finalization';
  END IF;
END;
$guard$;

CREATE OR REPLACE FUNCTION public.claim_payment_finalization(p_payment_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_token uuid;
BEGIN
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_found'); END IF;
  IF v_payment.status != 'success' THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_successful'); END IF;
  IF v_payment.finalization_completed_at IS NOT NULL THEN
    RETURN jsonb_build_object('claimed', false, 'already_completed', true, 'reason', 'already_finalized');
  END IF;
  IF v_payment.finalization_processing_at IS NOT NULL
     AND v_payment.finalization_processing_at > now() - interval '5 minutes' THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'processing_in_progress');
  END IF;
  v_token := gen_random_uuid();
  UPDATE public.payments SET finalization_processing_at = now(), finalization_claim_token = v_token,
    gateway_fee_claim_snapshot = COALESCE(gateway_fee_claim_snapshot, gateway_fee),
    gateway_fee_claim_sealed_at = COALESCE(gateway_fee_claim_sealed_at, now())
  WHERE id = p_payment_id RETURNING * INTO v_payment;
  IF v_payment.gateway_fee_claim_snapshot IS DISTINCT FROM v_payment.gateway_fee
     OR v_payment.gateway_fee_claim_sealed_at IS NULL
     OR v_payment.finalization_claim_token IS DISTINCT FROM v_token THEN
    RAISE EXCEPTION 'fee claim postcondition failed';
  END IF;
  RETURN jsonb_build_object(
    'claimed', true, 'claim_token', v_token,
    'payment_id', v_payment.id, 'amount', v_payment.amount,
    'booking_id', v_payment.booking_id, 'invoice_id', v_payment.invoice_id,
    'campaign_id', v_payment.campaign_id, 'reservation_id', v_payment.reservation_id,
    'order_id', v_payment.order_id, 'gateway_fee', v_payment.gateway_fee
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_payment_finalization_with_verified_fee(p_payment_id uuid, p_provider text, p_reference text, p_amount numeric, p_currency text, p_fee_supplied boolean, p_gateway_fee numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_token uuid;
BEGIN
  IF p_fee_supplied IS NULL OR p_provider IS DISTINCT FROM 'paystack'
     OR (NOT p_fee_supplied AND p_gateway_fee IS NOT NULL)
     OR (p_fee_supplied AND (p_gateway_fee IS NULL OR p_gateway_fee::text IN ('NaN','Infinity','-Infinity')
         OR p_gateway_fee < 0 OR p_gateway_fee > 2147483647 OR round(p_gateway_fee, 2) <> p_gateway_fee)) THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'invalid_gateway_fee');
  END IF;
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_found'); END IF;
  IF v_payment.gateway IS DISTINCT FROM p_provider OR v_payment.gateway_reference IS DISTINCT FROM p_reference
     OR v_payment.amount IS DISTINCT FROM p_amount OR v_payment.currency IS DISTINCT FROM p_currency THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'payment_tuple_mismatch');
  END IF;
  IF v_payment.status != 'success' THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_successful'); END IF;

  -- Unknown historical provenance may recover without changing its numeric fee.
  -- Never convert an equal old scalar into a certified observation.
  IF v_payment.gateway_fee_contract_version IS NULL THEN
    IF p_fee_supplied AND p_gateway_fee IS DISTINCT FROM v_payment.gateway_fee::numeric THEN
      RETURN jsonb_build_object('claimed', false, 'reason', 'legacy_fee_reconciliation_required');
    END IF;
    RETURN public.claim_payment_finalization(p_payment_id);
  END IF;
  IF v_payment.gateway_fee_claim_sealed_at IS NOT NULL THEN
    IF p_fee_supplied AND v_payment.verified_gateway_fee IS NULL THEN
      RETURN jsonb_build_object('claimed', false, 'reason', 'fee_snapshot_sealed');
    END IF;
    IF p_fee_supplied AND p_gateway_fee IS DISTINCT FROM v_payment.verified_gateway_fee::numeric THEN
      RETURN jsonb_build_object('claimed', false, 'reason', 'fee_conflict');
    END IF;
    RETURN public.claim_payment_finalization(p_payment_id);
  END IF;
  -- Defensive handling of attempts predating the seal, without rewriting them.
  IF v_payment.finalization_processing_at IS NOT NULL OR v_payment.finalization_completed_at IS NOT NULL THEN
    IF p_fee_supplied AND p_gateway_fee IS DISTINCT FROM v_payment.gateway_fee::numeric THEN
      RETURN jsonb_build_object('claimed', false, 'reason', 'legacy_fee_reconciliation_required');
    END IF;
    RETURN public.claim_payment_finalization(p_payment_id);
  END IF;

  v_token := gen_random_uuid();
  UPDATE public.payments SET
    gateway_fee = CASE WHEN p_fee_supplied THEN p_gateway_fee::numeric ELSE gateway_fee END,
    verified_gateway_fee = CASE WHEN p_fee_supplied THEN p_gateway_fee::numeric ELSE NULL END,
    gateway_fee_claim_snapshot = CASE WHEN p_fee_supplied THEN p_gateway_fee::numeric ELSE gateway_fee END,
    gateway_fee_claim_sealed_at = now(),
    finalization_processing_at = now(), finalization_claim_token = v_token
  WHERE id = p_payment_id RETURNING * INTO v_payment;
  IF v_payment.gateway_fee_claim_sealed_at IS NULL
     OR v_payment.gateway_fee_claim_snapshot IS DISTINCT FROM v_payment.gateway_fee
     OR v_payment.verified_gateway_fee IS DISTINCT FROM (CASE WHEN p_fee_supplied THEN p_gateway_fee::numeric ELSE NULL END)
     OR v_payment.finalization_claim_token IS DISTINCT FROM v_token THEN
    RAISE EXCEPTION 'verified fee claim postcondition failed';
  END IF;
  RETURN jsonb_build_object(
    'claimed', true, 'claim_token', v_token,
    'payment_id', v_payment.id, 'amount', v_payment.amount,
    'booking_id', v_payment.booking_id, 'invoice_id', v_payment.invoice_id,
    'campaign_id', v_payment.campaign_id, 'reservation_id', v_payment.reservation_id,
    'order_id', v_payment.order_id, 'gateway_fee', v_payment.gateway_fee
  );
END;
$function$;

DO $claim_ACL$
DECLARE f regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY['public.claim_payment_finalization(uuid)'::regprocedure,
    'public.claim_payment_finalization_with_verified_fee(uuid,text,text,numeric,text,boolean,numeric)'::regprocedure] LOOP
    IF has_function_privilege('anon',f,'EXECUTE') OR has_function_privilege('authenticated',f,'EXECUTE')
      OR NOT has_function_privilege('service_role',f,'EXECUTE') THEN
      RAISE EXCEPTION 'M660 generic fee claim ACL drift';
    END IF;
  END LOOP;
END;
$claim_ACL$;

DROP FUNCTION public.svc_dva_ive_paid(uuid,uuid,uuid);
DROP FUNCTION public.svc_dva_complete_receipt_claim(uuid,text,uuid);
DROP FUNCTION public.svc_dva_list_recovery(text,bigint,integer);
DROP FUNCTION public.svc_dva_record_stage2_late(uuid,uuid,text);
DROP FUNCTION public.svc_dva_review_stage2_failure(uuid,uuid);
-- M660 late marker rollback fragment, within the outer rollback transaction.
-- Drop the Stage 2 wrapper before running this fragment. Do not drop any
-- transfer objects until the original late writers have been restored.
DO $dva_late_rollback_guard$
DECLARE r record;
BEGIN
  IF EXISTS (SELECT 1 FROM public.late_payments WHERE dva_transfer_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM public.dva_late_notices)
  THEN RAISE EXCEPTION 'M660 late-payment marker rollback requires unused DVA history'; END IF;
  FOR r IN SELECT * FROM (VALUES
    ('private.late_payment_claim_customer_notice(uuid)', '170e80baa4f72e80e4f5454d7676672d', 'f30f890466cce99fd4388da5d8c06f74', '{postgres=X/postgres,service_role=X/postgres}'),
    ('private.late_payment_claim_notice(uuid,text)', 'bda9b98f44738489a83299c92bf05f0c', '6397b1c438f438d266dd1dc222cf8c1c', '{postgres=X/postgres,service_role=X/postgres}'),
    ('private.late_payment_record_guard_601()', 'dbeacbf20f889f837e596ee9f7163b5b', 'a8a3edbbc9be24d27acc0b6700fea707', '{postgres=X/postgres}'),
    ('private.record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text)', '933160c38576146896f2f870680f417b', 'ef995113a6172d5c3dbcee708c6cbac7', '{postgres=X/postgres,service_role=X/postgres}'),
    ('private.record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)', '3f3df13f9a7d76c16807d53a46fa7f85', '5017eaa5204bee4ac362fae302adc89b', '{postgres=X/postgres,service_role=X/postgres}')
  ) AS v(signature, predecessor_md5, replacement_md5, acl)
  LOOP
    IF md5(pg_get_functiondef(r.signature::regprocedure)) IS DISTINCT FROM r.replacement_md5
      OR (SELECT proacl::text FROM pg_proc WHERE oid=r.signature::regprocedure) IS DISTINCT FROM r.acl
    THEN RAISE EXCEPTION 'M660 late-payment rollback drift: %',r.signature; END IF;
  END LOOP;
END;
$dva_late_rollback_guard$;
CREATE OR REPLACE FUNCTION private.late_payment_claim_customer_notice(p_record_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M622: claim the customer notice. 'claimed' means send it now; anything else means
-- do not. Only an open late or payment_review case younger than 24 hours.
DECLARE rec record;
BEGIN
  SELECT r.id, r.kind, r.state, r.created_at, r.customer_notice_claimed_at, r.customer_notice_sent_at,
         r.customer_notice_attempts
    INTO rec FROM public.late_payments r WHERE r.id = p_record_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'late_notice_record_not_found' USING ERRCODE = 'P0002'; END IF;
  IF rec.customer_notice_sent_at IS NOT NULL THEN RETURN jsonb_build_object('status', 'already_sent'); END IF;
  IF rec.kind NOT IN ('late', 'payment_review') OR rec.state NOT IN ('open', 'refund_started') THEN
    RETURN jsonb_build_object('status', 'not_eligible');
  END IF;
  IF rec.created_at < now() - interval '24 hours' THEN RETURN jsonb_build_object('status', 'expired'); END IF;
  IF rec.customer_notice_claimed_at IS NULL THEN
    UPDATE public.late_payments SET customer_notice_claimed_at = now(), customer_notice_attempts = 1 WHERE id = rec.id;
    RETURN jsonb_build_object('status', 'claimed', 'retry', false);
  END IF;
  -- One retry only (r6.1: "retry once"); after that the case stays "not told".
  IF rec.customer_notice_attempts >= 2 THEN RETURN jsonb_build_object('status', 'not_told'); END IF;
  IF rec.customer_notice_claimed_at < now() - interval '1 hour' THEN
    UPDATE public.late_payments SET customer_notice_claimed_at = now(), customer_notice_attempts = 2 WHERE id = rec.id;
    RETURN jsonb_build_object('status', 'claimed', 'retry', true);
  END IF;
  RETURN jsonb_build_object('status', 'in_progress');
END
$function$;

CREATE OR REPLACE FUNCTION private.late_payment_claim_notice(p_record_id uuid, p_which text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M616: claim one notice (shop or admin) for a late record. 'claimed' means this
-- caller should send it; 'already_sent' and 'in_progress' mean it must not. A
-- failed send leaves the claim set with no stamp; an hour later the claim is
-- reclaimable, so the reconciliation job resends it (S11).
DECLARE rec record;
BEGIN
  IF p_which IS NULL OR p_which NOT IN ('shop', 'admin') THEN
    RAISE EXCEPTION 'late_notice_invalid_which' USING ERRCODE = '22023';
  END IF;
  SELECT id, shop_notice_claimed_at, shop_notice_sent_at, admin_email_claimed_at, admin_email_sent_at
    INTO rec FROM public.late_payments WHERE id = p_record_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'late_notice_record_not_found' USING ERRCODE = 'P0002';
  END IF;
  -- 'retry' is false on the first claim (no claim stamped yet) and true on a
  -- reclaim after a failed send, so the caller fires a once-only side effect
  -- (the dashboard alert) on the first claim only, while the email still retries.
  IF p_which = 'shop' THEN
    IF rec.shop_notice_sent_at IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'already_sent', 'which', 'shop');
    END IF;
    IF rec.shop_notice_claimed_at IS NULL THEN
      UPDATE public.late_payments SET shop_notice_claimed_at = now() WHERE id = p_record_id;
      RETURN jsonb_build_object('status', 'claimed', 'which', 'shop', 'retry', false);
    END IF;
    IF rec.shop_notice_claimed_at < now() - interval '1 hour' THEN
      UPDATE public.late_payments SET shop_notice_claimed_at = now() WHERE id = p_record_id;
      RETURN jsonb_build_object('status', 'claimed', 'which', 'shop', 'retry', true);
    END IF;
    RETURN jsonb_build_object('status', 'in_progress', 'which', 'shop');
  ELSE
    IF rec.admin_email_sent_at IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'already_sent', 'which', 'admin');
    END IF;
    IF rec.admin_email_claimed_at IS NULL THEN
      UPDATE public.late_payments SET admin_email_claimed_at = now() WHERE id = p_record_id;
      RETURN jsonb_build_object('status', 'claimed', 'which', 'admin', 'retry', false);
    END IF;
    IF rec.admin_email_claimed_at < now() - interval '1 hour' THEN
      UPDATE public.late_payments SET admin_email_claimed_at = now() WHERE id = p_record_id;
      RETURN jsonb_build_object('status', 'claimed', 'which', 'admin', 'retry', true);
    END IF;
    RETURN jsonb_build_object('status', 'in_progress', 'which', 'admin');
  END IF;
END
$function$;

CREATE OR REPLACE FUNCTION private.late_payment_record_guard_601()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
-- M601: identity and money columns never change; only the S6a moves are allowed.
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'late_payment_record_immutable: delete' USING ERRCODE = '42501';
  END IF;
  IF (NEW.id, NEW.payment_id, NEW.business_id, NEW.order_id, NEW.reason, NEW.provider, NEW.provider_transaction_id,
      NEW.amount, NEW.currency, NEW.provider_fee, NEW.waaiio_share_taken, NEW.detected_via, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.payment_id, OLD.business_id, OLD.order_id, OLD.reason, OLD.provider, OLD.provider_transaction_id,
      OLD.amount, OLD.currency, OLD.provider_fee, OLD.waaiio_share_taken, OLD.detected_via, OLD.created_at) THEN
    RAISE EXCEPTION 'late_payment_record_immutable: identity or money column' USING ERRCODE = '42501';
  END IF;
  -- Part 1: the stored refund id can never be set (part 7 restates this guard for start_late_refund).
  IF NEW.refund_id IS DISTINCT FROM OLD.refund_id THEN
    RAISE EXCEPTION 'late_payment_record_immutable: refund id' USING ERRCODE = '42501';
  END IF;
  IF NEW.return_path IS DISTINCT FROM OLD.return_path AND OLD.return_path IS NOT NULL THEN
    RAISE EXCEPTION 'late_payment_record_immutable: return path' USING ERRCODE = '42501';
  END IF;
  -- Kind: payment_review -> late once; a P2 internal_review -> payment_review or late once; only while open.
  IF NEW.kind IS DISTINCT FROM OLD.kind THEN
    IF OLD.state <> 'open' OR NEW.state <> 'open'
       OR NOT ((OLD.kind = 'payment_review' AND NEW.kind = 'late')
               OR (OLD.kind = 'internal_review' AND NEW.kind IN ('payment_review', 'late')
                   AND OLD.reason IN ('two_orders', 'business_mismatch'))) THEN
      RAISE EXCEPTION 'late_payment_illegal_move: kind % -> %', OLD.kind, NEW.kind USING ERRCODE = '42501';
    END IF;
  END IF;
  -- Custody: unknown -> known once, with evidence.
  IF NEW.custody IS DISTINCT FROM OLD.custody THEN
    IF OLD.custody <> 'unknown' OR NEW.custody = 'unknown' OR NEW.custody_evidence = '{}'::jsonb
       OR NEW.custody_evidence IS NOT DISTINCT FROM OLD.custody_evidence THEN
      RAISE EXCEPTION 'late_payment_illegal_move: custody % -> %', OLD.custody, NEW.custody USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.custody_evidence IS DISTINCT FROM OLD.custody_evidence THEN
    RAISE EXCEPTION 'late_payment_record_immutable: custody evidence' USING ERRCODE = '42501';
  END IF;
  -- State: open -> refund_started -> refunded; refund_started -> open; open -> closed_by_hand.
  -- Only a late record can be refunded; a review record can only be closed by hand.
  IF NEW.state IN ('refund_started', 'refunded') AND NEW.kind <> 'late' THEN
    RAISE EXCEPTION 'late_payment_illegal_move: % cannot be refunded', NEW.kind USING ERRCODE = '42501';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT ((OLD.state = 'open' AND NEW.state IN ('refund_started', 'closed_by_hand'))
            OR (OLD.state = 'refund_started' AND NEW.state IN ('refunded', 'open'))) THEN
      RAISE EXCEPTION 'late_payment_illegal_move: state % -> %', OLD.state, NEW.state USING ERRCODE = '42501';
    END IF;
  END IF;
  IF OLD.state IN ('refunded', 'closed_by_hand')
     AND (NEW.close_result, NEW.closed_at) IS DISTINCT FROM (OLD.close_result, OLD.closed_at) THEN
    RAISE EXCEPTION 'late_payment_record_immutable: closed' USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION private.record_order_payment_stage1(p_payment_id uuid, p_gateway_status text, p_custody text, p_custody_evidence jsonb, p_provider_transaction_id text, p_provider_fee numeric, p_waaiio_share_taken numeric, p_detected_via text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M601: lock the order, then the payment; apply the §6.1 table (first match wins);
-- then either mark the payment paid exactly as today's Stage 1 statement does, or
-- close it and write the record and its first event, in one transaction.
-- A deadlock or serialization error ends the call; the caller (part 2) retries.
DECLARE
  pay record; ord record; rec record; v_order uuid; v_meta_text text; v_meta uuid; v_col uuid;
  v_attempt integer := 0; v_kind text; v_reason text; v_winner record; v_id uuid; v_today text;
BEGIN
  IF p_payment_id IS NULL OR p_detected_via IS NULL THEN RAISE EXCEPTION 'stage1_invalid' USING ERRCODE = '22023'; END IF;
  IF p_custody IS NULL OR p_custody NOT IN ('merchant_own', 'merchant_split', 'waaiio_held', 'unknown') THEN
    RAISE EXCEPTION 'stage1_invalid_custody' USING ERRCODE = '22023';
  END IF;

  LOOP
    v_attempt := v_attempt + 1;
    -- Read the payment (no lock) to learn its order link.
    SELECT x.id, x.order_id, x.metadata, x.gateway INTO pay FROM public.payments x WHERE x.id = p_payment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'stage1_payment_not_found' USING ERRCODE = 'P0002'; END IF;
    v_col := pay.order_id;
    v_meta_text := pay.metadata->>'order_id';
    v_meta := CASE WHEN v_meta_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v_meta_text::uuid END;
    v_order := COALESCE(v_col, v_meta);
    -- P1: not linked to an order, or a bank-transfer (direct) payment: not handled here.
    IF v_order IS NULL OR pay.gateway = 'direct' THEN
      RETURN jsonb_build_object('outcome', 'not_handled');
    END IF;
    -- Lock order, then payment (S8), then check the link again.
    SELECT o.id, o.business_id, o.status::text AS status, o.balance_amount, o.balance_paid_at INTO ord
      FROM public.orders o WHERE o.id = v_order FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_handled'); END IF;
    SELECT x.id, x.business_id, x.order_id, x.metadata, x.gateway, x.status::text AS status, x.amount, x.currency
      INTO pay FROM public.payments x WHERE x.id = p_payment_id FOR UPDATE;
    -- The link read before the locks must still hold; otherwise start again.
    IF pay.order_id IS NOT DISTINCT FROM v_col AND (pay.metadata->>'order_id') IS NOT DISTINCT FROM v_meta_text THEN
      EXIT;
    END IF;
    IF v_attempt >= 3 THEN RAISE EXCEPTION 'stage1_link_changed' USING ERRCODE = '40001'; END IF;
  END LOOP;

  SELECT r.id, r.kind INTO rec FROM public.late_payments r WHERE r.payment_id = pay.id;
  v_today := CASE pay.status WHEN 'success' THEN 'already_paid' WHEN 'refunded' THEN 'already_resolved' ELSE 'closed' END;

  -- P2: linked to two orders, or payment and order of different businesses: internal review,
  -- and the payment keeps exactly today's result.
  IF (pay.order_id IS NOT NULL AND v_meta IS NOT NULL AND pay.order_id <> v_meta) OR pay.business_id <> ord.business_id THEN
    IF rec.id IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', v_today, 'internal_review_id', rec.id);
    END IF;
    v_reason := CASE WHEN pay.business_id <> ord.business_id THEN 'business_mismatch' ELSE 'two_orders' END;
    INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, custody, custody_evidence, provider,
      provider_transaction_id, amount, currency, provider_fee, waaiio_share_taken, detected_via)
    VALUES (pay.id, pay.business_id, ord.id, 'internal_review', v_reason, p_custody, COALESCE(p_custody_evidence, '{}'::jsonb),
      pay.gateway, p_provider_transaction_id, pay.amount, pay.currency, p_provider_fee, p_waaiio_share_taken, p_detected_via)
    RETURNING id INTO v_id;
    INSERT INTO public.late_payment_events (late_payment_id, role, from_state, to_state, reason)
    VALUES (v_id, 'system', NULL, 'open', v_reason);
    IF pay.status = 'pending' THEN
      UPDATE public.payments SET status = 'success', paid_at = now(), gateway_status = COALESCE(p_gateway_status, 'success')
       WHERE id = pay.id AND status = 'pending';
      RETURN jsonb_build_object('outcome', 'paid', 'internal_review_id', v_id);
    END IF;
    RETURN jsonb_build_object('outcome', v_today, 'internal_review_id', v_id);
  END IF;

  -- P3, P4.
  IF pay.status = 'refunded' THEN RETURN jsonb_build_object('outcome', 'already_resolved'); END IF;
  IF pay.status = 'success' THEN RETURN jsonb_build_object('outcome', 'already_paid'); END IF;
  -- P5: already recorded: the same record is returned.
  IF rec.id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'already_recorded', 'record_id', rec.id, 'kind', rec.kind);
  END IF;

  -- Another payment that has won this order (P7, P8).
  SELECT w.id, w.gateway INTO v_winner FROM public.payments w
   WHERE w.id <> pay.id
     AND (w.status = 'success'
          OR (w.status::text = 'refunded' AND EXISTS (SELECT 1 FROM public.order_stock_applications m
                WHERE m.order_id = ord.id AND m.payment_id = w.id AND m.reservation_class = 'committed'))
          OR (w.gateway = 'direct' AND ord.status = 'paid_pending_approval'))
     AND (w.order_id = ord.id OR w.metadata->>'order_id' = ord.id::text
          OR EXISTS (SELECT 1 FROM public.order_stock_applications m
                      WHERE m.order_id = ord.id AND m.payment_id = w.id AND m.reservation_class = 'committed'))
   ORDER BY (w.gateway = 'direct') DESC, w.id
   LIMIT 1;

  IF ord.status = 'cancelled' THEN
    -- P6: wins over everything below, balance payments included.
    v_kind := 'late'; v_reason := 'order_closed';
  ELSIF v_winner.id IS NOT NULL AND COALESCE(ord.balance_amount, 0) > 0 AND ord.balance_paid_at IS NULL
        AND pay.amount = ord.balance_amount THEN
    -- P7: a balance payment on a live order keeps today's result while pending; closed -> payment review.
    IF pay.status = 'pending' THEN v_kind := NULL; ELSE v_kind := 'payment_review'; v_reason := 'balance_closed'; END IF;
  ELSIF v_winner.id IS NOT NULL THEN
    -- P8 (Q6 = A): already paid by transfer or online.
    v_kind := 'late'; v_reason := CASE WHEN v_winner.gateway = 'direct' THEN 'paid_by_transfer' ELSE 'paid_online' END;
  ELSIF pay.status = 'pending' THEN
    -- P9: today's behaviour.
    v_kind := NULL;
  ELSIF ord.status = 'pending' AND EXISTS (SELECT 1 FROM public.order_stock_applications m WHERE m.order_id = ord.id) THEN
    -- P10: declined, then paid (Q5 open): payment review until answered.
    v_kind := 'payment_review'; v_reason := 'held_marker_closed';
  ELSIF ord.status = 'pending' THEN
    -- P11.
    v_kind := 'payment_review'; v_reason := 'pending_order_closed';
  ELSE
    -- P12: draft, or confirmed and later with no winner.
    v_kind := 'payment_review'; v_reason := 'order_moved_closed';
  END IF;

  IF v_kind IS NULL THEN
    -- Today's statement (authority.ts Stage 1), unchanged.
    UPDATE public.payments SET status = 'success', paid_at = now(), gateway_status = COALESCE(p_gateway_status, 'success')
     WHERE id = pay.id AND status = 'pending';
    RETURN jsonb_build_object('outcome', 'paid');
  END IF;

  -- Close the payment (S5: it stays failed until refunded) and write the record.
  IF pay.status = 'pending' THEN
    UPDATE public.payments SET status = 'failed', gateway_status = 'late_payment_recorded' WHERE id = pay.id AND status = 'pending';
  END IF;
  INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, custody, custody_evidence, provider,
    provider_transaction_id, amount, currency, provider_fee, waaiio_share_taken, detected_via)
  VALUES (pay.id, pay.business_id, ord.id, v_kind, v_reason, p_custody, COALESCE(p_custody_evidence, '{}'::jsonb),
    pay.gateway, p_provider_transaction_id, pay.amount, pay.currency, p_provider_fee, p_waaiio_share_taken, p_detected_via)
  RETURNING id INTO v_id;
  INSERT INTO public.late_payment_events (late_payment_id, role, from_state, to_state, reason)
  VALUES (v_id, 'system', NULL, 'open', v_reason);
  RETURN jsonb_build_object('outcome', v_kind, 'record_id', v_id, 'reason', v_reason);
END
$function$;

CREATE OR REPLACE FUNCTION private.record_order_payment_stage2(p_payment_id uuid, p_claim_token uuid, p_stock_reason text, p_custody text, p_custody_evidence jsonb, p_provider_transaction_id text, p_provider_fee numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M607: the stock step did not apply this payment. Lock the order, then the payment;
-- late (S15a) only when nothing of a sale exists; otherwise an internal review (S15c).
DECLARE
  pay record; ord record; rec record; v_winner record;
  v_order uuid; v_meta_text text; v_meta uuid; v_col uuid; v_attempt integer := 0;
  v_reason text; v_sale boolean; v_id uuid;
BEGIN
  IF p_payment_id IS NULL OR p_claim_token IS NULL OR p_stock_reason IS NULL THEN
    RAISE EXCEPTION 'stage2_invalid' USING ERRCODE = '22023';
  END IF;
  IF p_custody IS NULL OR p_custody NOT IN ('merchant_own', 'merchant_split', 'waaiio_held', 'unknown') THEN
    RAISE EXCEPTION 'stage2_invalid_custody' USING ERRCODE = '22023';
  END IF;

  LOOP
    v_attempt := v_attempt + 1;
    SELECT x.id, x.order_id, x.metadata, x.gateway INTO pay FROM public.payments x WHERE x.id = p_payment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'stage2_payment_not_found' USING ERRCODE = 'P0002'; END IF;
    v_col := pay.order_id;
    v_meta_text := pay.metadata->>'order_id';
    v_meta := CASE WHEN v_meta_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v_meta_text::uuid END;
    v_order := COALESCE(v_col, v_meta);
    IF v_order IS NULL OR pay.gateway = 'direct' THEN
      RETURN jsonb_build_object('outcome', 'not_handled');
    END IF;
    -- Lock order, then payment (S8), then check the link again.
    SELECT o.id, o.business_id, o.status::text AS status INTO ord
      FROM public.orders o WHERE o.id = v_order FOR UPDATE;
    SELECT x.id, x.business_id, x.order_id, x.metadata, x.gateway, x.status::text AS status, x.amount, x.currency,
           x.tax_allocation, x.finalization_completed_at, x.finalization_claim_token
      INTO pay FROM public.payments x WHERE x.id = p_payment_id FOR UPDATE;
    IF pay.order_id IS NOT DISTINCT FROM v_col AND (pay.metadata->>'order_id') IS NOT DISTINCT FROM v_meta_text THEN
      EXIT;
    END IF;
    IF v_attempt >= 3 THEN RAISE EXCEPTION 'stage2_link_changed' USING ERRCODE = '40001'; END IF;
  END LOOP;

  SELECT r.id, r.kind INTO rec FROM public.late_payments r WHERE r.payment_id = pay.id;
  IF rec.id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'already_recorded', 'record_id', rec.id, 'kind', rec.kind);
  END IF;
  -- Only the worker that holds the current claim may decide; another worker writes nothing.
  IF pay.finalization_completed_at IS NOT NULL OR pay.finalization_claim_token IS DISTINCT FROM p_claim_token THEN
    RETURN jsonb_build_object('outcome', 'claim_not_held');
  END IF;

  -- Anything of a sale already written for this payment makes it a real sale (S15c).
  v_sale := EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = pay.id)
    OR EXISTS (SELECT 1 FROM public.order_stock_applications m WHERE m.payment_id = pay.id AND m.reservation_class = 'committed')
    OR EXISTS (SELECT 1 FROM public.order_spend_applications s WHERE s.payment_id = pay.id)
    OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.payment_id = pay.id);

  IF pay.tax_allocation IS NOT NULL THEN
    v_reason := 'stage2_taxed';
  ELSIF v_sale THEN
    v_reason := 'stage2_real_sale';
  ELSIF pay.status <> 'success' OR ord.id IS NULL OR pay.business_id <> ord.business_id
        OR p_stock_reason NOT IN ('order_cancelled', 'payment_conflict', 'payment_link_conflict') THEN
    v_reason := 'stage2_refused';
  ELSIF ord.status = 'cancelled' THEN
    v_reason := 'order_closed';
  ELSE
    -- Another payment that has won this order (same rule as Stage 1, P8; Q6 = A).
    SELECT w.id, w.gateway INTO v_winner FROM public.payments w
     WHERE w.id <> pay.id
       AND (w.status = 'success'
            OR (w.status::text = 'refunded' AND EXISTS (SELECT 1 FROM public.order_stock_applications m
                  WHERE m.order_id = ord.id AND m.payment_id = w.id AND m.reservation_class = 'committed'))
            OR (w.gateway = 'direct' AND ord.status = 'paid_pending_approval'))
       AND (w.order_id = ord.id OR w.metadata->>'order_id' = ord.id::text
            OR EXISTS (SELECT 1 FROM public.order_stock_applications m
                        WHERE m.order_id = ord.id AND m.payment_id = w.id AND m.reservation_class = 'committed'))
     ORDER BY (w.gateway = 'direct') DESC, w.id
     LIMIT 1;
    v_reason := CASE WHEN v_winner.id IS NULL THEN 'stage2_refused'
                     WHEN v_winner.gateway = 'direct' THEN 'paid_by_transfer' ELSE 'paid_online' END;
  END IF;

  IF v_reason IN ('order_closed', 'paid_by_transfer', 'paid_online') THEN
    -- S15a: close the payment and the claim, then write the record.
    UPDATE public.payments
       SET status = 'failed', gateway_status = 'late_payment_recorded',
           finalization_processing_at = NULL, finalization_claim_token = NULL
     WHERE id = pay.id AND status = 'success';
    INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, custody, custody_evidence, provider,
      provider_transaction_id, amount, currency, provider_fee, waaiio_share_taken, detected_via)
    VALUES (pay.id, pay.business_id, ord.id, 'late', v_reason, p_custody, COALESCE(p_custody_evidence, '{}'::jsonb),
      pay.gateway, p_provider_transaction_id, pay.amount, pay.currency, p_provider_fee, NULL, 'stage2')
    RETURNING id INTO v_id;
    INSERT INTO public.late_payment_events (late_payment_id, role, from_state, to_state, reason)
    VALUES (v_id, 'system', NULL, 'open', v_reason);
    RETURN jsonb_build_object('outcome', 'late', 'record_id', v_id, 'reason', v_reason);
  END IF;

  -- S15c: an internal review; the payment and its claim are left as they are.
  INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, custody, custody_evidence, provider,
    provider_transaction_id, amount, currency, provider_fee, waaiio_share_taken, detected_via)
  VALUES (pay.id, pay.business_id, ord.id, 'internal_review', v_reason, p_custody, COALESCE(p_custody_evidence, '{}'::jsonb),
    pay.gateway, p_provider_transaction_id, pay.amount, pay.currency, p_provider_fee, NULL, 'stage2')
  RETURNING id INTO v_id;
  INSERT INTO public.late_payment_events (late_payment_id, role, from_state, to_state, reason)
  VALUES (v_id, 'system', NULL, 'open', v_reason);
  RETURN jsonb_build_object('outcome', 'internal_review', 'record_id', v_id, 'reason', v_reason);
END
$function$;

DO $dva_late_restore_verify$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('private.late_payment_claim_customer_notice(uuid)', '170e80baa4f72e80e4f5454d7676672d', 'f30f890466cce99fd4388da5d8c06f74', '{postgres=X/postgres,service_role=X/postgres}'),
    ('private.late_payment_claim_notice(uuid,text)', 'bda9b98f44738489a83299c92bf05f0c', '6397b1c438f438d266dd1dc222cf8c1c', '{postgres=X/postgres,service_role=X/postgres}'),
    ('private.late_payment_record_guard_601()', 'dbeacbf20f889f837e596ee9f7163b5b', 'a8a3edbbc9be24d27acc0b6700fea707', '{postgres=X/postgres}'),
    ('private.record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text)', '933160c38576146896f2f870680f417b', 'ef995113a6172d5c3dbcee708c6cbac7', '{postgres=X/postgres,service_role=X/postgres}'),
    ('private.record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)', '3f3df13f9a7d76c16807d53a46fa7f85', '5017eaa5204bee4ac362fae302adc89b', '{postgres=X/postgres,service_role=X/postgres}')
  ) AS v(signature, predecessor_md5, replacement_md5, acl)
  LOOP
    IF md5(pg_get_functiondef(r.signature::regprocedure)) IS DISTINCT FROM r.predecessor_md5
      OR NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid=r.signature::regprocedure
        AND proowner='postgres'::regrole
        AND proconfig=ARRAY['search_path=""']
        AND prosecdef=(r.signature<>'private.late_payment_record_guard_601()')
        AND proacl::text=r.acl)
    THEN RAISE EXCEPTION 'M660 late-payment restored predecessor drift or ACLs: %',r.signature; END IF;
  END LOOP;
END;
$dva_late_restore_verify$;
DROP TABLE public.dva_late_notices;
ALTER TABLE public.late_payments
  DROP CONSTRAINT late_payment_dva_notice_pair_660,
  DROP CONSTRAINT late_payment_dva_notice_route_660,
  DROP COLUMN customer_notice_route,
  DROP COLUMN dva_transfer_id;

DROP FUNCTION public.svc_dva_read_finalized_confirmation(uuid);
DROP FUNCTION public.svc_dva_validate_finalization_claim(uuid,uuid);
DROP FUNCTION public.svc_dva_claim_finalization(uuid,boolean);
DROP FUNCTION private.dva_payment_snapshot_660(uuid);
DROP FUNCTION private.dva_locked_finalization_660(uuid);
COMMIT;
