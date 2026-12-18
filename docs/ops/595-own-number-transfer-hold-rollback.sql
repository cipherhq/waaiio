-- Rollback of M595 (own-number 7-day transfer hold, S6b). NOT a migration: copy into a new, reviewed migration with
-- its own number, catalog delta and Owner approval, AFTER reverting the app
-- (the app calls svc_own_number_expire_transfer and svc_own_number_held_transfers).
--
-- SAFE only while no shop has connected its own number and no retirement record exists (true at the S6b
-- release: connect is switched off, S7 not built): then no transfer is held and nothing changes.
-- AFTER the first connect or retirement, reverting ENDS every held transfer at the next cron run (customers who
-- paid by bank transfer may lose their order or booking). Runbook: forward-fix instead; or first have each
-- affected shop confirm or reject its held transfers (the Pending Transfers page lists them with their dates),
-- then revert.
--
-- Restores public.cancel_stale_order_atomic to the exact M479 body and public.confirm_order_transfer_atomic (5 args) to
-- the exact M532 body (same attributes and grants), and drops the seven M595 functions. The own_number_audit rows 'own_number_transfer_held' stay as history.
BEGIN;
-- M640 depends on these legacy function bodies. Roll it back first while inert.
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.orders IN SHARE ROW EXCLUSIVE MODE;
DO $m640_dep$ BEGIN
  IF to_regclass('public.web_order_tenders') IS NOT NULL THEN
    RAISE EXCEPTION 'M640 must be rolled back first';
  END IF;
END $m640_dep$;

DO $$ BEGIN
  IF md5(pg_catalog.pg_get_functiondef('public.cancel_stale_order_atomic(uuid)'::regprocedure))
     NOT IN ('747c5e087dbecb950a6171cc3f68747b', '92bd96b189406c837028685cee21bfd1') THEN
    RAISE EXCEPTION 'M595 rollback: cancel_stale_order_atomic is neither the M595 nor the M479 body';
  END IF;
END $$;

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
BEGIN
  -- 1. Lock order row
  SELECT id, status, created_at, promo_code_id
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', 'not_found');
  END IF;

  -- 2. Status gate: only pending orders (skip confirmed, paid_pending_approval, etc.)
  IF v_order.status != 'pending' THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', v_order.status);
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

REVOKE ALL ON FUNCTION public.cancel_stale_order_atomic(UUID) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.cancel_stale_order_atomic(UUID) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.cancel_stale_order_atomic(UUID) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.cancel_stale_order_atomic(UUID) TO service_role;
  END IF;
END $$;

-- confirm_order_transfer_atomic (5 args) back to the exact M532 body, attributes and grants.
DO $$ BEGIN
  IF md5(pg_catalog.pg_get_functiondef('public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)'::regprocedure))
     NOT IN ('358503e4e731ef1a0ae8dd9d3596b551', '2f256ac2930f8a06aa7124ecd5a9ae0c') THEN
    RAISE EXCEPTION 'M595 rollback: confirm_order_transfer_atomic is neither the M595 nor the M532 body';
  END IF;
END $$;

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
    IF v_marker.expires_at <= v_now THEN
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

REVOKE ALL ON FUNCTION public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean) TO service_role;

DROP FUNCTION IF EXISTS public.svc_own_number_expire_transfer(uuid);
DROP FUNCTION IF EXISTS public.svc_own_number_held_transfers(uuid, uuid[], uuid[]);
DROP FUNCTION IF EXISTS public.svc_own_number_transfer_hold_until(uuid, timestamptz);
DROP FUNCTION IF EXISTS private.own_number_expire_transfer(uuid);
DROP FUNCTION IF EXISTS private.own_number_held_transfers(uuid, uuid[], uuid[]);
DROP FUNCTION IF EXISTS private.own_number_note_transfer_held(uuid, uuid, timestamptz);
DROP FUNCTION IF EXISTS private.own_number_transfer_hold_until(uuid, timestamptz);

DO $$ BEGIN
  IF md5(pg_catalog.pg_get_functiondef('public.cancel_stale_order_atomic(uuid)'::regprocedure)) <> '92bd96b189406c837028685cee21bfd1' THEN
    RAISE EXCEPTION 'M595 rollback: cancel_stale_order_atomic is not the M479 body';
  END IF;
  IF md5(pg_catalog.pg_get_functiondef('public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)'::regprocedure)) <> '2f256ac2930f8a06aa7124ecd5a9ae0c' THEN
    RAISE EXCEPTION 'M595 rollback: confirm_order_transfer_atomic is not the M532 body';
  END IF;
END $$;

COMMIT;
