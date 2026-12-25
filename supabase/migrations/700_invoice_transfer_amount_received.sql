-- Migration 700: an invoice paid by bank transfer shows the money received
--
-- confirm_nonorder_transfer_atomic marked the invoice paid but never counted the
-- payment, so invoices.amount_paid stayed at 0 (or at the part already paid online).
-- Financials then counted nothing for that invoice.
--
-- This re-declares the function (last declared by M694) with one addition of five
-- lines: after the invoice is marked paid, it calls public.apply_invoice_payment, the
-- step every online invoice payment already uses. That step keeps one row per payment
-- in invoice_payment_applications and sets amount_paid from those rows, so adding to
-- the column directly would be undone by the next online payment. If the payment is
-- not counted, the whole confirmation is rolled back and the transfer stays pending.
-- The call comes after the existing UPDATE because the step also marks the invoice paid.
--
-- The payment row, the 0% fee row and everything else stay as they were. Invoices
-- confirmed before this migration are not changed.
-- Rollback: docs/ops/700-invoice-transfer-amount-received-rollback.sql

-- Drift guard: replace only the exact M694 definition.
DO $$ BEGIN
  IF md5(pg_get_functiondef('public.confirm_nonorder_transfer_atomic(uuid,uuid,uuid,boolean)'::regprocedure))
     IS DISTINCT FROM '882cc64310addc5340514f4a247ebf6b' THEN
    RAISE EXCEPTION 'M700 confirm_nonorder_transfer_atomic source drift';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.confirm_nonorder_transfer_atomic(p_transfer_id uuid, p_business_id uuid, p_confirmed_by uuid, p_approve_fulfillment boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_transfer RECORD;
  v_now TIMESTAMPTZ := NOW();
  v_payment_id UUID;
  v_entity_count INTEGER := 0;
  v_entity_type TEXT := 'none';
  v_rows INTEGER;
  v_payment_amount NUMERIC;
  v_tax_source jsonb;
  v_donor_phone text;
  v_intent jsonb;
  v_apply jsonb;
BEGIN
  PERFORM accounting_private.accounting_business_lock(p_business_id);
  -- 1. Lock + validate transfer
  SELECT * INTO v_transfer FROM pending_transfers
  WHERE id = p_transfer_id FOR UPDATE;

  IF NOT FOUND THEN RETURN '{"confirmed":false,"reason":"not_found"}'::jsonb; END IF;
  IF v_transfer.status != 'pending' THEN
    RETURN jsonb_build_object('confirmed', false, 'reason', 'status_' || v_transfer.status);
  END IF;
  IF v_transfer.business_id != p_business_id THEN
    RETURN '{"confirmed":false,"reason":"business_mismatch"}'::jsonb;
  END IF;

  -- 2. Fail-closed: reject non-representable fractional amounts
  v_tax_source:=private.tax_980_source(to_jsonb(v_transfer)||jsonb_build_object('business_id',p_business_id),true);
  IF v_tax_source IS NULL AND v_transfer.expected_amount % 100 != 0 THEN
    RETURN '{"confirmed":false,"reason":"fractional_amount_unsupported"}'::jsonb;
  END IF;
  v_payment_amount := v_transfer.expected_amount / 100.0;

  -- 3. Exactly one linked entity (or standalone payment)
  IF v_transfer.booking_id IS NOT NULL THEN v_entity_count := v_entity_count + 1; v_entity_type := 'booking'; END IF;
  IF v_transfer.invoice_id IS NOT NULL THEN v_entity_count := v_entity_count + 1; v_entity_type := 'invoice'; END IF;
  IF v_transfer.reservation_id IS NOT NULL THEN v_entity_count := v_entity_count + 1; v_entity_type := 'reservation'; END IF;
  IF v_transfer.campaign_id IS NOT NULL THEN v_entity_count := v_entity_count + 1; v_entity_type := 'campaign'; END IF;
  IF v_entity_count > 1 THEN
    RETURN '{"confirmed":false,"reason":"multi_entity_transfer"}'::jsonb;
  END IF;

  -- 4. Validate linked entity: tenant + acceptable state
  IF v_entity_type = 'booking' THEN
    IF NOT EXISTS (SELECT 1 FROM bookings WHERE id = v_transfer.booking_id
        AND business_id = p_business_id AND status = 'pending') THEN
      RETURN '{"confirmed":false,"reason":"booking_not_pending_or_mismatch"}'::jsonb;
    END IF;
  ELSIF v_entity_type = 'reservation' THEN
    IF NOT EXISTS (SELECT 1 FROM reservations WHERE id = v_transfer.reservation_id
        AND business_id = p_business_id AND status = 'pending') THEN
      RETURN '{"confirmed":false,"reason":"reservation_not_pending_or_mismatch"}'::jsonb;
    END IF;
  ELSIF v_entity_type = 'invoice' THEN
    IF NOT EXISTS (SELECT 1 FROM invoices WHERE id = v_transfer.invoice_id
        AND business_id = p_business_id AND status IN ('sent', 'viewed', 'overdue')) THEN
      RETURN '{"confirmed":false,"reason":"invoice_not_payable_or_mismatch"}'::jsonb;
    END IF;
  ELSIF v_entity_type = 'campaign' THEN
    -- M589: the campaign must belong to the confirming business.
    IF NOT EXISTS (SELECT 1 FROM campaigns WHERE id = v_transfer.campaign_id
        AND business_id = p_business_id) THEN
      RETURN '{"confirmed":false,"reason":"campaign_mismatch"}'::jsonb;
    END IF;
    -- M589: a transfer offered beside an online checkout closes once that online
    -- payment succeeds for the SAME donor (Owner 2026-12-06), so the donation is
    -- never counted twice. A transfer with a receipt is never closed: it stays
    -- open so the shop sees the double payment, as for bookings (Owner 2026-12-06,
    -- "Same as bookings"; bookings Option A 2026-11-12).
    IF v_transfer.metadata ? 'online_payment_reference'
       AND NOT (COALESCE(v_transfer.proof_protected, false)
                OR v_transfer.proof_submitted_at IS NOT NULL
                OR v_transfer.proof_image_url IS NOT NULL
                OR v_transfer.proof_text IS NOT NULL)
       AND EXISTS (
        SELECT 1 FROM payments p
        JOIN campaign_donations d ON d.payment_id = p.id
        WHERE p.gateway_reference = v_transfer.metadata->>'online_payment_reference'
          AND p.business_id = p_business_id AND p.campaign_id = v_transfer.campaign_id
          AND p.status = 'success'
          AND d.donor_phone = CASE WHEN v_transfer.customer_phone LIKE '+%'
            THEN v_transfer.customer_phone ELSE '+' || v_transfer.customer_phone END) THEN
      UPDATE pending_transfers SET status = 'cancelled', rejected_reason = 'paid_online', updated_at = v_now
      WHERE id = p_transfer_id AND status = 'pending';
      RETURN '{"confirmed":false,"reason":"paid_online"}'::jsonb;
    END IF;
  END IF;

  -- 5. Confirm transfer
  UPDATE pending_transfers SET status = 'confirmed',
    confirmed_by = p_confirmed_by, confirmed_at = v_now
  WHERE id = p_transfer_id AND status = 'pending';

  -- 6. Create payment (major units, M394 provenance conventions)
  -- #736 Finding 5: Set finalization_completed_at to prevent recovery cron
  -- from selecting non-order direct payments for order-only reconciliation.
  IF v_tax_source IS NOT NULL THEN
    v_payment_id:=private.record_direct_tax_payment_980(jsonb_build_object(
      'business_id',p_business_id,'booking_id',v_transfer.booking_id,'invoice_id',v_transfer.invoice_id,
      'amount',v_payment_amount,'currency',COALESCE(v_transfer.currency,'NGN'),
      'gateway','direct','payment_method','bank_transfer','gateway_reference','transfer:'||v_transfer.reference_code,
      'finalization_completed_at',v_now,
      'metadata',jsonb_build_object('pending_transfer_id',p_transfer_id,'confirmed_by',p_confirmed_by,
        'customer_phone',v_transfer.customer_phone,'customer_name',v_transfer.customer_name,'_direct_transfer',true)));
  ELSE
  INSERT INTO payments (
    business_id, amount, currency, status, payment_method, gateway,
    gateway_reference, gateway_status, paid_at,
    booking_id, invoice_id, reservation_id, campaign_id,
    payment_authority_version, gateway_fee, fee_policy_version,
    finalization_completed_at,
    metadata
  ) VALUES (
    p_business_id, v_payment_amount,
    COALESCE(v_transfer.currency, 'NGN'),
    'success', 'bank_transfer', 'direct',
    'transfer:' || v_transfer.reference_code, 'merchant_confirmed', v_now,
    v_transfer.booking_id, v_transfer.invoice_id,
    v_transfer.reservation_id, v_transfer.campaign_id,
    1, 0, 0,
    v_now,  -- finalization_completed_at: inline-finalized, exclude from recovery cron
    jsonb_build_object(
      'pending_transfer_id', p_transfer_id,
      'confirmed_by', p_confirmed_by,
      'customer_phone', v_transfer.customer_phone,
      'customer_name', v_transfer.customer_name,
      '_direct_transfer', true
    )
  ) RETURNING id INTO v_payment_id;
  END IF;

  -- 7. Zero-fee platform record (major units for transaction_amount)
  INSERT INTO platform_fees (
    business_id, payment_id,
    booking_id, invoice_id,
    transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee,
    tier, is_direct_transfer
  ) VALUES (
    p_business_id, v_payment_id,
    v_transfer.booking_id, v_transfer.invoice_id,
    v_payment_amount, 0, 0, 0, 0,
    (SELECT COALESCE(subscription_tier, 'free') FROM businesses WHERE id = p_business_id),
    true
  );

  -- 8. Entity effects
  IF v_entity_type = 'booking' THEN
    IF p_approve_fulfillment THEN
      UPDATE bookings SET deposit_status = 'paid', status = 'confirmed',
        confirmed_at = v_now, payment_id = v_payment_id
      WHERE id = v_transfer.booking_id AND status = 'pending';
    ELSE
      UPDATE bookings SET deposit_status = 'paid', payment_id = v_payment_id
      WHERE id = v_transfer.booking_id AND status = 'pending';
    END IF;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows < 1 THEN
      RAISE EXCEPTION 'booking_update_failed: booking % no longer pending', v_transfer.booking_id;
    END IF;

  ELSIF v_entity_type = 'reservation' THEN
    IF p_approve_fulfillment THEN
      UPDATE reservations SET status = 'confirmed', deposit_status = 'paid'
      WHERE id = v_transfer.reservation_id AND status = 'pending';
    ELSE
      UPDATE reservations SET deposit_status = 'paid'
      WHERE id = v_transfer.reservation_id AND status = 'pending';
    END IF;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows < 1 THEN
      RAISE EXCEPTION 'reservation_update_failed: reservation % no longer pending', v_transfer.reservation_id;
    END IF;

  ELSIF v_entity_type = 'invoice' THEN
    -- Invoice: payment IS completion (no separate approval needed)
    UPDATE invoices SET status = 'paid', paid_at = v_now
    WHERE id = v_transfer.invoice_id AND business_id = p_business_id
      AND status IN ('sent', 'viewed', 'overdue');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows < 1 THEN
      RAISE EXCEPTION 'invoice_update_failed: invoice % not payable', v_transfer.invoice_id;
    END IF;
    -- M700: count the money on the same once-only ledger as an online invoice payment.
    v_apply := public.apply_invoice_payment(v_transfer.invoice_id, v_payment_id);
    IF COALESCE((v_apply->>'applied')::boolean, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'invoice_payment_apply_failed: %', v_apply->>'reason';
    END IF;
  END IF;
  -- M589: a merchant-confirmed bank-transfer donation is recorded and counted
  -- toward the campaign at once (Owner 2026-12-06), on the same rails as a
  -- gateway donation: one campaign_donations row per payment, applied once.
  -- Any failure rolls back the whole confirmation.
  IF v_entity_type = 'campaign' THEN
    v_donor_phone := CASE WHEN v_transfer.customer_phone LIKE '+%'
      THEN v_transfer.customer_phone ELSE '+' || v_transfer.customer_phone END;
    v_intent := public.ensure_campaign_donation_intent_for_payment(
      v_payment_id, v_donor_phone, v_transfer.customer_name, v_transfer.reference_code);
    IF v_intent->>'donation_id' IS NULL
       OR NOT (COALESCE((v_intent->>'created')::boolean, false)
               OR COALESCE((v_intent->>'already_existed')::boolean, false)) THEN
      RAISE EXCEPTION 'campaign_donation_intent_failed: %', v_intent->>'reason';
    END IF;
    v_apply := public.apply_campaign_donation(v_transfer.campaign_id, v_payment_id);
    IF COALESCE((v_apply->>'applied')::boolean, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'campaign_donation_apply_failed: %', v_apply->>'reason';
    END IF;
  END IF;
  -- standalone: no entity update needed

  RETURN jsonb_build_object(
    'confirmed', true, 'payment_id', v_payment_id,
    'entity_type', v_entity_type, 'approved', p_approve_fulfillment,
    'amount_major', v_payment_amount
  );
END; $function$;

REVOKE ALL ON FUNCTION public.confirm_nonorder_transfer_atomic(uuid,uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.confirm_nonorder_transfer_atomic(uuid,uuid,uuid,boolean) TO service_role;

-- Verify final state.
DO $$ DECLARE
  sig constant text := 'public.confirm_nonorder_transfer_atomic(uuid,uuid,uuid,boolean)';
BEGIN
  IF md5(pg_get_functiondef(sig::regprocedure)) IS DISTINCT FROM 'fae8ba74784a2afa02aa18b887f31eca' THEN
    RAISE EXCEPTION 'M700 definition mismatch';
  END IF;
  IF NOT (SELECT prosecdef AND proconfig = ARRAY['search_path=public'] AND pg_get_userbyid(proowner) = 'postgres'
          FROM pg_proc WHERE oid = sig::regprocedure) THEN
    RAISE EXCEPTION 'M700 security attributes changed';
  END IF;
  IF NOT has_function_privilege('service_role', sig, 'EXECUTE')
     OR has_function_privilege('anon', sig, 'EXECUTE')
     OR has_function_privilege('authenticated', sig, 'EXECUTE') THEN
    RAISE EXCEPTION 'M700 ACL mismatch';
  END IF;
END $$;
