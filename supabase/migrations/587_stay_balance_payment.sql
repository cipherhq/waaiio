-- 587: a stay may take a later payment from a Waaiio balance link.
--
-- Owner decision 2026-12-04: a second payment on a stay is accepted only when it
-- came from a Waaiio balance link (the manual "Request balance" or the
-- automatic reminder the day before), and never above the amount still owed.
-- Anything else, such as an accidental second deposit, stays refused as
-- payment_conflict.
--
-- The app marks balance-link payments with payments.metadata.balance_request =
-- true when it creates the checkout (server-side only). "Still owed" uses the
-- same rule as the app's balance (#381, lib/payments/entity-balance.ts): the
-- stay's total less every other successful payment on the stay, net of its
-- recorded refunds. The stay's first payment stays its canonical payment_id;
-- a balance payment does not replace it.
--
-- A balance-link payment is accepted in the same states as a later booking
-- payment (#381, processSuccessfulPayment): any status but cancelled (refused
-- above) and no_show; a pending stay is confirmed, as a pending booking is.
--
-- Unchanged: signature, SECURITY DEFINER, search_path (public), owner and
-- grants (service_role only), and every branch for a payment that is not from
-- a balance link: pending -> confirmed, replay of the same payment, repair of
-- a paid state, cancelled, mismatch, payment_conflict.

CREATE OR REPLACE FUNCTION public.confirm_reservation_payment_atomic(p_reservation_id uuid, p_payment_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_reservation RECORD;
  v_payment RECORD;
  v_is_balance boolean;
  v_other_paid numeric;
BEGIN
  -- Lock reservation
  SELECT id, status, deposit_status, payment_id, total_amount
  INTO v_reservation FROM reservations WHERE id = p_reservation_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('confirmed', false, 'reason', 'reservation_not_found');
  END IF;

  -- Validate payment exists and is successful
  SELECT id, status, reservation_id, amount, metadata
  INTO v_payment FROM payments WHERE id = p_payment_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('confirmed', false, 'reason', 'payment_not_found');
  END IF;

  IF v_payment.status != 'success' THEN
    RETURN jsonb_build_object('confirmed', false, 'reason', 'payment_not_successful');
  END IF;

  -- Validate payment.reservation_id matches
  IF v_payment.reservation_id IS NULL OR v_payment.reservation_id != p_reservation_id THEN
    RETURN jsonb_build_object('confirmed', false, 'reason', 'reservation_mismatch');
  END IF;

  -- Reject cancelled state
  IF v_reservation.status = 'cancelled' THEN
    RETURN jsonb_build_object('confirmed', false, 'reason', 'reservation_cancelled');
  END IF;

  -- M587: a balance-link payment is never accepted above the amount still owed.
  v_is_balance := COALESCE(v_payment.metadata->>'balance_request', '') = 'true';
  IF v_is_balance THEN
    SELECT COALESCE(SUM(GREATEST(0, p.amount - COALESCE(p.refund_amount, 0))), 0)
      INTO v_other_paid
      FROM payments p
     WHERE p.reservation_id = p_reservation_id AND p.status = 'success' AND p.id <> p_payment_id;
    IF v_payment.amount > COALESCE(v_reservation.total_amount, 0) - v_other_paid THEN
      RETURN jsonb_build_object('confirmed', false, 'reason', 'balance_exceeds_amount_owed');
    END IF;
  END IF;

  -- Payment link logic: NULL -> bind, same -> idempotent, different -> conflict,
  -- except (M587) a balance-link payment within the amount owed (checked above),
  -- unless the stay is a no-show.
  IF v_reservation.payment_id IS NOT NULL AND v_reservation.payment_id != p_payment_id THEN
    IF v_is_balance AND v_reservation.status <> 'no_show' THEN
      UPDATE reservations
      SET deposit_status = 'paid',
          status = CASE WHEN status = 'pending' THEN 'confirmed'::reservation_status ELSE status END,
          confirmed_at = CASE WHEN status = 'pending' THEN COALESCE(confirmed_at, NOW()) ELSE confirmed_at END,
          updated_at = NOW()
      WHERE id = p_reservation_id;

      RETURN jsonb_build_object('confirmed', true, 'reason', 'balance_payment',
        'was_pending', false,
        'was_null_link', false);
    END IF;
    RETURN jsonb_build_object('confirmed', false, 'reason', 'payment_conflict');
  END IF;

  -- Track initial state
  IF v_reservation.status = 'pending' THEN
    -- pending -> confirmed + paid + payment_id + confirmed_at
    UPDATE reservations
    SET status = 'confirmed',
        deposit_status = 'paid',
        payment_id = p_payment_id,
        confirmed_at = NOW(),
        updated_at = NOW()
    WHERE id = p_reservation_id;

    RETURN jsonb_build_object('confirmed', true, 'reason', 'pending_to_confirmed',
      'was_pending', true,
      'was_null_link', v_reservation.payment_id IS NULL);
  END IF;

  -- confirmed/in_progress/completed + NULL/same payment -> repair paid state + link
  -- (M587: any other status but no_show for a balance-link payment, as for bookings)
  IF v_reservation.status IN ('confirmed', 'in_progress', 'completed')
     OR (v_is_balance AND v_reservation.status <> 'no_show') THEN
    UPDATE reservations
    SET deposit_status = 'paid',
        payment_id = COALESCE(v_reservation.payment_id, p_payment_id),
        updated_at = NOW()
    WHERE id = p_reservation_id;

    RETURN jsonb_build_object('confirmed', true, 'reason', 'repair_paid_state',
      'was_pending', false,
      'was_null_link', v_reservation.payment_id IS NULL);
  END IF;

  -- Unexpected status (e.g., no_show) — fail closed
  RETURN jsonb_build_object('confirmed', false, 'reason', 'unexpected_status',
    'status', v_reservation.status);
END;
$function$;

DO $m587_verify$
DECLARE
  v_fn regprocedure := 'public.confirm_reservation_payment_atomic(uuid,uuid)'::regprocedure;
  v_bad text;
BEGIN
  IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_fn) THEN
    RAISE EXCEPTION 'M587 verify: confirm_reservation_payment_atomic is not SECURITY DEFINER';
  END IF;
  IF (SELECT p.proconfig FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM ARRAY['search_path=public'] THEN
    RAISE EXCEPTION 'M587 verify: confirm_reservation_payment_atomic search_path changed: %',
      (SELECT p.proconfig FROM pg_proc p WHERE p.oid = v_fn);
  END IF;
  -- EXECUTE stays with service_role (and the owner) only.
  SELECT string_agg(COALESCE(pg_get_userbyid(a.grantee), 'PUBLIC'), ', ') INTO v_bad
    FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
   WHERE p.oid = v_fn AND a.privilege_type = 'EXECUTE'
     AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) NOT IN ('service_role', pg_get_userbyid(p.proowner)));
  IF v_bad IS NOT NULL OR (SELECT p.proacl FROM pg_proc p WHERE p.oid = v_fn) IS NULL THEN
    RAISE EXCEPTION 'M587 verify: confirm_reservation_payment_atomic EXECUTE grants changed: %', COALESCE(v_bad, 'default (PUBLIC)');
  END IF;
  RAISE NOTICE 'M587: stay balance payments accepted from balance links up to the amount owed';
END $m587_verify$;
