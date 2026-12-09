-- M606: pay on delivery, stage 1 — unpaid-order protection (database only, inert).
--
-- Requirements: pay-on-delivery r3.1 FINAL (private; Owner answers 2026-12-08, CTO XP1 = A), build stage 1:
-- PS1 (order fields) and PS4 (an unpaid pay-on-delivery order stays `pending`, is never ended by a timer or a
-- navigation word, and never changes status except through the payment authority or the cancel functions).
--
-- Nothing sets `payment_due` yet (stage 3 does, behind a switch that ships off), so every existing order and
-- every existing call behaves exactly as before: each new branch below starts with `payment_due IS NOT NULL`.
--
-- 1. orders.payment_due ('on_delivery' | 'at_pickup'), orders.door_methods (non-empty subset of link, cash),
--    orders.shop_accepted_at / shop_accepted_by. CHECKs tie them together.
--    Guard trigger (SECURITY INVOKER, step 1 S2 pattern): browser and anon sessions can't set or change any of
--    them; nobody can change payment_due or door_methods once the order exists (PD9: an order keeps its method);
--    an acceptance, once recorded, can't be changed.
-- 2. Status guard (PS4 item 4): a BEFORE UPDATE OF status trigger refuses any status change of an order with
--    payment_due set while it is `pending`, whoever the caller is (service_role included), unless this
--    transaction holds a mark in private.pod_status_marks. A mark is written only by
--    private.pod_allow_status_change_606, which only the functions below call (no role may execute it).
--    The private.dispatch_write_marks pattern (M599): a set_config() value would not do, any session can set one.
-- 3. Restated in full (DB-002: same signature, SECURITY DEFINER, search_path and ACL as today; drift-guarded):
--    - apply_order_stock_once (M400): marks only for a successful payment of this order.
--    - cancel_stale_order_atomic (M595): refuses a pay-on-delivery order (reason 'pay_on_delivery').
--    - cancel_order_immediate (M393): for a pay-on-delivery order accepts only 'customer_pod_cancel',
--      'shop_pod_decline' and 'pod_accept_timeout' (the last only while not accepted), only before pickup.
--    - update_order_tracking (M360): returns 'payment_due_unpaid' before touching the row.
--
-- Lock order unchanged: each function takes the order row lock first, as today.
-- No payment, fee, payout, refund or stock rule changes for any order without payment_due.
-- ROLLBACK: docs/ops/606-pod-unpaid-order-protection-rollback.sql (restores the four functions byte for byte).
BEGIN;

-- §0 Drift guard: replace only today's definitions, or this file's own (applying twice).
DO $m606_drift$ BEGIN
  IF md5(pg_catalog.pg_get_functiondef('public.apply_order_stock_once(uuid,uuid,boolean)'::regprocedure))
       NOT IN ('5e3aa88eebf9227dac4d5d704e3c4524', '64e7e9aef593dd0107662315845c242c')
     OR md5(pg_catalog.pg_get_functiondef('public.cancel_stale_order_atomic(uuid)'::regprocedure))
       NOT IN ('747c5e087dbecb950a6171cc3f68747b', '427aef7b0998fea5476495bbdc79c164')
     OR md5(pg_catalog.pg_get_functiondef('public.cancel_order_immediate(uuid,text)'::regprocedure))
       NOT IN ('2252c7e4b87aef3707756e4803078eea', '66733dba31e3b894e7a61589ac718550')
     OR md5(pg_catalog.pg_get_functiondef('public.update_order_tracking(uuid,uuid,uuid,text,text,boolean)'::regprocedure))
       NOT IN ('60dc74b10ef3ed354c35b6261415f22d', '578c1ca16cc2661ecf8ef2d375cca98a') THEN
    RAISE EXCEPTION 'M606 source drift: a restated function is not the definition this file was written against';
  END IF;
END $m606_drift$;

