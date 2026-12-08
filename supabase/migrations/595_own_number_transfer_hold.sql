-- M595: 7-day hold on bank transfers made before a shop's own-number connect or retirement
-- (own-number plan r5 §6.7, slice S6b; Owner Card A 2026-12-08: "keep 7 days but add notes so business can
-- tell when things will go away"; contract #736 §5.4 own-number exception).
--
-- A pending transfer whose shop connected its own WhatsApp number (own_number_audit action 'connect') or left
-- or changed it (own_number_retirements, S7) AFTER the transfer was made is not ended by any timer until 7 days
-- after the FIRST such event. The date never moves: a later event cannot renew it. When the transfer's own
-- expires_at is later, that applies instead. Staff may confirm or reject throughout. The 24-hour proof deadline
-- and proof protection are unchanged (proof protection is checked first and wins).
--
-- §1. private.own_number_transfer_hold_until(shop, transfer created_at) -> timestamptz: first event after the
--     transfer was made + 7 days, or NULL (no event, or null input). STABLE, SECURITY DEFINER, search_path ''.
-- §2. private.own_number_note_transfer_held(transfer, order, held_until): one audit row
--     'own_number_transfer_held' per transfer (callers hold the transfer row lock). No grant to any role.
-- §3. private.own_number_held_transfers(shop, transfer ids, booking ids) -> rows of pending transfers that are
--     held now (transfer_id, booking_id, held_until). Needs at least one filter. For the staff list and the
--     48-hour booking cleanup.
-- §4. private.own_number_expire_transfer(transfer) -> jsonb: the timer's expiry of a NON-order transfer, made
--     atomic: locks the row, re-checks pending and the hold, sets 'expired' only when not held.
--     {expired:true} | {expired:false, reason:'not_found'|'status_<s>'|'order_linked'|'own_number_hold', held_until}
-- §5. svc_ wrappers for §1, §3, §4 (SECURITY INVOKER, M583 pattern). EXECUTE for service_role only.
-- §6. public.cancel_stale_order_atomic(uuid) restated in place: the M479 body byte-for-byte plus one variable and
--     one check after proof protection and the successful-payment gate, before anything is voided, returning
--     {cancelled:false, reason:'own_number_hold', held_until}. Same signature, return type, LANGUAGE, SECURITY
--     DEFINER and search_path = public (DB-002); ACL restated as M479 (service_role only). Drift guard: replaces
--     only the M479 definition or this file's own, so the file applies twice.
--
-- §7. public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean) (the staff confirm) restated in place: the M532
--     body plus one pass condition on the expiry gate, read from the same hold rule (never a caller parameter), so
--     staff can confirm a held order transfer until the hold ends. deadline_mismatch and every other check, the
--     amounts, the payment row and the fee are byte-identical. Same attributes, owner and grants (DB-002); drift
--     guard on the M532 body. THIS MAKES M595 A MONEY-FUNCTION CHANGE: review as high risk.
--
-- No table, column, index, RLS, policy or table grant changes. No money, fee, payout, refund, payer or custody
-- change. No digest() or extension call (DB-001/DB-006 do not apply). For a shop with no own-number event
-- every function answers exactly as before (no event -> no hold). Connect is switched off and no retirement
-- record exists until S7, so applying this changes nothing live until then.
--
-- ROLLBACK: docs/ops/595-own-number-transfer-hold-rollback.sql, as a reviewed migration. Revert the app first.
-- After the first connect, reverting expires held transfers at the next cron run (see the rollback file).
BEGIN;

-- §1
CREATE OR REPLACE FUNCTION private.own_number_transfer_hold_until(p_business_id uuid, p_created_at timestamptz)
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE WHEN p_business_id IS NULL OR p_created_at IS NULL THEN NULL
    ELSE (SELECT pg_catalog.min(e.at) FROM (
            SELECT a.created_at AS at FROM public.own_number_audit a
             WHERE a.business_id = p_business_id AND a.action = 'connect' AND a.created_at > p_created_at
            UNION ALL
            SELECT r.retired_at FROM public.own_number_retirements r
             WHERE r.business_id = p_business_id AND r.retired_at > p_created_at) e) + interval '7 days'
  END;
