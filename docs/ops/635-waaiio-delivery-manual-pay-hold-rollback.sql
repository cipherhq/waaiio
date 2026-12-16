-- Rollback of M635 (Waaiio Delivery: manual rider payments follow-up — the payout hold, the earnings lock, the
-- case-insensitive bank reference). NOT a migration: copy into a new, reviewed migration with its own number, catalog
-- delta and Owner approval.
--
-- READ FIRST:
--   * Revert the app first (the route's real-date check is harmless to keep, but revert with the rest).
--   * Run this before any rollback of M631 or M624: their functions call private.wdmp_pending after M635.
--   * Never refused: the case-sensitive index it restores allows every row the case-insensitive one allowed.
--   * private.wdp_evaluate and private.wdp_due go back to M624's text, private.wdmp_record and private.wdmp_decide
--     to M631's, exactly (grants are kept by CREATE OR REPLACE); private.wdmp_pending and private.wdmp_lock_earnings
--     are dropped.
-- Proof: on a replay with M635, applying this file and then M635 again leaves the catalog of public and private equal;
-- the CI step "Waaiio Delivery manual pay hold (M635)" checks it.
BEGIN;

-- M624's text.
CREATE OR REPLACE FUNCTION private.wdp_evaluate(p_payout_id uuid, p_balance_minor bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  p public.rider_payouts%ROWTYPE; acc public.rider_payout_accounts%ROWTYPE;
  v_fee bigint; v_need bigint; v_available bigint; v_tz text; v_rank bigint; v_today bigint; v_no integer; v_attempt uuid;
  v_ref text; v_low boolean;
BEGIN
  IF NOT private.wdp_on() THEN RETURN '{"ok":false,"reason":"platform_off"}'::jsonb; END IF;
  PERFORM private.wdp_lock();
  SELECT * INTO p FROM public.rider_payouts WHERE id = p_payout_id FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  -- Only these come back on their own; a desk reason or the daily cap waits for an admin (wdp_admin), an open
  -- attempt for its result.
  IF NOT (p.status IN ('queued', 'waiting_float')
          OR (p.status = 'retry_wait' AND p.next_attempt_at <= now())
          OR (p.status = 'waiting_check' AND p.wait_reason IN ('two_person', 'no_account', 'bank_hold'))) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_due', 'status', p.status);
  END IF;
  UPDATE public.rider_payouts SET last_evaluated_at = now() WHERE id = p.id;
  -- Fail closed: a missing payout setting stops every send (a NULL would make the cap and limit checks pass).
  IF private.wdp_num('payout_platform_daily_cap_minor') IS NULL OR private.wdp_num('payout_max_transfer_minor') IS NULL
     OR private.wdp_num('payout_first_jobs_checked') IS NULL OR private.wdp_num('payout_daily_auto_cap_minor') IS NULL
     OR private.wdp_num('payout_transfer_fee_minor') IS NULL THEN
    RETURN '{"ok":false,"reason":"settings_missing"}'::jsonb;
  END IF;

  -- A negative correction of this earning (an adjustment or the desk's cancel_pay): never sent by this path again,
  -- whatever state it was in when the correction came; a person settles it.
  IF private.wdp_corrected_down(p.id) THEN
    PERFORM private.wdp_set(p.id, 'waiting_check', 'adjusted_down', 'wait', 'system', NULL, '{}'::jsonb);
    RETURN '{"ok":true,"parked":"adjusted_down"}'::jsonb;
  END IF;

  -- Two-person rule (M617 WD-F30): pay from a phone-confirmed job waits until a different admin clears the hold.
  IF EXISTS (SELECT 1 FROM public.waaiio_delivery_holds h WHERE h.earning_id = p.earning_id AND h.cleared_at IS NULL) THEN
    PERFORM private.wdp_set(p.id, 'waiting_check', 'two_person', 'wait', 'system', NULL, '{}'::jsonb);
    RETURN '{"ok":true,"parked":"two_person"}'::jsonb;
  END IF;
  IF p.currency <> 'NGN' THEN
    PERFORM private.wdp_set(p.id, 'waiting_check', 'currency', 'wait', 'system', NULL, '{}'::jsonb);
    RETURN '{"ok":true,"parked":"currency"}'::jsonb;
  END IF;
  -- G-PILOT: the server refuses any single transfer above the largest job pay. A person pays it, never this path.
  IF p.amount_minor > private.wdp_num('payout_max_transfer_minor') THEN
    PERFORM private.wdp_set(p.id, 'waiting_check', 'over_max', 'wait', 'system', NULL, '{}'::jsonb);
    RETURN '{"ok":true,"parked":"over_max"}'::jsonb;
  END IF;

  SELECT c.timezone INTO v_tz FROM public.rider_pool_members m JOIN public.delivery_cities c ON c.id = m.city_id
   WHERE m.rider_id = p.rider_id;
  v_tz := COALESCE(v_tz, 'Africa/Lagos');
  IF p.checked_by IS NULL THEN
    -- WD-F54 (2): a new rider's first jobs wait for a desk check.
    IF p.kind = 'job' THEN
      SELECT count(*) INTO v_rank FROM public.rider_payouts x
       WHERE x.rider_id = p.rider_id AND x.kind = 'job' AND (x.created_at, x.id) <= (p.created_at, p.id);
      IF v_rank <= private.wdp_num('payout_first_jobs_checked') THEN
        PERFORM private.wdp_set(p.id, 'waiting_check', 'first_jobs', 'wait', 'system', NULL, '{}'::jsonb);
        RETURN '{"ok":true,"parked":"first_jobs"}'::jsonb;
      END IF;
    END IF;
    -- WD-F54 (3): a rider's automatic payouts above the daily cap (city day) wait for a check.
    SELECT COALESCE(sum(a.amount_minor), 0) INTO v_today FROM public.rider_payout_attempts a
      JOIN public.rider_payouts x ON x.id = a.payout_id
     WHERE x.rider_id = p.rider_id AND x.checked_by IS NULL AND a.status IN ('sending', 'unknown', 'success')
       AND (a.sent_at AT TIME ZONE v_tz)::date = (now() AT TIME ZONE v_tz)::date;
    IF v_today + p.amount_minor > private.wdp_num('payout_daily_auto_cap_minor') THEN
      PERFORM private.wdp_set(p.id, 'waiting_check', 'rider_daily_cap', 'wait', 'system', NULL,
        jsonb_build_object('rider_today_minor', v_today));
      RETURN '{"ok":true,"parked":"rider_daily_cap"}'::jsonb;
    END IF;
  END IF;

  -- WD-F56 / AT-27: the account in force now; pay earned during the bank-change hold waits for the hold to end.
  UPDATE public.rider_payout_accounts SET status = 'active'
   WHERE rider_id = p.rider_id AND status = 'on_hold' AND hold_until <= now();
  SELECT * INTO acc FROM public.rider_payout_accounts WHERE rider_id = p.rider_id AND status IN ('active', 'on_hold');
  IF NOT FOUND THEN
    PERFORM private.wdp_set(p.id, 'waiting_check', 'no_account', 'wait', 'system', NULL, '{}'::jsonb);
    RETURN '{"ok":true,"parked":"no_account"}'::jsonb;
  END IF;
  IF acc.status = 'on_hold' THEN
    PERFORM private.wdp_set(p.id, 'waiting_check', 'bank_hold', 'wait', 'system', NULL,
      jsonb_build_object('hold_until', acc.hold_until));
    RETURN '{"ok":true,"parked":"bank_hold"}'::jsonb;
  END IF;

  -- Owner 2026-12-14 (Q1 = B): all rider payouts together stop at the daily cap (amounts sent, not fees; Lagos day;
  -- a failed or reversed transfer gives its amount back). Past it, a payout waits until a second admin releases it.
  v_today := private.wdp_platform_today();
  IF p.cap_released_by IS NULL AND v_today + p.amount_minor > private.wdp_num('payout_platform_daily_cap_minor') THEN
    PERFORM private.wdp_set(p.id, 'waiting_cap', 'platform_daily_cap', 'wait', 'system', NULL,
      jsonb_build_object('platform_today_minor', v_today));
    RETURN '{"ok":true,"parked":"platform_daily_cap"}'::jsonb;
  END IF;

  -- WD-M12 (iv): the float ledger must cover amount + fee, and the account's balance must not be below the ledger.
  v_fee := private.wdp_num('payout_transfer_fee_minor');
  v_need := p.amount_minor + v_fee;
  v_available := private.wdp_float_available();
  IF v_available < v_need THEN
    PERFORM private.wdp_set(p.id, 'waiting_float', 'float_short', 'wait', 'system', NULL,
      jsonb_build_object('available_minor', v_available, 'need_minor', v_need));
    RETURN '{"ok":true,"parked":"float_short"}'::jsonb;
  END IF;
  IF p_balance_minor IS NULL THEN
    -- Fail closed: no balance reading, nothing is sent (the payout stays where it is).
    RETURN '{"ok":false,"reason":"balance_unknown"}'::jsonb;
  END IF;
  IF p_balance_minor < v_available THEN
    PERFORM private.wdp_set(p.id, 'waiting_float', 'balance_short', 'wait', 'system', NULL,
      jsonb_build_object('available_minor', v_available, 'balance_minor', p_balance_minor));
    RETURN '{"ok":true,"parked":"balance_short"}'::jsonb;
  END IF;

  -- Reserve and open one attempt (a new reference every time; the unique index refuses a second open one).
  SELECT COALESCE(max(attempt_no), 0) + 1 INTO v_no FROM public.rider_payout_attempts WHERE payout_id = p.id;
  v_ref := 'rdrpay_' || p.id::text || '_' || v_no::text;
  INSERT INTO public.rider_payout_attempts (payout_id, attempt_no, reference, amount_minor, fee_minor, payout_account_id, recipient_code)
  VALUES (p.id, v_no, v_ref, p.amount_minor, v_fee, acc.id, acc.recipient_code) RETURNING id INTO v_attempt;
  INSERT INTO public.delivery_float_ledger (kind, amount_minor, attempt_id) VALUES ('reserve', -v_need, v_attempt);
  PERFORM private.wdp_set(p.id, 'sending', NULL, 'send', 'system', NULL,
    jsonb_build_object('attempt_no', v_no, 'reference', v_ref, 'fee_minor', v_fee));
  v_low := v_available - v_need < private.wdp_num('float_low_water_minor');
  RETURN jsonb_build_object('ok', true, 'send', jsonb_build_object('attempt_id', v_attempt, 'reference', v_ref,
    'amount_minor', p.amount_minor, 'recipient_code', acc.recipient_code, 'payout_id', p.id), 'float_low', v_low);
END;
$$;
CREATE OR REPLACE FUNCTION private.wdp_due(p_limit integer) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p.id FROM public.rider_payouts p
   WHERE private.wdp_on()
     AND (p.status = 'queued'
          OR (p.status = 'retry_wait' AND p.next_attempt_at <= now())
          OR (p.status = 'waiting_float' AND p.wait_reason = 'float_short'
              AND private.wdp_float_available() >= p.amount_minor + private.wdp_num('payout_transfer_fee_minor'))
          OR (p.status = 'waiting_float' AND p.wait_reason = 'balance_short'
              AND (p.last_evaluated_at IS NULL OR p.last_evaluated_at <= now() - interval '5 minutes'))
          OR (p.status = 'waiting_check' AND p.wait_reason = 'two_person'
              AND NOT EXISTS (SELECT 1 FROM public.waaiio_delivery_holds h WHERE h.earning_id = p.earning_id AND h.cleared_at IS NULL))
          OR (p.status = 'waiting_check' AND p.wait_reason = 'no_account'
              AND EXISTS (SELECT 1 FROM public.rider_payout_accounts c WHERE c.rider_id = p.rider_id AND c.status IN ('active', 'on_hold')))
          OR (p.status = 'waiting_check' AND p.wait_reason = 'bank_hold'
              AND EXISTS (SELECT 1 FROM public.rider_payout_accounts c WHERE c.rider_id = p.rider_id
                            AND (c.status = 'active' OR (c.status = 'on_hold' AND c.hold_until <= now())))))
   ORDER BY p.earned_at, p.id LIMIT p_limit
$$;
-- M631's text.
CREATE OR REPLACE FUNCTION private.wdmp_decide(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_payment_id uuid,
  p_action text, p_note text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  m public.rider_manual_payments%ROWTYPE; o public.rider_manual_payments%ROWTYPE; v_note text := pg_catalog.btrim(COALESCE(p_note, ''));
  r record; v_ids uuid[]; v_closed uuid[] := '{}'::uuid[]; v_reopened uuid[] := '{}'::uuid[]; v_payout uuid; v_over bigint;
BEGIN
  IF p_admin_id IS NULL OR p_payment_id IS NULL OR p_action NOT IN ('confirm', 'cancel') THEN
    RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
  END IF;
  IF (p_action = 'cancel' AND length(v_note) NOT BETWEEN 3 AND 300) THEN RETURN '{"ok":false,"reason":"note_required"}'::jsonb; END IF;
  IF (v_note <> '' AND length(v_note) NOT BETWEEN 3 AND 300) THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  -- The step-up is bound to the extra amount the staff member was shown (frozen on the row, so reading it first is safe).
  SELECT x.over_minor INTO v_over FROM public.rider_manual_payments x WHERE x.id = p_payment_id;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_desk_action', p_payment_id::text,
    '{"action":' || to_json('manual_pay_' || p_action)::text || ',"note":' || to_json(v_note)::text
    || ',"over_minor":' || COALESCE(v_over, 0)::text || ',"payment_id":' || to_json(p_payment_id::text)::text || '}');
  PERFORM private.wdp_lock();
  SELECT * INTO m FROM public.rider_manual_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  IF m.status <> 'awaiting_confirmation' THEN RETURN jsonb_build_object('ok', false, 'reason', 'already_decided', 'status', m.status); END IF;

  IF p_action = 'cancel' THEN
    UPDATE public.rider_manual_payments SET status = 'cancelled', decided_by = p_admin_id, decided_at = now(), decide_note = v_note,
      decide_step_up_id = p_step_up_id WHERE id = m.id;
    PERFORM private.wdmp_audit(p_admin_id, 'cancel', m.id, jsonb_build_object('kind', m.kind, 'rider_id', m.rider_id,
      'amount_minor', m.amount_minor, 'over_minor', m.over_minor, 'recorded_by', m.recorded_by, 'note', v_note, 'step_up_id', p_step_up_id));
    RETURN '{"ok":true,"status":"cancelled"}'::jsonb;
  END IF;

  IF m.recorded_by = p_admin_id THEN RETURN '{"ok":false,"reason":"same_admin"}'::jsonb; END IF;

  IF m.kind = 'payment' THEN
    SELECT array_agg(i.earning_id ORDER BY i.earning_id) INTO v_ids FROM public.rider_manual_payment_items i WHERE i.payment_id = m.id;
    PERFORM private.wdmp_lock_payouts(v_ids);
    -- Everything is checked again: an automatic payout started, a hold, or a correction since it was recorded.
    FOR r IN SELECT i.earning_id, i.amount_minor AS item_minor, u.unpaid_minor, u.blocked
               FROM public.rider_manual_payment_items i
               JOIN private.wdmp_unpaid(m.rider_id, m.id) u ON u.earning_id = i.earning_id
              WHERE i.payment_id = m.id LOOP
      IF r.blocked IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', r.blocked, 'earning_id', r.earning_id); END IF;
      IF r.unpaid_minor <> r.item_minor THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'changed_since_recorded', 'earning_id', r.earning_id,
          'unpaid_minor', r.unpaid_minor, 'recorded_minor', r.item_minor);
      END IF;
    END LOOP;
    -- Close every not-yet-paid M624 payout of these earnings: automatic payouts never pay them again.
    FOR v_payout IN SELECT p.id FROM public.rider_payouts p
                     WHERE (p.earning_id = ANY (v_ids)
                            OR p.earning_id IN (SELECT c.id FROM public.rider_earnings c WHERE c.corrects_earning_id = ANY (v_ids)))
                       AND p.status NOT IN ('paid', 'paid_manually')
                     ORDER BY p.id LOOP
      PERFORM private.wdp_set(v_payout, 'paid_manually', NULL, 'paid_manually', 'admin', p_admin_id,
        jsonb_build_object('manual_payment_id', m.id, 'bank_reference', m.bank_reference));
      INSERT INTO public.rider_manual_payment_closures (payment_id, payout_id) VALUES (m.id, v_payout);
      v_closed := v_closed || v_payout;
    END LOOP;
  ELSE
    SELECT * INTO o FROM public.rider_manual_payments WHERE id = m.reverses_payment_id FOR UPDATE;
    IF o.status <> 'confirmed' THEN RETURN '{"ok":false,"reason":"not_reversible"}'::jsonb; END IF;
    SELECT array_agg(i.earning_id ORDER BY i.earning_id) INTO v_ids FROM public.rider_manual_payment_items i WHERE i.payment_id = o.id;
    PERFORM private.wdmp_lock_payouts(v_ids);
    -- The payouts this payment closed are owed again; never sent automatically (only a new manual payment closes them).
    FOR v_payout IN SELECT c.payout_id FROM public.rider_manual_payment_closures c JOIN public.rider_payouts p ON p.id = c.payout_id
                     WHERE c.payment_id = o.id AND p.status = 'paid_manually' ORDER BY c.payout_id LOOP
      PERFORM private.wdp_set(v_payout, 'waiting_check', 'manual_reversed', 'manual_reversed', 'admin', p_admin_id,
        jsonb_build_object('manual_payment_id', o.id, 'reversal_id', m.id));
      v_reopened := v_reopened || v_payout;
    END LOOP;
  END IF;
  UPDATE public.rider_manual_payments SET status = 'confirmed', decided_by = p_admin_id, decided_at = now(),
    decide_note = NULLIF(v_note, ''), decide_step_up_id = p_step_up_id WHERE id = m.id;
  PERFORM private.wdmp_audit(p_admin_id, CASE WHEN m.kind = 'payment' THEN 'confirm' ELSE 'reverse_confirm' END, m.id,
    jsonb_build_object('kind', m.kind, 'rider_id', m.rider_id, 'amount_minor', m.amount_minor, 'over_minor', m.over_minor,
      'over_reason', m.over_reason, 'recorded_by', m.recorded_by, 'recorded_at', m.recorded_at, 'reverses_payment_id', m.reverses_payment_id, 'closed_payout_ids', to_jsonb(v_closed),
      'reopened_payout_ids', to_jsonb(v_reopened), 'note', NULLIF(v_note, ''), 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('ok', true, 'status', 'confirmed', 'closed_payouts', cardinality(v_closed),
    'reopened_payouts', cardinality(v_reopened));
END;
$$;
CREATE OR REPLACE FUNCTION private.wdmp_record(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_rider_id uuid,
  p_earning_ids uuid[], p_amount_minor bigint, p_bank_reference text, p_paid_on date, p_note text, p_over_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_over_reason text := pg_catalog.btrim(COALESCE(p_over_reason, ''));
  v_ref text := pg_catalog.btrim(COALESCE(p_bank_reference, '')); v_note text := pg_catalog.btrim(COALESCE(p_note, ''));
  v_ids uuid[]; v_ids_json text; v_today date := (now() AT TIME ZONE 'Africa/Lagos')::date; v_total bigint; v_id uuid;
  r record;
BEGIN
  IF p_admin_id IS NULL OR p_rider_id IS NULL OR p_amount_minor IS NULL OR p_amount_minor <= 0 OR p_amount_minor > 10000000000
     OR v_ref !~ '^[A-Za-z0-9/_.:-]{4,80}$' OR p_paid_on IS NULL OR p_paid_on > v_today OR p_paid_on < v_today - 400
     OR (v_note <> '' AND length(v_note) NOT BETWEEN 3 AND 300) OR length(v_over_reason) > 300
     OR p_earning_ids IS NULL OR cardinality(p_earning_ids) NOT BETWEEN 1 AND 200 OR array_position(p_earning_ids, NULL) IS NOT NULL THEN
    RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
  END IF;
  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_ids FROM unnest(p_earning_ids) x;
  IF cardinality(v_ids) <> cardinality(p_earning_ids) THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  SELECT string_agg(to_json(x::text)::text, ',' ORDER BY x::text COLLATE "C") INTO v_ids_json FROM unnest(v_ids) x;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_desk_action', p_rider_id::text,
    '{"action":"manual_pay_record","amount_minor":' || p_amount_minor::text || ',"bank_reference":' || to_json(v_ref)::text
    || ',"earning_ids":[' || v_ids_json || '],"note":' || to_json(v_note)::text || ',"over_reason":' || to_json(v_over_reason)::text
    || ',"paid_on":' || to_json(p_paid_on::text)::text
    || ',"rider_id":' || to_json(p_rider_id::text)::text || '}');
  PERFORM private.wdp_lock();
  PERFORM private.wdmp_lock_payouts(v_ids);
  IF EXISTS (SELECT 1 FROM public.rider_manual_payments WHERE bank_reference = v_ref AND kind = 'payment' AND status <> 'cancelled') THEN
    RETURN '{"ok":false,"reason":"duplicate_reference"}'::jsonb;
  END IF;
  v_total := 0;
  FOR r IN SELECT x.id, u.earning_id, u.unpaid_minor, u.blocked FROM unnest(v_ids) x(id)
             LEFT JOIN private.wdmp_unpaid(p_rider_id, NULL) u ON u.earning_id = x.id LOOP
    IF r.earning_id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'not_this_rider', 'earning_id', r.id);
    END IF;
    IF r.blocked IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'reason', r.blocked, 'earning_id', r.id);
    END IF;
    IF r.unpaid_minor <= 0 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'nothing_unpaid', 'earning_id', r.id);
    END IF;
    v_total := v_total + r.unpaid_minor;
  END LOOP;
  -- Owner 2026-12-15 (Q1 = B): the ticked earnings are always paid in full, so less is refused. More is allowed only
  -- with a reason; the extra is stored on its own. A reason without an extra amount is refused (nothing to explain).
  IF p_amount_minor < v_total THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'under_unpaid', 'unpaid_minor', v_total);
  END IF;
  IF p_amount_minor > v_total AND length(v_over_reason) < 3 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'over_reason_required', 'unpaid_minor', v_total);
  END IF;
  IF p_amount_minor = v_total AND v_over_reason <> '' THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  INSERT INTO public.rider_manual_payments (rider_id, kind, amount_minor, currency, bank_reference, paid_on, note, recorded_by,
    record_step_up_id, over_minor, over_reason)
  VALUES (p_rider_id, 'payment', p_amount_minor, 'NGN', v_ref, p_paid_on, NULLIF(v_note, ''), p_admin_id, p_step_up_id,
    p_amount_minor - v_total, NULLIF(v_over_reason, ''))
  RETURNING id INTO v_id;
  INSERT INTO public.rider_manual_payment_items (payment_id, earning_id, amount_minor)
  SELECT v_id, u.earning_id, u.unpaid_minor FROM private.wdmp_unpaid(p_rider_id, v_id) u WHERE u.earning_id = ANY (v_ids);
  PERFORM private.wdmp_audit(p_admin_id, 'record', v_id, jsonb_build_object('rider_id', p_rider_id, 'amount_minor', p_amount_minor,
    'bank_reference', v_ref, 'paid_on', p_paid_on, 'earning_ids', to_jsonb(v_ids), 'note', NULLIF(v_note, ''),
    'earned_minor', v_total, 'over_minor', p_amount_minor - v_total, 'over_reason', NULLIF(v_over_reason, ''), 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('ok', true, 'payment_id', v_id, 'status', 'awaiting_confirmation', 'over_minor', p_amount_minor - v_total);
END;
$$;
DROP FUNCTION private.wdmp_pending(uuid);
DROP FUNCTION private.wdmp_lock_earnings(uuid[]);

CREATE UNIQUE INDEX IF NOT EXISTS rider_manual_payments_reference ON public.rider_manual_payments (bank_reference)
  WHERE kind = 'payment' AND status <> 'cancelled';
DROP INDEX public.rider_manual_payments_reference_ci;

DO $r635_verify$
BEGIN
  IF to_regprocedure('private.wdmp_pending(uuid)') IS NOT NULL OR to_regprocedure('private.wdmp_lock_earnings(uuid[])') IS NOT NULL
     OR to_regclass('public.rider_manual_payments_reference_ci') IS NOT NULL
     OR to_regclass('public.rider_manual_payments_reference') IS NULL
     OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'private'::regnamespace AND prosrc LIKE '%M635%') THEN
    RAISE EXCEPTION 'M635 rollback did not complete';
  END IF;
END $r635_verify$;

COMMIT;