-- §1 PS1: order fields ──────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS payment_due text;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS door_methods text[];
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS shop_accepted_at timestamptz;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS shop_accepted_by uuid;

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_payment_due_606;
ALTER TABLE public.orders ADD CONSTRAINT orders_payment_due_606 CHECK (
  (payment_due IS NULL AND door_methods IS NULL AND shop_accepted_at IS NULL AND shop_accepted_by IS NULL)
  OR (payment_due IS NOT NULL AND payment_due IN ('on_delivery', 'at_pickup')
      AND door_methods IS NOT NULL
      AND pg_catalog.cardinality(door_methods) BETWEEN 1 AND 2
      AND door_methods <@ ARRAY['link', 'cash']::text[]
      AND pg_catalog.array_position(door_methods, NULL) IS NULL
      AND (shop_accepted_by IS NULL OR shop_accepted_at IS NOT NULL)));

-- Fields guard. SECURITY INVOKER on purpose: inside definer functions current_user is the function owner, so
-- only browser (authenticated) and anon sessions are refused the writes the server may make.
CREATE OR REPLACE FUNCTION private.orders_pod_fields_guard_606()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_browser boolean := current_user IN ('authenticated', 'anon');
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF v_browser AND (NEW.payment_due IS NOT NULL OR NEW.door_methods IS NOT NULL
                      OR NEW.shop_accepted_at IS NOT NULL OR NEW.shop_accepted_by IS NOT NULL) THEN
      RAISE EXCEPTION 'Pay-on-delivery fields are set by Waaiio only' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.payment_due IS DISTINCT FROM OLD.payment_due OR NEW.door_methods IS DISTINCT FROM OLD.door_methods THEN
    RAISE EXCEPTION 'An order keeps the payment method chosen at checkout' USING ERRCODE = '42501';
  END IF;
  IF NEW.shop_accepted_at IS DISTINCT FROM OLD.shop_accepted_at OR NEW.shop_accepted_by IS DISTINCT FROM OLD.shop_accepted_by THEN
    IF v_browser THEN
      RAISE EXCEPTION 'Pay-on-delivery fields are set by Waaiio only' USING ERRCODE = '42501';
    END IF;
    IF OLD.shop_accepted_at IS NOT NULL THEN
      RAISE EXCEPTION 'An accepted order stays accepted' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.orders_pod_fields_guard_606() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS orders_pod_fields_guard_606 ON public.orders;
CREATE TRIGGER orders_pod_fields_guard_606
  BEFORE INSERT OR UPDATE OF payment_due, door_methods, shop_accepted_at, shop_accepted_by ON public.orders
  FOR EACH ROW EXECUTE FUNCTION private.orders_pod_fields_guard_606();

-- §2 PS4 item 4: status guard ───────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS private.pod_status_marks (
  txid       bigint      NOT NULL,
  order_id   uuid        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (txid, order_id)
);
REVOKE ALL ON private.pod_status_marks FROM PUBLIC, anon, authenticated, service_role;

