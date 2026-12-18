-- #1201 M640 rollback while inert only. Revert compatible application and any later
-- proof/managed-provider authority first. Refuses after any durable managed use.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.orders IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.web_checkout_tokens, public.pending_transfers,
  public.order_stock_applications, public.payments IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.web_order_tenders, public.web_order_bank_offers, public.web_order_card_attempts,
  public.web_order_tender_events, private.web_tender_write_marks_640 IN ACCESS EXCLUSIVE MODE;
DO $m640_rollback_empty$
BEGIN
  IF to_regclass('private.web_bank_proofs_644') IS NOT NULL THEN
    RAISE EXCEPTION 'M640 rollback refused: roll back M644 proof authority first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.web_order_tenders) OR EXISTS (SELECT 1 FROM public.web_order_bank_offers)
      OR EXISTS (SELECT 1 FROM public.web_order_card_attempts) OR EXISTS (SELECT 1 FROM public.web_order_tender_events)
      OR EXISTS (SELECT 1 FROM private.web_tender_write_marks_640) THEN
    RAISE EXCEPTION 'M640 rollback refused: durable managed tender state exists';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='private' AND p.proname LIKE 'web_tender_%_640' AND has_function_privilege('service_role',p.oid,'EXECUTE')) THEN
    RAISE EXCEPTION 'M640 rollback refused: later managed admission authority exists';
  END IF;
END $m640_rollback_empty$;
DO $m640_rollback_before$
DECLARE v record; v_proc pg_catalog.pg_proc%ROWTYPE;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('public.submit_transfer_proof(uuid,uuid,text,text,text,jsonb,boolean)',ARRAY['f0d3317add93cc261cbc4a6bc1f9f470fe8a8ac6db7cc1c44aab72e1872c7ad2']::text[]),
    ('public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)',ARRAY['cc980d76b4f913be0752cd6a631e2fcbfb2969d48035d26d000831acafb10824']::text[]),
    ('public.reject_order_transfer_atomic(uuid,uuid,uuid,text)',ARRAY['d82aa381938fadce437d7b516c07af5ae3f521380f8cb14b6ebc9d0ebdaa7bef']::text[]),
    ('public.cancel_stale_order_atomic(uuid)',ARRAY['55263f3735a05e10e511aaf44f1d280a05aef1c376cf88f444dbd20aae324320']::text[]),
    ('public.cancel_order_immediate(uuid,text)',ARRAY['e59d0e14e087d753780954a2bc27436772b17ab32c960b7f3c24fd339b3fd5f5']::text[]),
    ('public.apply_order_stock_once(uuid,uuid,boolean)',ARRAY['53430561fc2bff8cf91d378c9ec651d8608e8f74e6b3ad84f6c7e57d42ba88e5']::text[])
  ) AS x(signature,hashes) LOOP
    SELECT * INTO STRICT v_proc FROM pg_catalog.pg_proc WHERE oid=v.signature::regprocedure;
    IF NOT (pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_proc.prosrc,'UTF8')),'hex')=ANY(v.hashes))
       OR NOT v_proc.prosecdef OR v_proc.proowner<>'postgres'::regrole
       OR v_proc.proconfig IS DISTINCT FROM ARRAY['search_path=public']::text[]
       OR v_proc.provolatile<>'v' OR v_proc.proparallel<>'u' OR v_proc.proisstrict OR v_proc.proleakproof
       OR pg_catalog.has_function_privilege('anon',v_proc.oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated',v_proc.oid,'EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role',v_proc.oid,'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(v_proc.proacl,pg_catalog.acldefault('f',v_proc.proowner))) a
                   WHERE a.grantee NOT IN (v_proc.proowner,'service_role'::regrole) OR a.is_grantable) THEN
      RAISE EXCEPTION 'M640 legacy authority drift: %',v.signature;
    END IF;
  END LOOP;