$$;
REVOKE ALL ON FUNCTION private.own_number_transfer_hold_until(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.own_number_transfer_hold_until(uuid, timestamptz) TO service_role;

-- §2
CREATE OR REPLACE FUNCTION private.own_number_note_transfer_held(p_transfer_id uuid, p_order_id uuid, p_held_until timestamptz)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.own_number_audit (action, business_id, actor, details)
  SELECT 'own_number_transfer_held', pt.business_id, 'system',
         pg_catalog.jsonb_build_object('transfer_id', pt.id, 'order_id', p_order_id, 'held_until', p_held_until)
    FROM public.pending_transfers pt
   WHERE pt.id = p_transfer_id
     AND NOT EXISTS (SELECT 1 FROM public.own_number_audit a
                      WHERE a.business_id = pt.business_id AND a.action = 'own_number_transfer_held'
                        AND a.details ->> 'transfer_id' = pt.id::text);
$$;
REVOKE ALL ON FUNCTION private.own_number_note_transfer_held(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- §3
CREATE OR REPLACE FUNCTION private.own_number_held_transfers(p_business_id uuid, p_transfer_ids uuid[], p_booking_ids uuid[])
RETURNS TABLE (transfer_id uuid, booking_id uuid, held_until timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT pt.id, pt.booking_id, h.until
    FROM public.pending_transfers pt
   CROSS JOIN LATERAL (SELECT private.own_number_transfer_hold_until(pt.business_id, pt.created_at) AS until) h
   WHERE (p_business_id IS NOT NULL OR p_transfer_ids IS NOT NULL OR p_booking_ids IS NOT NULL)
     AND (p_business_id IS NULL OR pt.business_id = p_business_id)
     AND (p_transfer_ids IS NULL OR pt.id = ANY (p_transfer_ids))
     AND (p_booking_ids IS NULL OR pt.booking_id = ANY (p_booking_ids))
     AND pt.status = 'pending'
     AND h.until IS NOT NULL AND h.until > pg_catalog.now() AND h.until > pt.expires_at;
$$;
REVOKE ALL ON FUNCTION private.own_number_held_transfers(uuid, uuid[], uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.own_number_held_transfers(uuid, uuid[], uuid[]) TO service_role;

-- §4
CREATE OR REPLACE FUNCTION private.own_number_expire_transfer(p_transfer_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  t record;
  v_hold timestamptz;
BEGIN
  SELECT pt.id, pt.status, pt.order_id, pt.business_id, pt.created_at, pt.expires_at
    INTO t FROM public.pending_transfers pt WHERE pt.id = p_transfer_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('expired', false, 'reason', 'not_found');
  END IF;
  IF t.status <> 'pending' THEN
    RETURN pg_catalog.jsonb_build_object('expired', false, 'reason', 'status_' || t.status);
  END IF;
  -- Order transfers end only through cancel_stale_order_atomic (stock, promo and payments with them).
  IF t.order_id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('expired', false, 'reason', 'order_linked');
  END IF;
  v_hold := private.own_number_transfer_hold_until(t.business_id, t.created_at);
  IF v_hold IS NOT NULL AND v_hold > pg_catalog.now() AND v_hold > t.expires_at THEN
    PERFORM private.own_number_note_transfer_held(t.id, NULL, v_hold);
    RETURN pg_catalog.jsonb_build_object('expired', false, 'reason', 'own_number_hold', 'held_until', v_hold);
  END IF;
  UPDATE public.pending_transfers SET status = 'expired' WHERE id = t.id;
  RETURN pg_catalog.jsonb_build_object('expired', true);
END;
$$;
REVOKE ALL ON FUNCTION private.own_number_expire_transfer(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.own_number_expire_transfer(uuid) TO service_role;

-- §5
CREATE OR REPLACE FUNCTION public.svc_own_number_transfer_hold_until(p_business_id uuid, p_created_at timestamptz)
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $$ SELECT private.own_number_transfer_hold_until(p_business_id, p_created_at) $$;
REVOKE ALL ON FUNCTION public.svc_own_number_transfer_hold_until(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_own_number_transfer_hold_until(uuid, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.svc_own_number_held_transfers(p_business_id uuid DEFAULT NULL, p_transfer_ids uuid[] DEFAULT NULL, p_booking_ids uuid[] DEFAULT NULL)
RETURNS TABLE (transfer_id uuid, booking_id uuid, held_until timestamptz)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $$ SELECT * FROM private.own_number_held_transfers(p_business_id, p_transfer_ids, p_booking_ids) $$;
REVOKE ALL ON FUNCTION public.svc_own_number_held_transfers(uuid, uuid[], uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_own_number_held_transfers(uuid, uuid[], uuid[]) TO service_role;

CREATE OR REPLACE FUNCTION public.svc_own_number_expire_transfer(p_transfer_id uuid)
RETURNS jsonb
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $$ SELECT private.own_number_expire_transfer(p_transfer_id) $$;
REVOKE ALL ON FUNCTION public.svc_own_number_expire_transfer(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_own_number_expire_transfer(uuid) TO service_role;

-- §6 Drift guard: replace only the exact M479 definition, or this file's own (applying twice).
DO $$ BEGIN
  IF md5(pg_catalog.pg_get_functiondef('public.cancel_stale_order_atomic(uuid)'::regprocedure))
     NOT IN ('92bd96b189406c837028685cee21bfd1', '747c5e087dbecb950a6171cc3f68747b') THEN
    RAISE EXCEPTION 'M595 cancel_stale_order_atomic source drift';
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
  v_hold_until TIMESTAMPTZ;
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

-- ACL restated as M479 (unchanged signature).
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


-- §7 confirm_order_transfer_atomic (5 arguments, the staff confirm) restated in place: the M532 body plus one pass
--    condition on the expiry gate, so staff can confirm a held order transfer until its hold ends. Same signature,
--    result, LANGUAGE, SECURITY DEFINER, search_path, owner, grants and (no) comment. Drift guard: the M532 body or
--    this file's own. The 4-argument overload (M394, no caller in the app) is not touched.
DO $$ BEGIN
  IF md5(pg_catalog.pg_get_functiondef('public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)'::regprocedure))
     NOT IN ('2f256ac2930f8a06aa7124ecd5a9ae0c', '358503e4e731ef1a0ae8dd9d3596b551') THEN
    RAISE EXCEPTION 'M595 confirm_order_transfer_atomic source drift';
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

REVOKE ALL ON FUNCTION public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean) TO service_role;

-- Verify the final state.
DO $$
DECLARE
  v_role text;
  v_fn text;
BEGIN
  -- Private functions: definer, search_path '', exact volatility and result.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'private.own_number_transfer_hold_until(uuid, timestamptz)'::regprocedure
                  AND p.prosecdef AND p.provolatile = 's' AND p.proconfig = ARRAY['search_path=""']
                  AND pg_catalog.pg_get_function_result(p.oid) = 'timestamp with time zone'
                  AND p.prosrc LIKE '%own_number_audit%' AND p.prosrc LIKE '%own_number_retirements%'
                  AND p.prosrc LIKE '%interval ''7 days''%') THEN
    RAISE EXCEPTION 'M595: private.own_number_transfer_hold_until is wrong';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'private.own_number_note_transfer_held(uuid, uuid, timestamptz)'::regprocedure
                  AND p.prosecdef AND p.provolatile = 'v' AND p.proconfig = ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'M595: private.own_number_note_transfer_held is wrong';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'private.own_number_held_transfers(uuid, uuid[], uuid[])'::regprocedure
                  AND p.prosecdef AND p.provolatile = 's' AND p.proconfig = ARRAY['search_path=""'] AND p.proretset) THEN
    RAISE EXCEPTION 'M595: private.own_number_held_transfers is wrong';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'private.own_number_expire_transfer(uuid)'::regprocedure
                  AND p.prosecdef AND p.provolatile = 'v' AND p.proconfig = ARRAY['search_path=""']
                  AND pg_catalog.pg_get_function_result(p.oid) = 'jsonb' AND p.prosrc LIKE '%FOR UPDATE%') THEN
    RAISE EXCEPTION 'M595: private.own_number_expire_transfer is wrong';
  END IF;
  -- Wrappers: invoker, search_path public, pg_temp.
  FOREACH v_fn IN ARRAY ARRAY['public.svc_own_number_transfer_hold_until(uuid, timestamptz)',
                              'public.svc_own_number_held_transfers(uuid, uuid[], uuid[])',
                              'public.svc_own_number_expire_transfer(uuid)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = v_fn::regprocedure
                    AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
      RAISE EXCEPTION 'M595: % is wrong', v_fn;
    END IF;
  END LOOP;
  -- cancel_stale_order_atomic keeps M479's attributes (DB-002) and carries the hold.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'public.cancel_stale_order_atomic(uuid)'::regprocedure
                  AND p.prosecdef AND p.provolatile = 'v' AND p.proconfig = ARRAY['search_path=public']
                  AND pg_catalog.pg_get_function_result(p.oid) = 'jsonb'
                  AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
                  AND p.prosrc LIKE '%private.own_number_transfer_hold_until%'
                  AND p.prosrc LIKE '%own_number_hold%' AND p.prosrc LIKE '%proof_protected%') THEN
    RAISE EXCEPTION 'M595: public.cancel_stale_order_atomic lost an attribute or the hold';
  END IF;
  -- confirm_order_transfer_atomic (5 args) keeps M532's attributes (DB-002) and reads the hold; no comment.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)'::regprocedure
                  AND p.prosecdef AND p.provolatile = 'v' AND p.proconfig = ARRAY['search_path=public']
                  AND pg_catalog.pg_get_function_result(p.oid) = 'jsonb'
                  AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
                  AND pg_catalog.obj_description(p.oid, 'pg_proc') IS NULL
                  AND p.prosrc LIKE '%private.own_number_transfer_hold_until%' AND p.prosrc LIKE '%reservation_expired%'
                  AND p.prosrc LIKE '%deadline_mismatch%') THEN
    RAISE EXCEPTION 'M595: public.confirm_order_transfer_atomic lost an attribute or the hold';
  END IF;
  IF pg_catalog.has_function_privilege('anon', 'public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('authenticated', 'public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', 'public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)', 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
                 WHERE p.oid = 'public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)'::regprocedure AND a.grantee = 0) THEN
    RAISE EXCEPTION 'M595: confirm_order_transfer_atomic grants are wrong';
  END IF;
  -- One overload each.
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE (n.nspname, p.proname) IN (('private', 'own_number_transfer_hold_until'), ('private', 'own_number_note_transfer_held'),
             ('private', 'own_number_held_transfers'), ('private', 'own_number_expire_transfer'),
             ('public', 'svc_own_number_transfer_hold_until'), ('public', 'svc_own_number_held_transfers'),
             ('public', 'svc_own_number_expire_transfer'), ('public', 'cancel_stale_order_atomic'))) <> 8 THEN
    RAISE EXCEPTION 'M595: more than one overload';
  END IF;
  -- Nobody but service_role can run any of them; nobody at all can run the audit helper directly.
  FOREACH v_fn IN ARRAY ARRAY['private.own_number_transfer_hold_until(uuid, timestamptz)', 'private.own_number_held_transfers(uuid, uuid[], uuid[])',
                              'private.own_number_expire_transfer(uuid)', 'public.svc_own_number_transfer_hold_until(uuid, timestamptz)',
                              'public.svc_own_number_held_transfers(uuid, uuid[], uuid[])', 'public.svc_own_number_expire_transfer(uuid)',
                              'public.cancel_stale_order_atomic(uuid)', 'private.own_number_note_transfer_held(uuid, uuid, timestamptz)'] LOOP
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF pg_catalog.has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'M595: % can execute %', v_role, v_fn;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
                WHERE p.oid = v_fn::regprocedure AND a.grantee = 0) THEN
      RAISE EXCEPTION 'M595: PUBLIC can execute %', v_fn;
    END IF;
    IF v_fn LIKE 'private.own_number_note_transfer_held%' THEN
      IF pg_catalog.has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'M595: service_role can execute %', v_fn;
      END IF;
    ELSIF NOT pg_catalog.has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'M595: service_role cannot execute %', v_fn;
    END IF;
  END LOOP;
END;
$$;

COMMIT;