-- Called only from the definer functions in §3 (and later stages' dispatch and cash functions). No role
-- may execute it: those functions run as their owner.
CREATE OR REPLACE FUNCTION private.pod_allow_status_change_606(p_order_id uuid)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
  DELETE FROM private.pod_status_marks WHERE created_at < pg_catalog.clock_timestamp() - interval '10 minutes';
  INSERT INTO private.pod_status_marks (txid, order_id) VALUES (pg_catalog.txid_current(), p_order_id)
  ON CONFLICT DO NOTHING;
$$;
REVOKE ALL ON FUNCTION private.pod_allow_status_change_606(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- SECURITY DEFINER: it reads private.pod_status_marks, which no app role can read. It refuses for every
-- caller, service_role included; it never writes.
CREATE OR REPLACE FUNCTION private.orders_pod_status_guard_606()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.payment_due IS NOT NULL AND OLD.status::text = 'pending' AND NEW.status IS DISTINCT FROM OLD.status
     AND NOT EXISTS (SELECT 1 FROM private.pod_status_marks m
                      WHERE m.txid = pg_catalog.txid_current() AND m.order_id = OLD.id) THEN
    RAISE EXCEPTION 'pod_status_locked: an unpaid pay-on-delivery order changes status only through its delivery actions'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.orders_pod_status_guard_606() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS orders_pod_status_guard_606 ON public.orders;
CREATE TRIGGER orders_pod_status_guard_606 BEFORE UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION private.orders_pod_status_guard_606();

-- §3 Restated functions (DB-002) ────────────────────────────────────────────────────────────────────────────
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


CREATE OR REPLACE FUNCTION public.update_order_tracking(
  p_order_id UUID,
  p_business_id UUID,
  p_user_id UUID,
  p_carrier TEXT,
  p_tracking_number TEXT,
  p_notify_customer BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order RECORD;
  v_old_carrier TEXT;
  v_old_tracking TEXT;
  v_new_revision INTEGER;
  v_notification_id UUID;
  v_pending_notification_id UUID;
BEGIN
  -- Lock order row for atomic mutation
  SELECT id, business_id, status, shipping_carrier, tracking_number,
         tracking_revision, shipped_at, payment_due
    INTO v_order
    FROM public.orders
   WHERE id = p_order_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'order_not_found');
  END IF;

  -- Tenant isolation
  IF v_order.business_id != p_business_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'access_denied');
  END IF;

  -- M606 (pay on delivery, PS4): adding tracking would mark an unpaid order shipped.
  IF v_order.payment_due IS NOT NULL AND v_order.status::text = 'pending' THEN
    RETURN jsonb_build_object('success', false, 'error', 'payment_due_unpaid');
  END IF;

  -- Reject invalid statuses
  IF v_order.status::text IN ('draft', 'cancelled') THEN
    RETURN jsonb_build_object('success', false, 'error', 'invalid_order_status',
                              'detail', 'Cannot update tracking for ' || v_order.status::text || ' orders');
  END IF;

  v_old_carrier := v_order.shipping_carrier;
  v_old_tracking := v_order.tracking_number;

  -- Detect no-op (carrier + tracking unchanged)
  IF COALESCE(v_old_carrier, '') = COALESCE(p_carrier, '')
     AND COALESCE(v_old_tracking, '') = COALESCE(p_tracking_number, '') THEN

    -- No-op, but check if there's a pending notification for current revision
    -- that should be surfaced when p_notify_customer is true
    IF p_notify_customer THEN
      SELECT id INTO v_pending_notification_id
        FROM public.order_tracking_notifications
       WHERE order_id = p_order_id
         AND revision = v_order.tracking_revision
         AND status = 'pending'
       LIMIT 1;

      IF v_pending_notification_id IS NOT NULL THEN
        RETURN jsonb_build_object(
          'success', true,
          'no_op', true,
          'pending_notification', true,
          'notification_id', v_pending_notification_id,
          'revision', v_order.tracking_revision
        );
      END IF;
    END IF;

    RETURN jsonb_build_object('success', true, 'no_op', true, 'revision', v_order.tracking_revision);
  END IF;

  -- Material change: increment revision
  v_new_revision := v_order.tracking_revision + 1;

  -- Update order: tracking fields + revision + status → 'shipped' if not already
  UPDATE public.orders
     SET shipping_carrier   = p_carrier,
         tracking_number    = p_tracking_number,
         tracking_revision  = v_new_revision,
         status             = CASE WHEN status::text NOT IN ('shipped', 'delivered')
                              THEN 'shipped'::public.order_status
                              ELSE status END,
         shipped_at         = CASE WHEN shipped_at IS NULL THEN now()
                              ELSE shipped_at END,
         updated_at         = now()
   WHERE id = p_order_id;

  -- Audit log entry
  INSERT INTO public.audit_log (business_id, user_id, action, entity_type, entity_id, changes)
  VALUES (
    p_business_id,
    p_user_id,
    'tracking_updated',
    'order',
    p_order_id::text,
    jsonb_build_object(
      'old', jsonb_build_object('carrier', v_old_carrier, 'tracking_number', v_old_tracking),
      'new', jsonb_build_object('carrier', p_carrier, 'tracking_number', p_tracking_number),
      'revision', v_new_revision
    )
  );

  -- If notify_customer requested, create notification intent
  IF p_notify_customer THEN
    INSERT INTO public.order_tracking_notifications (order_id, business_id, revision, status)
    VALUES (p_order_id, p_business_id, v_new_revision, 'pending')
    RETURNING id INTO v_notification_id;

    RETURN jsonb_build_object(
      'success', true,
      'no_op', false,
      'revision', v_new_revision,
      'notification_id', v_notification_id,
      'shipped_at', COALESCE(v_order.shipped_at, now())
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'no_op', false,
    'revision', v_new_revision,
    'shipped_at', COALESCE(v_order.shipped_at, now())
  );
END;
$$;


-- ACLs restated as today: service_role only.
REVOKE ALL ON FUNCTION public.apply_order_stock_once(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_order_stock_once(uuid, uuid, boolean) TO service_role;
REVOKE ALL ON FUNCTION public.cancel_stale_order_atomic(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_stale_order_atomic(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.cancel_order_immediate(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_order_immediate(uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.update_order_tracking(uuid, uuid, uuid, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_order_tracking(uuid, uuid, uuid, text, text, boolean) TO service_role;

-- §4 Self-check ─────────────────────────────────────────────────────────────────────────────────────────────
DO $m606_verify$
DECLARE
  v_sig text;
  v_role text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY['public.apply_order_stock_once(uuid,uuid,boolean)', 'public.cancel_stale_order_atomic(uuid)',
      'public.cancel_order_immediate(uuid,text)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE oid = v_sig::regprocedure AND prosecdef AND proconfig = ARRAY['search_path=public']) THEN
      RAISE EXCEPTION 'M606 verify: % attributes', v_sig;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE oid = 'public.update_order_tracking(uuid,uuid,uuid,text,text,boolean)'::regprocedure
                   AND prosecdef AND proconfig = ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'M606 verify: update_order_tracking attributes';
  END IF;
  FOREACH v_sig IN ARRAY ARRAY['public.apply_order_stock_once(uuid,uuid,boolean)', 'public.cancel_stale_order_atomic(uuid)',
      'public.cancel_order_immediate(uuid,text)', 'public.update_order_tracking(uuid,uuid,uuid,text,text,boolean)'] LOOP
    IF NOT pg_catalog.has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR pg_catalog.has_function_privilege('anon', v_sig, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR pg_catalog.strpos(pg_catalog.pg_get_functiondef(v_sig::regprocedure), 'M606') = 0 THEN
      RAISE EXCEPTION 'M606 verify: % grants or body', v_sig;
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY['private.pod_allow_status_change_606(uuid)', 'private.orders_pod_status_guard_606()',
      'private.orders_pod_fields_guard_606()'] LOOP
    FOREACH v_role IN ARRAY ARRAY['service_role', 'authenticated', 'anon'] LOOP
      IF pg_catalog.has_function_privilege(v_role, v_sig, 'EXECUTE') THEN
        RAISE EXCEPTION 'M606 verify: % may execute %', v_role, v_sig;
      END IF;
    END LOOP;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE oid = 'private.orders_pod_status_guard_606()'::regprocedure AND prosecdef AND proconfig = ARRAY['search_path=""'])
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE oid = 'private.orders_pod_fields_guard_606()'::regprocedure AND NOT prosecdef AND proconfig = ARRAY['search_path=""'])
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE oid = 'private.pod_allow_status_change_606(uuid)'::regprocedure AND NOT prosecdef AND proconfig = ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'M606 verify: guard attributes';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['service_role', 'authenticated', 'anon'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'private.pod_status_marks', 'SELECT')
       OR pg_catalog.has_table_privilege(v_role, 'private.pod_status_marks', 'INSERT') THEN
      RAISE EXCEPTION 'M606 verify: % can touch the marks', v_role;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.orders'::regclass AND tgenabled = 'O'
        AND tgname IN ('orders_pod_fields_guard_606', 'orders_pod_status_guard_606')) <> 2 THEN
    RAISE EXCEPTION 'M606 verify: triggers';
  END IF;
END $m606_verify$;

COMMIT;