END $m640_rollback_before$;
CREATE OR REPLACE FUNCTION public.submit_transfer_proof(
  p_transfer_id UUID,
  p_business_id UUID,
  p_proof_type TEXT,
  p_proof_image_url TEXT,
  p_proof_text TEXT,
  p_ocr_result JSONB,
  p_verified_by_ocr BOOLEAN DEFAULT FALSE
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_transfer RECORD;
  v_order RECORD;
  v_order_id UUID;
  v_marker RECORD;
  v_now TIMESTAMPTZ := NOW();
  v_rows INTEGER;
BEGIN
  -- Discover only; never take a transfer lock before its associated order.
  SELECT order_id INTO v_order_id
  FROM pending_transfers WHERE id = p_transfer_id;
  IF NOT FOUND THEN
    RETURN '{"submitted":false,"reason":"not_found"}'::jsonb;
  END IF;

  -- 1. Lock the discovered order first, matching confirmation and cleanup.
  IF v_order_id IS NOT NULL THEN
    SELECT id, business_id, status INTO v_order
    FROM orders WHERE id = v_order_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN '{"submitted":false,"reason":"order_not_found"}'::jsonb;
    END IF;
  END IF;

  -- 2. Lock and re-read the transfer; discovery was not authoritative.
  SELECT id, business_id, status, order_id, expires_at, proof_submitted_at
  INTO v_transfer
  FROM pending_transfers WHERE id = p_transfer_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN '{"submitted":false,"reason":"not_found"}'::jsonb;
  END IF;
  IF v_transfer.order_id IS DISTINCT FROM v_order_id THEN
    RETURN '{"submitted":false,"reason":"transfer_order_changed"}'::jsonb;
  END IF;
  IF v_transfer.business_id IS DISTINCT FROM p_business_id THEN
    RETURN '{"submitted":false,"reason":"business_mismatch"}'::jsonb;
  END IF;
  IF v_transfer.status != 'pending' THEN
    RETURN jsonb_build_object('submitted', false, 'reason', 'status_' || v_transfer.status);
  END IF;

  -- Deadline and first-proof timestamp retain the existing DB-time semantics.
  IF v_transfer.expires_at <= v_now THEN
    RETURN '{"submitted":false,"reason":"transfer_expired"}'::jsonb;
  END IF;

  -- 3. Validate the locked order and then lock its stock marker.
  IF v_order_id IS NOT NULL THEN
    IF v_order.business_id IS DISTINCT FROM p_business_id THEN
      RETURN '{"submitted":false,"reason":"business_mismatch"}'::jsonb;
    END IF;
    IF v_order.status != 'pending' THEN
      RETURN jsonb_build_object('submitted', false, 'reason', 'order_' || v_order.status);
    END IF;
    SELECT reservation_class INTO v_marker
    FROM order_stock_applications WHERE order_id = v_order_id FOR UPDATE;
    IF FOUND AND v_marker.reservation_class = 'committed' THEN
      RETURN '{"submitted":false,"reason":"online_payment_won"}'::jsonb;
    END IF;
  END IF;

  -- 4. Write proof with DB-authoritative timestamp (immutable first submission)
  UPDATE pending_transfers SET
    proof_type = p_proof_type,
    proof_image_url = COALESCE(p_proof_image_url, proof_image_url),
    proof_text = COALESCE(p_proof_text, proof_text),
    proof_submitted_at = COALESCE(proof_submitted_at, v_now),
    verified_by_ocr = p_verified_by_ocr,
    ocr_result = p_ocr_result,
    updated_at = v_now
  WHERE id = p_transfer_id AND status = 'pending';

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows < 1 THEN
    RETURN '{"submitted":false,"reason":"update_failed"}'::jsonb;
  END IF;

  RETURN jsonb_build_object('submitted', true, 'transfer_id', p_transfer_id,
    'proof_submitted_at', COALESCE(v_transfer.proof_submitted_at, v_now));
END; $$;

CREATE OR REPLACE FUNCTION public.confirm_order_transfer_atomic(p_transfer_id uuid, p_order_id uuid, p_business_id uuid, p_confirmed_by uuid, p_approve_fulfillment boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_order RECORD;
  v_transfer RECORD;
  v_marker RECORD;
  v_has_payment BOOLEAN;
  v_new_payment_id UUID;
  v_now TIMESTAMPTZ := NOW();
  v_tax_source jsonb;
BEGIN
  PERFORM accounting_private.accounting_business_lock(p_business_id);
  -- 1. Lock order (consistent: order → transfer → marker)
  SELECT id, status, business_id, total_amount, promo_code_id
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN RETURN '{"confirmed":false,"reason":"order_not_found"}'::jsonb; END IF;
  IF v_order.status = 'confirmed' THEN RETURN '{"confirmed":false,"reason":"already_confirmed"}'::jsonb; END IF;
  IF v_order.status != 'pending' THEN RETURN jsonb_build_object('confirmed', false, 'reason', v_order.status); END IF;
  IF v_order.business_id != p_business_id THEN RETURN '{"confirmed":false,"reason":"business_mismatch"}'::jsonb; END IF;

  -- 2. Lock transfer
  SELECT id, order_id, business_id, expected_amount, currency, reference_code,
         status, expires_at, metadata, customer_phone, customer_name,
         proof_submitted_at, proof_protected
  INTO v_transfer FROM pending_transfers WHERE id = p_transfer_id FOR UPDATE;

  IF NOT FOUND THEN RETURN '{"confirmed":false,"reason":"transfer_not_found"}'::jsonb; END IF;
  IF v_transfer.status = 'confirmed' THEN RETURN '{"confirmed":false,"reason":"transfer_already_confirmed"}'::jsonb; END IF;
  IF v_transfer.status != 'pending' THEN RETURN jsonb_build_object('confirmed', false, 'reason', 'transfer_' || v_transfer.status); END IF;
  IF v_transfer.order_id != p_order_id THEN RETURN '{"confirmed":false,"reason":"transfer_order_mismatch"}'::jsonb; END IF;
  IF v_transfer.business_id != p_business_id THEN RETURN '{"confirmed":false,"reason":"transfer_business_mismatch"}'::jsonb; END IF;

  -- 3. Lock marker
  SELECT id, reservation_class, expires_at, payment_id
  INTO v_marker FROM order_stock_applications WHERE order_id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN RETURN '{"confirmed":false,"reason":"no_stock_marker"}'::jsonb; END IF;
  IF v_marker.reservation_class != 'bank_transfer' THEN
    RETURN jsonb_build_object('confirmed', false, 'reason', 'marker_class_' || v_marker.reservation_class);
  END IF;

  -- Expiry gate: allow if (a) not expired, OR (b) proof-protected with timely proof
  IF v_transfer.proof_protected
     AND v_transfer.proof_submitted_at IS NOT NULL
     AND v_transfer.proof_submitted_at <= v_transfer.expires_at THEN
    -- Proof was submitted before original deadline (DB timestamps).
    -- Original deadlines are preserved — NOT nullified or extended.
    -- Marker and transfer expires_at remain at their original values.
    -- Merchant can confirm because timely proof was submitted.
    -- Additional validation: marker and transfer deadlines must still match.
    IF v_marker.expires_at IS NULL OR v_transfer.expires_at IS NULL
       OR v_marker.expires_at != v_transfer.expires_at THEN
      RETURN '{"confirmed":false,"reason":"deadline_mismatch"}'::jsonb;
    END IF;
    -- Skip the expires_at <= NOW() check (proof-protected)
  ELSE
    -- Standard M394 expiry checks (unchanged)
    IF v_marker.expires_at IS NULL OR v_transfer.expires_at IS NULL
       OR v_marker.expires_at != v_transfer.expires_at THEN
      RETURN '{"confirmed":false,"reason":"deadline_mismatch"}'::jsonb;
    END IF;
    -- M595: a transfer held by the own-number 7-day hold (read from the server-side hold record, never from
    -- the caller) passes this gate until the hold ends (Owner Card A, #736 §5.4).
    IF v_marker.expires_at <= v_now
       AND NOT COALESCE((SELECT h.until > v_now AND h.until > v_transfer.expires_at
                           FROM (SELECT private.own_number_transfer_hold_until(pt.business_id, pt.created_at) AS until
                                   FROM pending_transfers pt WHERE pt.id = v_transfer.id) h), false) THEN
      RETURN '{"confirmed":false,"reason":"reservation_expired"}'::jsonb;
    END IF;
  END IF;

  IF v_marker.payment_id IS NOT NULL THEN
    RETURN '{"confirmed":false,"reason":"marker_has_payment"}'::jsonb;
  END IF;

  -- 4. Payment conflict fence (unchanged from M394)
  PERFORM id FROM payments
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
  FOR UPDATE;

  SELECT EXISTS (
    SELECT 1 FROM payments
    WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
      AND (status = 'success'
        OR (finalization_processing_at IS NOT NULL
            AND finalization_processing_at > v_now - INTERVAL '5 minutes'))
  ) INTO v_has_payment;

  IF v_has_payment THEN
    RETURN '{"confirmed":false,"reason":"online_payment_won"}'::jsonb;
  END IF;

  -- 5. Amount validation (unchanged from M394)
  IF v_transfer.expected_amount != ROUND(v_order.total_amount * 100) THEN
    RETURN '{"confirmed":false,"reason":"amount_mismatch"}'::jsonb;
  END IF;

  -- 6. Fail-closed: reject non-representable fractional amounts
  v_tax_source:=private.tax_980_source(jsonb_build_object('order_id',p_order_id,'business_id',p_business_id),true);
  IF v_tax_source IS NULL AND v_transfer.expected_amount % 100 != 0 THEN
    RETURN '{"confirmed":false,"reason":"fractional_amount_unsupported"}'::jsonb;
  END IF;

  -- ── Winner mutations (atomic, unchanged from M394) ──

  -- 7. Void pending online payments
  UPDATE payments SET status = 'failed', gateway_status = 'bank_transfer_won'
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
    AND status = 'pending';

  -- 8. Insert direct payment (major units, matching M394)
  IF v_tax_source IS NOT NULL THEN
    v_new_payment_id:=private.record_direct_tax_payment_980(jsonb_build_object(
      'business_id',p_business_id,'order_id',p_order_id,'amount',v_order.total_amount,'currency',v_transfer.currency,
      'gateway','direct','payment_method','bank_transfer','gateway_reference','transfer:'||v_transfer.reference_code,
      'metadata',jsonb_build_object('pending_transfer_id',p_transfer_id,'confirmed_by',p_confirmed_by,
        'customer_phone',v_transfer.customer_phone,'customer_name',v_transfer.customer_name,
        'transfer_reference',v_transfer.reference_code,'_direct_transfer',true)));
  ELSE
  INSERT INTO payments (
    business_id, amount, currency, status, payment_method, gateway,
    gateway_reference, gateway_status, order_id, paid_at,
    payment_authority_version, gateway_fee, fee_policy_version,
    metadata
  ) VALUES (
    p_business_id, v_order.total_amount, v_transfer.currency,
    'success', 'bank_transfer', 'direct',
    'transfer:' || v_transfer.reference_code, 'merchant_confirmed',
    p_order_id, v_now, 1, 0, 0,
    jsonb_build_object(
      'pending_transfer_id', p_transfer_id,
      'confirmed_by', p_confirmed_by,
      'customer_phone', v_transfer.customer_phone,
      'customer_name', v_transfer.customer_name,
      'transfer_reference', v_transfer.reference_code,
      '_direct_transfer', true
    )
  ) RETURNING id INTO v_new_payment_id;
  END IF;

  -- 9. Commit marker
  UPDATE order_stock_applications
  SET reservation_class = 'committed', expires_at = NULL, payment_id = v_new_payment_id
  WHERE order_id = p_order_id;

  -- 10. Confirm transfer
  UPDATE pending_transfers SET status = 'confirmed', confirmed_by = p_confirmed_by, confirmed_at = v_now
  WHERE id = p_transfer_id;

  -- 11. Order status: conditional on approval
  IF p_approve_fulfillment THEN
    UPDATE orders SET status = 'confirmed', updated_at = v_now
    WHERE id = p_order_id;
  ELSE
    UPDATE orders SET status = 'paid_pending_approval', updated_at = v_now
    WHERE id = p_order_id;
  END IF;

  -- 12. Finalize promo (payment-time effect regardless of approval)
  IF v_order.promo_code_id IS NOT NULL THEN
    UPDATE promo_reservations SET state = 'finalized'
    WHERE order_id = p_order_id AND state = 'reserved';
    IF FOUND THEN
      UPDATE promo_codes SET current_uses = current_uses + 1
      WHERE id = v_order.promo_code_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'confirmed', true,
    'order_total', v_order.total_amount,
    'payment_id', v_new_payment_id,
    'currency', v_transfer.currency,
    'reference_code', v_transfer.reference_code,
    'approved', p_approve_fulfillment
  );
END; $function$;

CREATE OR REPLACE FUNCTION public.reject_order_transfer_atomic(
  p_transfer_id UUID,
  p_order_id UUID,
  p_business_id UUID,
  p_reason TEXT DEFAULT 'merchant_rejected'
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_transfer RECORD;
  v_marker RECORD;
  v_has_payment BOOLEAN := false;
  v_item RECORD;
  v_count INTEGER := 0;
BEGIN
  -- 1. Lock order FOR UPDATE
  SELECT id, status, business_id, promo_code_id, quote_request_id
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'order_not_found');
  END IF;
  IF v_order.status != 'pending' THEN
    RETURN jsonb_build_object('rejected', false, 'reason', v_order.status);
  END IF;
  IF v_order.business_id != p_business_id THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'business_mismatch');
  END IF;

  -- 2. Lock transfer
  SELECT id, order_id, business_id, status, expires_at
  INTO v_transfer
  FROM pending_transfers
  WHERE id = p_transfer_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'transfer_not_found');
  END IF;
  IF v_transfer.status != 'pending' THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'transfer_' || v_transfer.status);
  END IF;
  IF v_transfer.order_id != p_order_id THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'transfer_order_mismatch');
  END IF;
  -- R28/B8: Exact business binding
  IF v_transfer.business_id != p_business_id THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'transfer_business_mismatch');
  END IF;

  -- 3. Lock marker
  SELECT id, reservation_class, expires_at, payment_id
  INTO v_marker
  FROM order_stock_applications
  WHERE order_id = p_order_id
  FOR UPDATE;

  -- Marker validation for bank_transfer class
  IF FOUND THEN
    IF v_marker.reservation_class = 'committed' THEN
      RETURN jsonb_build_object('rejected', false, 'reason', 'committed_not_rejectable');
    END IF;
    IF v_marker.reservation_class = 'instant' THEN
      RETURN jsonb_build_object('rejected', false, 'reason', 'instant_not_rejectable');
    END IF;
    IF v_marker.reservation_class = 'prepayment' THEN
      RETURN jsonb_build_object('rejected', false, 'reason', 'prepayment_not_rejectable');
    END IF;
    -- bank_transfer: verify deadline matches transfer
    IF v_marker.reservation_class = 'bank_transfer' THEN
      IF v_marker.expires_at IS NULL OR v_transfer.expires_at IS NULL
         OR v_marker.expires_at != v_transfer.expires_at THEN
        RETURN jsonb_build_object('rejected', false, 'reason', 'deadline_mismatch');
      END IF;
    END IF;
  END IF;
  -- If no marker found (legacy): proceed with cancel, no stock restore

  -- 4. Lock ALL linked payment rows + payment fence
  PERFORM id FROM payments
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
  FOR UPDATE;

  SELECT EXISTS (
    SELECT 1 FROM payments
    WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
      AND (
        status = 'success'
        OR (finalization_processing_at IS NOT NULL
            AND finalization_processing_at > NOW() - INTERVAL '5 minutes')
      )
  ) INTO v_has_payment;

  IF v_has_payment THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'has_successful_payment');
  END IF;

  -- ── Rejection mutations ──

  -- 5. Reject the target transfer
  UPDATE pending_transfers
  SET status = 'rejected', rejected_reason = p_reason
  WHERE id = p_transfer_id;

  -- 6. Cancel other pending order transfers
  UPDATE pending_transfers SET status = 'cancelled'
  WHERE order_id = p_order_id AND status = 'pending' AND id != p_transfer_id;

  -- 7. Void pending online payment attempts
  UPDATE payments
  SET status = 'failed', gateway_status = 'transfer_rejected'
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
    AND status = 'pending';

  -- 8. Restore stock if marker exists (exact M392 pattern)
  -- Re-read marker presence (FOUND may have been clobbered by payment UPDATE above)
  PERFORM id FROM order_stock_applications WHERE order_id = p_order_id;
  IF FOUND THEN
    FOR v_item IN
      SELECT oi.product_id, oi.variant_id, oi.quantity
      FROM order_items oi
      WHERE oi.order_id = p_order_id
      ORDER BY oi.product_id, oi.variant_id NULLS FIRST
    LOOP
      IF v_item.variant_id IS NOT NULL THEN
        UPDATE product_variants
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.variant_id AND stock_quantity IS NOT NULL;
      ELSIF v_item.product_id IS NOT NULL THEN
        UPDATE products
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.product_id
          AND track_inventory = true
          AND stock_quantity IS NOT NULL;
      END IF;
      v_count := v_count + 1;
    END LOOP;

    DELETE FROM order_stock_applications WHERE order_id = p_order_id;
  END IF;

  -- 9. Release promo (canonical reserved+finalized semantics)
  IF v_order.promo_code_id IS NOT NULL THEN
    DELETE FROM promo_reservations
    WHERE order_id = p_order_id AND state = 'reserved';

    IF EXISTS (SELECT 1 FROM promo_reservations WHERE order_id = p_order_id AND state = 'finalized') THEN
      UPDATE promo_codes SET current_uses = GREATEST(current_uses - 1, 0)
      WHERE id = v_order.promo_code_id;
      DELETE FROM promo_reservations WHERE order_id = p_order_id AND state = 'finalized';
    END IF;
  END IF;

  -- 10. Cancel order
  UPDATE orders SET status = 'cancelled', updated_at = NOW() WHERE id = p_order_id;

  -- 11. Quote reversion if applicable
  IF v_order.quote_request_id IS NOT NULL THEN
    UPDATE quote_requests
    SET status = 'quoted', order_id = NULL, responded_at = NULL
    WHERE id = v_order.quote_request_id
      AND status = 'accepted';
  END IF;

  RETURN jsonb_build_object(
    'rejected', true,
    'reason', p_reason,
    'stock_restored', v_count > 0,
    'items_restored', v_count
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_stale_order_atomic(
  p_order_id UUID
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_item RECORD;
  v_count INTEGER := 0;
  v_had_marker BOOLEAN := false;
  v_has_payment BOOLEAN := false;
  v_marker RECORD;
  v_proof_transfer RECORD;
  v_hold_until TIMESTAMPTZ;
BEGIN
  -- 1. Lock order row
  SELECT id, status, created_at, promo_code_id, payment_due
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', 'not_found');
  END IF;

  -- 2. Status gate: only pending orders (skip confirmed, paid_pending_approval, etc.)
  IF v_order.status != 'pending' THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', v_order.status);
  END IF;

  -- M606 (pay on delivery, PS4): no timer ends a pay-on-delivery order (48 h cleanup, stock-hold
  -- expiry, expired transfers, ordering re-entry). Unaccepted ones are declined by the accept sweep.
  IF v_order.payment_due IS NOT NULL THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', 'pay_on_delivery');
  END IF;

  -- 2b. M475: Lock linked pending transfer FOR UPDATE (order → transfer → marker)
  -- This serializes with submit_transfer_proof and confirm_order_transfer_atomic.
  SELECT id, proof_submitted_at, proof_protected, proof_image_url, proof_text, expires_at
  INTO v_proof_transfer
  FROM pending_transfers
  WHERE order_id = p_order_id AND status = 'pending'
  ORDER BY created_at DESC LIMIT 1
  FOR UPDATE;

  -- 3. M393: Marker-aware expiry logic
  SELECT reservation_class, expires_at
  INTO v_marker
  FROM order_stock_applications
  WHERE order_id = p_order_id
  FOR UPDATE;

  IF FOUND THEN
    -- Committed markers are never cancellable by stale cleanup
    IF v_marker.reservation_class = 'committed' THEN
      RETURN jsonb_build_object('cancelled', false, 'reason', 'committed_not_cancellable');
    END IF;

    -- Instant/bank_transfer: check expiry
    IF v_marker.reservation_class IN ('instant', 'bank_transfer') THEN
      IF v_marker.expires_at IS NOT NULL AND v_marker.expires_at > NOW() THEN
        RETURN jsonb_build_object('cancelled', false, 'reason',
          v_marker.reservation_class || '_not_expired');
      END IF;
      -- Expired: eligible for cancellation — but check proof first (below)
    END IF;

    -- Prepayment: use legacy 48h staleness
    IF v_marker.reservation_class = 'prepayment' THEN
      IF v_order.created_at >= NOW() - INTERVAL '48 hours' THEN
        RETURN jsonb_build_object('cancelled', false, 'reason', 'prepayment_not_stale');
      END IF;
    END IF;
  ELSE
    -- No marker: legacy 48h staleness
    IF v_order.created_at >= NOW() - INTERVAL '48 hours' THEN
      RETURN jsonb_build_object('cancelled', false, 'reason', 'legacy_no_marker_not_stale');
    END IF;
  END IF;

  -- ── M475: Proof protection check (after expiry determined, before cancellation) ──
  -- If a timely proof was submitted via submit_transfer_proof, protect the order.
  -- Also protect legacy proofs (image/text exists without proof_submitted_at)
  -- for manual reconciliation during deployment transition.
  IF v_proof_transfer.id IS NOT NULL THEN
    -- Already protected: skip cancellation idempotently
    IF v_proof_transfer.proof_protected THEN
      RETURN jsonb_build_object('cancelled', false, 'reason', 'proof_protected');
    END IF;

    -- Timely proof via RPC: proof_submitted_at set by DB, before original expires_at
    IF v_proof_transfer.proof_submitted_at IS NOT NULL
       AND v_proof_transfer.proof_submitted_at <= v_proof_transfer.expires_at THEN
      -- Mark as protected (one-time, idempotent on re-run via check above)
      UPDATE pending_transfers SET proof_protected = TRUE
      WHERE id = v_proof_transfer.id;
      RETURN jsonb_build_object('cancelled', false, 'reason', 'proof_protected');
    END IF;

    -- Legacy proof: image/text exists but no DB timestamp (old bot instance)
    -- Conservatively hold for manual reconciliation rather than auto-cancel.
    IF (v_proof_transfer.proof_image_url IS NOT NULL OR v_proof_transfer.proof_text IS NOT NULL)
       AND v_proof_transfer.proof_submitted_at IS NULL THEN
      UPDATE pending_transfers SET proof_protected = TRUE
      WHERE id = v_proof_transfer.id;
      RETURN jsonb_build_object('cancelled', false, 'reason', 'legacy_proof_held');
    END IF;
  END IF;

  -- ── Standard cancellation (unchanged from M393) ──

  -- 4. Payment gate: lock payment rows + check for success/finalization
  PERFORM id FROM payments
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
  FOR UPDATE;

  SELECT EXISTS (
    SELECT 1 FROM payments
    WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
      AND (
        status = 'success'
        OR (finalization_processing_at IS NOT NULL
            AND finalization_processing_at > NOW() - INTERVAL '5 minutes')
      )
  ) INTO v_has_payment;

  IF v_has_payment THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', 'has_successful_payment');
  END IF;

  -- ── M595: own-number hold (Owner Card A, #736 §5.4) ──
  -- A transfer made before its shop's own-number connect or retirement is not ended by any timer until 7 days
  -- after the first such event. Checked after proof protection and the successful-payment gate (both win) and
  -- before anything is voided, under the order, transfer and payment locks taken above. Staff may still
  -- confirm or reject it.
  IF v_proof_transfer.id IS NOT NULL THEN
    SELECT private.own_number_transfer_hold_until(pt.business_id, pt.created_at)
    INTO v_hold_until
    FROM pending_transfers pt WHERE pt.id = v_proof_transfer.id;
    IF v_hold_until IS NOT NULL AND v_hold_until > NOW() AND v_hold_until > v_proof_transfer.expires_at THEN
      PERFORM private.own_number_note_transfer_held(v_proof_transfer.id, p_order_id, v_hold_until);
      RETURN jsonb_build_object('cancelled', false, 'reason', 'own_number_hold', 'held_until', v_hold_until);
    END IF;
  END IF;

  -- 4b. Void pending payments
  UPDATE payments
  SET status = 'failed', gateway_status = 'stale_order_cancelled'
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
    AND status = 'pending';

  -- 5. Check canonical stock marker and restore
  PERFORM id FROM order_stock_applications WHERE order_id = p_order_id;
  IF FOUND THEN
    v_had_marker := true;

    FOR v_item IN
      SELECT oi.product_id, oi.variant_id, oi.quantity
      FROM order_items oi
      WHERE oi.order_id = p_order_id
      ORDER BY oi.product_id, oi.variant_id NULLS FIRST
    LOOP
      IF v_item.variant_id IS NOT NULL THEN
        UPDATE product_variants
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.variant_id AND stock_quantity IS NOT NULL;
      ELSIF v_item.product_id IS NOT NULL THEN
        UPDATE products
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.product_id
          AND track_inventory = true
          AND stock_quantity IS NOT NULL;
      END IF;
      v_count := v_count + 1;
    END LOOP;

    DELETE FROM order_stock_applications WHERE order_id = p_order_id;
  END IF;

  -- 6. Release promo reservation
  IF v_order.promo_code_id IS NOT NULL THEN
    PERFORM release_promo_reservation(p_order_id);
  END IF;

  -- 7. Cancel order
  UPDATE orders SET status = 'cancelled', updated_at = NOW() WHERE id = p_order_id;

  -- 8. M393: Cancel linked pending transfers
  UPDATE pending_transfers SET status = 'expired'
  WHERE order_id = p_order_id AND status = 'pending';

  RETURN jsonb_build_object(
    'cancelled', true,
    'stock_restored', v_had_marker,
    'items_restored', v_count
  );
END; $$;

CREATE OR REPLACE FUNCTION public.cancel_order_immediate(
  p_order_id UUID,
  p_reason TEXT DEFAULT 'customer_cancel'
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_item RECORD;
  v_count INTEGER := 0;
  v_had_marker BOOLEAN := false;
  v_has_payment BOOLEAN := false;
  v_quote_id UUID;
BEGIN
  -- 1. Lock order row
  SELECT id, status, promo_code_id, quote_request_id, payment_due, shop_accepted_at
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', 'not_found');
  END IF;

  -- 2. Status gate: only pending orders
  IF v_order.status != 'pending' THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', v_order.status);
  END IF;

  -- M606 (pay on delivery, PS4): a pay-on-delivery order is cancelled only by the customer's
  -- [Cancel order] button, the shop's decline, or the accept time-out (only while not accepted),
  -- and only before the rider picks it up. Navigation words and every other reason are refused.
  IF v_order.payment_due IS NOT NULL THEN
    IF p_reason IS NULL
       OR p_reason NOT IN ('customer_pod_cancel', 'shop_pod_decline', 'pod_accept_timeout')
       OR (p_reason = 'pod_accept_timeout' AND v_order.shop_accepted_at IS NOT NULL)
       OR EXISTS (SELECT 1 FROM public.delivery_jobs j
                   WHERE j.order_id = p_order_id AND j.picked_up_at IS NOT NULL) THEN
      RETURN jsonb_build_object('cancelled', false, 'reason', 'pay_on_delivery');
    END IF;
  END IF;

  -- 3. Payment authority fence: lock payment rows FOR UPDATE, check for success/active finalization
  PERFORM id FROM payments
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
  FOR UPDATE;

  SELECT EXISTS (
    SELECT 1 FROM payments
    WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
      AND (
        status = 'success'
        OR (finalization_processing_at IS NOT NULL
            AND finalization_processing_at > NOW() - INTERVAL '5 minutes')
      )
  ) INTO v_has_payment;

  IF v_has_payment THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', 'has_successful_payment');
  END IF;

  -- 4. Void pending payments
  UPDATE payments
  SET status = 'failed',
      gateway_status = p_reason
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
    AND status = 'pending';

  -- 5. Check canonical stock marker and restore if present
  PERFORM id FROM order_stock_applications WHERE order_id = p_order_id;

  IF FOUND THEN
    v_had_marker := true;

    -- Deterministically lock and restore inventory
    FOR v_item IN
      SELECT oi.product_id, oi.variant_id, oi.quantity
      FROM order_items oi
      WHERE oi.order_id = p_order_id
      ORDER BY oi.product_id, oi.variant_id NULLS FIRST
    LOOP
      IF v_item.variant_id IS NOT NULL THEN
        UPDATE product_variants
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.variant_id AND stock_quantity IS NOT NULL;
      ELSIF v_item.product_id IS NOT NULL THEN
        -- FIX: Added AND stock_quantity IS NOT NULL to prevent NULL→finite corruption
        UPDATE products
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.product_id
          AND track_inventory = true
          AND stock_quantity IS NOT NULL;
      END IF;
      v_count := v_count + 1;
    END LOOP;

    -- Delete marker
    DELETE FROM order_stock_applications WHERE order_id = p_order_id;
  END IF;

  -- 6. Release promo reservation (PRESERVED from canonical M383)
  IF v_order.promo_code_id IS NOT NULL THEN
    -- Delete reservation (unreserve)
    DELETE FROM promo_reservations
    WHERE order_id = p_order_id AND state = 'reserved';

    -- If finalized, also decrement current_uses
    IF EXISTS (SELECT 1 FROM promo_reservations WHERE order_id = p_order_id AND state = 'finalized') THEN
      UPDATE promo_codes SET current_uses = GREATEST(current_uses - 1, 0)
      WHERE id = v_order.promo_code_id;
      DELETE FROM promo_reservations WHERE order_id = p_order_id AND state = 'finalized';
    END IF;
  END IF;

  -- 7. Cancel order
  IF v_order.payment_due IS NOT NULL THEN
    PERFORM private.pod_allow_status_change_606(p_order_id);
  END IF;
  UPDATE orders SET status = 'cancelled', updated_at = NOW() WHERE id = p_order_id;

  -- 8. Revert quote status if quote-origin (PRESERVED from canonical M383)
  IF v_order.quote_request_id IS NOT NULL THEN
    UPDATE quote_requests
    SET status = 'quoted', order_id = NULL, responded_at = NULL
    WHERE id = v_order.quote_request_id
      AND status = 'accepted';
  END IF;

  -- 9. M393: Cancel linked pending transfers (explicit cancel → status 'cancelled')
  UPDATE pending_transfers SET status = 'cancelled'
  WHERE order_id = p_order_id AND status = 'pending';

  RETURN jsonb_build_object(
    'cancelled', true,
    'reason', p_reason,
    'stock_restored', v_had_marker,
    'items_restored', v_count
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.apply_order_stock_once(
  p_order_id UUID,
  p_payment_id UUID DEFAULT NULL,
  p_validate_sufficient BOOLEAN DEFAULT false
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_existing RECORD;
  v_item RECORD;
  v_product RECORD;
  v_variant RECORD;
  v_count INTEGER := 0;
  v_out_of_stock TEXT[] := '{}';
BEGIN
  -- 1. Lock order row (serializes all stock operations for this order)
  SELECT id, status, payment_id, payment_due
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'order_not_found');
  END IF;

  -- 2. Reject cancelled orders (cleanup already restored stock)
  IF v_order.status = 'cancelled' THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'order_cancelled');
  END IF;

  -- M400: fail closed on an established canonical payment BEFORE any stock,
  -- marker, transfer, or order-state mutation. Returning JSON does not roll
  -- back prior statements, so this check must be early.
  IF p_payment_id IS NOT NULL
     AND v_order.payment_id IS NOT NULL
     AND v_order.payment_id != p_payment_id THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'payment_link_conflict');
  END IF;

  -- 3. Validate payment->order relationship AND payment success when payment_id is supplied.
  IF p_payment_id IS NOT NULL THEN
    PERFORM id FROM payments
    WHERE id = p_payment_id
      AND (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text);
    IF NOT FOUND THEN
      RETURN jsonb_build_object('applied', false, 'reason', 'payment_order_mismatch');
    END IF;
    PERFORM id FROM payments
    WHERE id = p_payment_id AND status = 'success';
    IF NOT FOUND THEN
      RETURN jsonb_build_object('applied', false, 'reason', 'payment_not_successful');
    END IF;
  END IF;

  -- M606 (pay on delivery, PS4): an unpaid pay-on-delivery order may leave 'pending' only with a
  -- successful payment of this order (checked just above). Without one, the status guard refuses.
  IF p_payment_id IS NOT NULL AND v_order.payment_due IS NOT NULL AND v_order.status = 'pending' THEN
    PERFORM private.pod_allow_status_change_606(p_order_id);
  END IF;

  -- 4. Check order-level marker
  SELECT id, reservation_class, expires_at, payment_id
  INTO v_existing
  FROM order_stock_applications
  WHERE order_id = p_order_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.reservation_class = 'committed' THEN
      IF p_payment_id IS NOT NULL AND v_existing.payment_id = p_payment_id THEN
        -- Idempotent replay: same payment committed again
        -- M400: Payment-link convergence — repair NULL orders.payment_id
        IF p_payment_id IS NOT NULL THEN
          UPDATE orders SET payment_id = p_payment_id, updated_at = NOW()
          WHERE id = p_order_id AND (payment_id IS NULL OR payment_id = p_payment_id);
          -- Verify convergence: if a DIFFERENT payment already won, fail closed
          PERFORM id FROM orders WHERE id = p_order_id
            AND payment_id IS NOT NULL AND payment_id != p_payment_id;
          IF FOUND THEN
            RETURN jsonb_build_object('applied', false, 'reason', 'payment_link_conflict');
          END IF;
        END IF;
        RETURN jsonb_build_object('applied', true, 'already_applied', true,
          'order_confirmed', true);
      ELSIF p_payment_id IS NOT NULL AND v_existing.payment_id IS NOT NULL
            AND v_existing.payment_id != p_payment_id THEN
        RETURN jsonb_build_object('applied', false, 'reason', 'payment_conflict');
      ELSIF p_payment_id IS NULL THEN
        RETURN jsonb_build_object('applied', false, 'reason', 'committed_no_winner');
      ELSE
        RETURN jsonb_build_object('applied', false, 'reason', 'committed_no_winner');
      END IF;
    ELSE
      -- Non-committed marker (instant, bank_transfer, prepayment)
      IF p_payment_id IS NOT NULL THEN
        IF v_existing.payment_id IS NOT NULL AND v_existing.payment_id != p_payment_id THEN
          RETURN jsonb_build_object('applied', false, 'reason', 'payment_conflict');
        END IF;

        UPDATE order_stock_applications
        SET reservation_class = 'committed', expires_at = NULL, payment_id = p_payment_id
        WHERE order_id = p_order_id;

        UPDATE pending_transfers SET status = 'cancelled'
        WHERE order_id = p_order_id AND status = 'pending';

        IF v_order.status = 'pending' THEN
          UPDATE orders SET status = 'confirmed', updated_at = NOW()
          WHERE id = p_order_id AND status = 'pending';
        END IF;

        -- M400: Payment-link convergence — set orders.payment_id
        IF p_payment_id IS NOT NULL THEN
          UPDATE orders SET payment_id = p_payment_id, updated_at = NOW()
          WHERE id = p_order_id AND (payment_id IS NULL OR payment_id = p_payment_id);
          -- Verify convergence: if a DIFFERENT payment already won, fail closed
          PERFORM id FROM orders WHERE id = p_order_id
            AND payment_id IS NOT NULL AND payment_id != p_payment_id;
          IF FOUND THEN
            RETURN jsonb_build_object('applied', false, 'reason', 'payment_link_conflict');
          END IF;
        END IF;

        RETURN jsonb_build_object('applied', true, 'already_applied', true,
          'order_confirmed', true);
      ELSE
        IF v_order.status = 'pending' THEN
          UPDATE orders SET status = 'confirmed', updated_at = NOW()
          WHERE id = p_order_id AND status = 'pending';
          RETURN jsonb_build_object('applied', true, 'already_applied', true,
            'order_confirmed', true);
        END IF;
        RETURN jsonb_build_object('applied', true, 'already_applied', true,
          'order_confirmed', false);
      END IF;
    END IF;
  END IF;

  -- 5. Lock inventory deterministically + validate + decrement
  FOR v_item IN
    SELECT oi.product_id, oi.variant_id, oi.quantity
    FROM order_items oi
    WHERE oi.order_id = p_order_id
    ORDER BY oi.product_id, oi.variant_id NULLS FIRST
  LOOP
    IF v_item.variant_id IS NOT NULL THEN
      SELECT pv.id, pv.stock_quantity
      INTO v_variant
      FROM product_variants pv
      WHERE pv.id = v_item.variant_id
      FOR UPDATE;

      IF FOUND AND v_variant.stock_quantity IS NOT NULL THEN
        IF p_validate_sufficient AND v_variant.stock_quantity < v_item.quantity THEN
          v_out_of_stock := array_append(v_out_of_stock,
            COALESCE((SELECT name FROM products WHERE id = v_item.product_id), 'Unknown'));
        ELSE
          UPDATE product_variants
          SET stock_quantity = GREATEST(0, stock_quantity - v_item.quantity)
          WHERE id = v_item.variant_id;
        END IF;
      END IF;
    ELSIF v_item.product_id IS NOT NULL THEN
      SELECT p.id, p.stock_quantity, p.track_inventory, p.name
      INTO v_product
      FROM products p
      WHERE p.id = v_item.product_id
      FOR UPDATE;

      IF FOUND AND v_product.track_inventory AND v_product.stock_quantity IS NOT NULL THEN
        IF p_validate_sufficient AND v_product.stock_quantity < v_item.quantity THEN
          v_out_of_stock := array_append(v_out_of_stock, COALESCE(v_product.name, 'Unknown'));
        ELSE
          UPDATE products
          SET stock_quantity = GREATEST(0, stock_quantity - v_item.quantity)
          WHERE id = v_item.product_id;
        END IF;
      END IF;
    END IF;

    v_count := v_count + 1;
  END LOOP;

  -- 6. If stock validation was requested and items are out of stock, roll back
  IF p_validate_sufficient AND array_length(v_out_of_stock, 1) > 0 THEN
    RAISE EXCEPTION 'insufficient_stock:%', array_to_string(v_out_of_stock, ',');
  END IF;

  -- 7. Insert order-level marker
  IF p_payment_id IS NOT NULL THEN
    INSERT INTO order_stock_applications (order_id, payment_id, item_count, reservation_class, expires_at)
    VALUES (p_order_id, p_payment_id, v_count, 'committed', NULL);

    UPDATE pending_transfers SET status = 'cancelled'
    WHERE order_id = p_order_id AND status = 'pending';
  ELSE
    INSERT INTO order_stock_applications (order_id, payment_id, item_count)
    VALUES (p_order_id, p_payment_id, v_count);
  END IF;

  -- 8. Confirm order + set payment_id when payment-confirmed
  IF p_payment_id IS NOT NULL AND v_order.status = 'pending' THEN
    UPDATE orders SET status = 'confirmed', updated_at = NOW()
    WHERE id = p_order_id AND status = 'pending';
  END IF;

  -- M400: Payment-link convergence — set orders.payment_id for fresh winner
  IF p_payment_id IS NOT NULL THEN
    UPDATE orders SET payment_id = p_payment_id, updated_at = NOW()
    WHERE id = p_order_id AND (payment_id IS NULL OR payment_id = p_payment_id);
    -- Verify convergence: if a DIFFERENT payment already won, fail closed
    PERFORM id FROM orders WHERE id = p_order_id
      AND payment_id IS NOT NULL AND payment_id != p_payment_id;
    IF FOUND THEN
      RETURN jsonb_build_object('applied', false, 'reason', 'payment_link_conflict');
    END IF;
  END IF;

  RETURN jsonb_build_object('applied', true, 'already_applied', false, 'items', v_count,
    'order_confirmed', (p_payment_id IS NOT NULL AND v_order.status = 'pending'));
END;
$$;

DROP TRIGGER web_tender_bound_payment_640 ON public.payments;
DROP TRIGGER web_tender_payment_guard_640 ON public.payments;
DROP TRIGGER web_tender_order_guard_640 ON public.orders;
DROP TRIGGER web_tender_stock_guard_640 ON public.order_stock_applications;
DROP TRIGGER web_tender_transfer_guard_640 ON public.pending_transfers;
DROP TRIGGER web_tender_mark_cleanup_640 ON private.web_tender_write_marks_640;
DROP FUNCTION private.web_tender_bound_payment_640();
DROP FUNCTION private.web_tender_mark_cleanup_640();
DROP FUNCTION private.web_tender_close_640(uuid,uuid,integer,uuid,uuid,text,boolean);
DROP FUNCTION private.web_tender_card_winner_640(uuid,uuid);
DROP FUNCTION private.web_tender_terminal_card_640(uuid,uuid,integer,uuid);
DROP FUNCTION private.web_tender_dispatch_card_640(uuid,uuid,integer,uuid);
DROP FUNCTION private.web_tender_bind_card_640(uuid,uuid,integer,uuid,uuid);
DROP FUNCTION private.web_tender_permit_card_row_640(uuid,uuid,integer,uuid);
DROP FUNCTION private.web_tender_claim_card_640(uuid,uuid,integer,text,text,text);
DROP FUNCTION private.web_tender_place_640(uuid,uuid,uuid,jsonb,text);
DROP FUNCTION private.web_tender_open_offer_640(uuid,uuid,integer);
DROP FUNCTION private.web_tender_payment_guard_640();
DROP FUNCTION private.web_tender_payment_order_640(uuid,jsonb);
DROP FUNCTION private.web_tender_order_guard_640();
DROP FUNCTION private.web_tender_stock_guard_640();
DROP FUNCTION private.web_tender_transfer_guard_640();
DROP FUNCTION private.web_tender_lock_640(uuid,uuid,integer);
DROP FUNCTION private.web_tender_market_640(uuid);
DROP FUNCTION private.web_tender_require_rc_640();
DROP FUNCTION private.web_tender_marked_640(uuid,text[]);

DROP TABLE public.web_order_tender_events;
DROP TABLE public.web_order_card_attempts;
DROP TABLE public.web_order_bank_offers;
DROP TABLE public.web_order_tenders;
DROP TABLE private.web_tender_write_marks_640;
DO $m640_rollback_after$
DECLARE v record; v_proc pg_catalog.pg_proc%ROWTYPE;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('public.submit_transfer_proof(uuid,uuid,text,text,text,jsonb,boolean)',ARRAY['ed10d9c8f2482aab5895155686c1b672e9e586d94c51c3814032533bddfdad6b']::text[]),
    ('public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)',ARRAY['362c3b0f3f18247b6e674838df8967ddbe2f09af6efd1aeb5f75ae24435bdb2c']::text[]),
    ('public.reject_order_transfer_atomic(uuid,uuid,uuid,text)',ARRAY['b2e7e3c478236326ecb6af24dd5ecda2b4f60c783405e6fc5b805b0d5ca01a09']::text[]),
    ('public.cancel_stale_order_atomic(uuid)',ARRAY['afe18b31e9e89175c76d44599e216d353c56017f1d44f1f01f5a9da63d8f3bd2']::text[]),
    ('public.cancel_order_immediate(uuid,text)',ARRAY['d0527bb3ef8bb2b087c691696901339cb0de19ff4dda38526d87acfe06feebb8']::text[]),
    ('public.apply_order_stock_once(uuid,uuid,boolean)',ARRAY['d427d0e7482adb343d378cf34369e0e3aa0b18d0d03a8360cab65278220e5f98']::text[])
  ) AS x(signature,hashes) LOOP
    SELECT * INTO STRICT v_proc FROM pg_catalog.pg_proc WHERE oid=v.signature::regprocedure;
    IF NOT (pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_proc.prosrc,'UTF8')),'hex')=ANY(v.hashes))
       OR NOT v_proc.prosecdef OR v_proc.proowner<>'postgres'::regrole
       OR v_proc.proconfig IS DISTINCT FROM ARRAY['search_path=public']::text[]
       OR v_proc.provolatile<>'v' OR v_proc.proparallel<>'u' OR v_proc.proisstrict OR v_proc.proleakproof
       OR pg_catalog.has_function_privilege('anon',v_proc.oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated',v_proc.oid,'EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role',v_proc.oid,'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(v_proc.proacl,pg_catalog.acldefault('f',v_proc.proowner))) a
                   WHERE a.grantee NOT IN (v_proc.proowner,'service_role'::regrole) OR a.is_grantable) THEN
      RAISE EXCEPTION 'M640 legacy authority drift: %',v.signature;
    END IF;
  END LOOP;
END $m640_rollback_after$;

COMMIT;
