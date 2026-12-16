-- M631: Waaiio Delivery — rider payments made by hand (a bank transfer outside Waaiio), recorded afterwards by staff.
-- Owner 2026-12-15 ("Yes, build it"): riders are mostly paid by hand and recorded; automatic payouts (M624) stay off.
--   * one staff member (admin or finance) records a payment: rider, the earnings it covers, amount, bank reference,
--     date paid and an optional note; a DIFFERENT staff member confirms it with a step-up; until then it is
--     "waiting for confirmation" and only confirmed payments count as paid. Either may cancel it before it is confirmed.
--   * a recorded fact is never changed; a mistake is fixed with a reversal entry (recorded, then confirmed by a
--     different person, the same way). Every action is audited (admin_audit_logs) with who and when.
--   * Waaiio sends no money here: no provider call, no float ledger row, no Paystack transfer.
--
-- Coverage (specific earnings, never "oldest first"): a payment covers whole earnings. The unit is a base earning
-- (job or cancelled trip) with its corrections: net = base + every adjustment of it (M605 keeps net >= 0). What is
-- still unpaid = net - pay already sent by an automatic payout ('paid') - pay covered by a live manual payment
-- (waiting for confirmation or confirmed, and not reversed); never below zero (riders never owe). The ticked earnings
-- are always paid in full: less is refused; more is allowed only with a reason, and the extra is stored on its own
-- (over_minor, over_reason), bound into the confirmer's step-up, and undone in full by a reversal (Owner Q1 = B).
--
-- Safety with M624 (automatic payouts, switched off):
--   * refused while any payout of the earning is sending or unknown (an open transfer), while the earning is under an
--     uncleared M617 two-person hold, or when it is not NGN;
--   * a confirmed payment closes every not-yet-paid M624 payout of the earnings it covers with the new status
--     'paid_manually' (in the earning's own row lock, under M624's advisory lock), so switching automatic payouts on
--     later never pays them again: wdp_due never returns it, wdp_evaluate answers not_due, wdp_admin refuses it;
--   * a confirmed reversal moves those payouts to 'waiting_check' with the new reason 'manual_reversed': still never
--     sent automatically (not due, not checkable); only a new manual payment closes them again;
--   * confirmation re-checks everything under the lock and refuses when anything changed since it was recorded.
--
-- §1 rider_payouts: status CHECK + 'paid_manually', wait_reason CHECK + 'manual_reversed' (nothing else changes).
-- §2 Tables (RLS on, no policy, service_role SELECT only; written only by the functions below):
--      rider_manual_payments         one row per payment or reversal (facts frozen; status moves once)
--      rider_manual_payment_items    the earnings a payment covers and the amount each (append-only)
--      rider_manual_payment_closures the M624 payouts a confirmed payment closed (append-only)
-- §3 private.wdmp_* SECURITY DEFINER (search_path ''), public.svc_wdmp_* SECURITY INVOKER wrappers, service_role only.
-- §6 private.wdp_stop_probe (M624) re-created with one change: SC3 ("not paid 24 hours after it was earned") no
--    longer lists payouts closed as 'paid_manually'. Same attributes (SECURITY DEFINER, search_path ''); grants kept.
--    Step-ups reuse 'delivery_desk_action' (no CHECK change), bound to exactly the values sent
--    (lib/waaiio-delivery/payouts/manual-step-up.ts builds the same objects).
--
-- DB-001/DB-006 not affected (no digest()); DB-002: the one replaced function (wdp_stop_probe) repeats M624's attribute
-- list exactly; DB-003: RLS on every new table.
-- Merchant payouts, payments, fees and refunds are not touched (custody policy unchanged); of M624's functions only
-- wdp_stop_probe changes (§6).
-- Naming: private.wdmp_* / public.svc_wdmp_*; trigger names avoid "rider" and "append_only" (counted by M599 tests).
-- ROLLBACK: docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- ════════════════════════════════════════════════════════════════════════════
-- §1. rider_payouts: two new values
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.rider_payouts DROP CONSTRAINT IF EXISTS rider_payouts_status_check;
ALTER TABLE public.rider_payouts ADD CONSTRAINT rider_payouts_status_check CHECK (status IN ('queued', 'waiting_check',
  'waiting_float', 'waiting_cap', 'sending', 'unknown', 'retry_wait', 'paid', 'failed_final', 'reversed', 'paid_manually'));
ALTER TABLE public.rider_payouts DROP CONSTRAINT IF EXISTS rider_payouts_wait_reason_check;
ALTER TABLE public.rider_payouts ADD CONSTRAINT rider_payouts_wait_reason_check CHECK (wait_reason IS NULL OR wait_reason IN (
  'two_person', 'first_jobs', 'rider_daily_cap', 'over_max', 'no_account', 'bank_hold', 'currency', 'adjustment',
  'adjusted_down', 'reversed', 'float_short', 'balance_short', 'platform_daily_cap', 'manual_reversed'));

-- ════════════════════════════════════════════════════════════════════════════
-- §2. Tables
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.rider_manual_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id uuid NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('payment', 'reversal')),
  reverses_payment_id uuid REFERENCES public.rider_manual_payments(id) ON DELETE RESTRICT,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 10000000000),
  currency text NOT NULL CHECK (currency = 'NGN'),
  bank_reference text CHECK (bank_reference IS NULL OR bank_reference ~ '^[A-Za-z0-9/_.:-]{4,80}$'),
  paid_on date,
  note text CHECK (note IS NULL OR length(note) BETWEEN 3 AND 300),
  status text NOT NULL DEFAULT 'awaiting_confirmation' CHECK (status IN ('awaiting_confirmation', 'confirmed', 'cancelled')),
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  record_step_up_id uuid NOT NULL UNIQUE,
  decided_by uuid,
  decided_at timestamptz,
  decide_note text CHECK (decide_note IS NULL OR length(decide_note) BETWEEN 3 AND 300),
  decide_step_up_id uuid UNIQUE,
  -- Owner 2026-12-15 (Q1 = B): a payment may be more than the ticked earnings owe, with a reason. The extra has no
  -- earning behind it; amount_minor = the items + over_minor. A reversal undoes the whole amount (over_minor 0 on it).
  over_minor bigint NOT NULL DEFAULT 0,
  over_reason text,
  CONSTRAINT rider_manual_payments_over CHECK ((over_minor = 0 AND over_reason IS NULL)
    OR (kind = 'payment' AND over_minor > 0 AND over_minor < amount_minor AND length(over_reason) BETWEEN 3 AND 300)),
  CONSTRAINT rider_manual_payments_shape CHECK (
    (kind = 'payment' AND reverses_payment_id IS NULL AND bank_reference IS NOT NULL AND paid_on IS NOT NULL)
    OR (kind = 'reversal' AND reverses_payment_id IS NOT NULL AND bank_reference IS NULL AND paid_on IS NULL AND note IS NOT NULL)),
  CONSTRAINT rider_manual_payments_decided CHECK ((status = 'awaiting_confirmation') = (decided_by IS NULL)
    AND (decided_by IS NULL) = (decided_at IS NULL) AND (decided_by IS NULL) = (decide_step_up_id IS NULL)),
  -- Owner 2026-12-15: a different staff member confirms; either may cancel.
  CONSTRAINT rider_manual_payments_two_people CHECK (status <> 'confirmed' OR decided_by <> recorded_by)
);
-- One bank reference is one payment (a cancelled record frees it); one live reversal per payment.
CREATE UNIQUE INDEX IF NOT EXISTS rider_manual_payments_reference ON public.rider_manual_payments (bank_reference)
  WHERE kind = 'payment' AND status <> 'cancelled';
CREATE UNIQUE INDEX IF NOT EXISTS rider_manual_payments_one_reversal ON public.rider_manual_payments (reverses_payment_id)
  WHERE kind = 'reversal' AND status <> 'cancelled';
CREATE INDEX IF NOT EXISTS rider_manual_payments_rider ON public.rider_manual_payments (rider_id, recorded_at DESC);
COMMENT ON TABLE public.rider_manual_payments IS
  'M631: rider pay sent by hand outside Waaiio and recorded afterwards; counts as paid only once a different staff member confirms it. Written only by private.wdmp_* functions.';

CREATE TABLE IF NOT EXISTS public.rider_manual_payment_items (
  payment_id uuid NOT NULL REFERENCES public.rider_manual_payments(id) ON DELETE RESTRICT,
  earning_id uuid NOT NULL REFERENCES public.rider_earnings(id) ON DELETE RESTRICT,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  PRIMARY KEY (payment_id, earning_id)
);
CREATE INDEX IF NOT EXISTS rider_manual_payment_items_earning ON public.rider_manual_payment_items (earning_id);
COMMENT ON TABLE public.rider_manual_payment_items IS
  'M631: the base earnings (job or cancelled trip, with their corrections) a manual payment covers, and the amount for each. Append-only.';

CREATE TABLE IF NOT EXISTS public.rider_manual_payment_closures (
  payment_id uuid NOT NULL REFERENCES public.rider_manual_payments(id) ON DELETE RESTRICT,
  payout_id uuid NOT NULL REFERENCES public.rider_payouts(id) ON DELETE RESTRICT,
  closed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (payment_id, payout_id)
);
COMMENT ON TABLE public.rider_manual_payment_closures IS
  'M631: the M624 payouts a confirmed manual payment moved to paid_manually (so automatic payouts never pay them). Append-only.';

-- Facts never change: only the status moves, once, out of awaiting_confirmation. Nothing is deleted.
CREATE OR REPLACE FUNCTION private.wdmp_payment_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'manual payments are never deleted' USING ERRCODE = '42501'; END IF;
  IF (NEW.id, NEW.rider_id, NEW.kind, NEW.reverses_payment_id, NEW.amount_minor, NEW.currency, NEW.bank_reference, NEW.paid_on,
      NEW.note, NEW.recorded_by, NEW.recorded_at, NEW.record_step_up_id, NEW.over_minor, NEW.over_reason)
     IS DISTINCT FROM (OLD.id, OLD.rider_id, OLD.kind, OLD.reverses_payment_id, OLD.amount_minor, OLD.currency, OLD.bank_reference,
      OLD.paid_on, OLD.note, OLD.recorded_by, OLD.recorded_at, OLD.record_step_up_id, OLD.over_minor, OLD.over_reason)
     OR OLD.status <> 'awaiting_confirmation' THEN
    RAISE EXCEPTION 'a recorded manual payment is never changed; record a reversal' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS manual_payments_guard ON public.rider_manual_payments;
CREATE TRIGGER manual_payments_guard BEFORE UPDATE OR DELETE ON public.rider_manual_payments
  FOR EACH ROW EXECUTE FUNCTION private.wdmp_payment_guard();
DROP TRIGGER IF EXISTS manual_payment_items_frozen ON public.rider_manual_payment_items;
CREATE TRIGGER manual_payment_items_frozen BEFORE UPDATE OR DELETE ON public.rider_manual_payment_items
  FOR EACH ROW EXECUTE FUNCTION private.wdp_frozen();
DROP TRIGGER IF EXISTS manual_payment_closures_frozen ON public.rider_manual_payment_closures;
CREATE TRIGGER manual_payment_closures_frozen BEFORE UPDATE OR DELETE ON public.rider_manual_payment_closures
  FOR EACH ROW EXECUTE FUNCTION private.wdp_frozen();

ALTER TABLE public.rider_manual_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_manual_payment_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_manual_payment_closures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rider_manual_payments, public.rider_manual_payment_items, public.rider_manual_payment_closures
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.rider_manual_payments, public.rider_manual_payment_items, public.rider_manual_payment_closures TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §3. Helpers (INVOKER, no app-role EXECUTE)
-- ════════════════════════════════════════════════════════════════════════════
-- A manual payment counts (covers its earnings) while it is waiting for confirmation or confirmed, and no confirmed
-- reversal undoes it.
CREATE OR REPLACE FUNCTION private.wdmp_live(p_payment_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.rider_manual_payments m
                  WHERE m.id = p_payment_id AND m.kind = 'payment' AND m.status IN ('awaiting_confirmation', 'confirmed')
                    AND NOT EXISTS (SELECT 1 FROM public.rider_manual_payments r
                                     WHERE r.reverses_payment_id = m.id AND r.kind = 'reversal' AND r.status = 'confirmed'))
$$;

-- One rider's base earnings and what is still unpaid on each (see the header). p_exclude_payment_id leaves one
-- payment's own items out (confirming re-checks its items against everything else).
CREATE OR REPLACE FUNCTION private.wdmp_unpaid(p_rider_id uuid, p_exclude_payment_id uuid)
RETURNS TABLE (earning_id uuid, job_id uuid, kind text, currency text, earned_at timestamptz, net_minor bigint,
  auto_paid_minor bigint, confirmed_minor bigint, pending_minor bigint, unpaid_minor bigint, blocked text)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  WITH base AS (
    SELECT e.id, e.job_id, e.kind, e.currency, e.created_at, e.amount_minor
         + COALESCE((SELECT sum(c.amount_minor) FROM public.rider_earnings c WHERE c.corrects_earning_id = e.id), 0) AS net
      FROM public.rider_earnings e
     WHERE e.rider_id = p_rider_id AND e.kind IN ('job', 'cancel_trip')),
  figures AS (
    SELECT b.*,
      COALESCE((SELECT sum(p.amount_minor) FROM public.rider_payouts p
                 WHERE p.status = 'paid'
                   AND (p.earning_id = b.id OR p.earning_id IN (SELECT c.id FROM public.rider_earnings c WHERE c.corrects_earning_id = b.id))), 0) AS auto_paid,
      COALESCE((SELECT sum(i.amount_minor) FROM public.rider_manual_payment_items i JOIN public.rider_manual_payments m ON m.id = i.payment_id
                 WHERE i.earning_id = b.id AND m.status = 'confirmed' AND private.wdmp_live(m.id)
                   AND m.id IS DISTINCT FROM p_exclude_payment_id), 0) AS confirmed,
      COALESCE((SELECT sum(i.amount_minor) FROM public.rider_manual_payment_items i JOIN public.rider_manual_payments m ON m.id = i.payment_id
                 WHERE i.earning_id = b.id AND m.status = 'awaiting_confirmation' AND m.kind = 'payment'
                   AND m.id IS DISTINCT FROM p_exclude_payment_id), 0) AS pending,
      CASE
        WHEN b.currency <> 'NGN' THEN 'currency'
        WHEN EXISTS (SELECT 1 FROM public.rider_payouts p
                      WHERE (p.earning_id = b.id OR p.earning_id IN (SELECT c.id FROM public.rider_earnings c WHERE c.corrects_earning_id = b.id))
                        AND (p.status IN ('sending', 'unknown')
                             OR EXISTS (SELECT 1 FROM public.rider_payout_attempts a WHERE a.payout_id = p.id AND a.status IN ('sending', 'unknown'))))
          THEN 'auto_payout_open'
        WHEN EXISTS (SELECT 1 FROM public.waaiio_delivery_holds h
                      WHERE h.cleared_at IS NULL
                        AND (h.earning_id = b.id OR h.earning_id IN (SELECT c.id FROM public.rider_earnings c WHERE c.corrects_earning_id = b.id)))
          THEN 'on_hold'
      END AS blocked
      FROM base b)
  SELECT f.id, f.job_id, f.kind, f.currency, f.created_at, f.net::bigint, f.auto_paid::bigint, f.confirmed::bigint, f.pending::bigint,
         GREATEST(f.net - f.auto_paid - f.confirmed - f.pending, 0)::bigint, f.blocked
    FROM figures f
$$;

-- Lock every M624 payout of these base earnings (after private.wdp_lock()), in id order.
CREATE OR REPLACE FUNCTION private.wdmp_lock_payouts(p_earning_ids uuid[]) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.rider_payouts p
   WHERE p.earning_id = ANY (p_earning_ids)
      OR p.earning_id IN (SELECT c.id FROM public.rider_earnings c WHERE c.corrects_earning_id = ANY (p_earning_ids))
   ORDER BY p.id FOR UPDATE OF p;
END;
$$;

CREATE OR REPLACE FUNCTION private.wdmp_audit(p_admin_id uuid, p_action text, p_payment_id uuid, p_details jsonb) RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_manual_pay_' || p_action,
    'rider_manual_payment', p_payment_id, jsonb_build_object('admin_id', p_admin_id) || p_details)
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §4. Record, confirm, cancel, reverse (step-up 'delivery_desk_action'; audited)
-- ════════════════════════════════════════════════════════════════════════════
-- Record a payment already made by bank transfer. Target of the step-up: the rider id.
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

-- Record a reversal of a confirmed payment (a mistake). Target of the step-up: the payment being reversed.
CREATE OR REPLACE FUNCTION private.wdmp_reverse(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_payment_id uuid,
  p_note text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE m public.rider_manual_payments%ROWTYPE; v_note text := pg_catalog.btrim(COALESCE(p_note, '')); v_id uuid;
BEGIN
  IF p_admin_id IS NULL OR p_payment_id IS NULL THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  IF length(v_note) NOT BETWEEN 3 AND 300 THEN RETURN '{"ok":false,"reason":"note_required"}'::jsonb; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_desk_action', p_payment_id::text,
    '{"action":"manual_pay_reverse","note":' || to_json(v_note)::text || ',"payment_id":' || to_json(p_payment_id::text)::text || '}');
  PERFORM private.wdp_lock();
  SELECT * INTO m FROM public.rider_manual_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  IF m.kind <> 'payment' OR m.status <> 'confirmed' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_reversible', 'status', m.status);
  END IF;
  IF EXISTS (SELECT 1 FROM public.rider_manual_payments r WHERE r.reverses_payment_id = m.id AND r.status <> 'cancelled') THEN
    RETURN '{"ok":false,"reason":"already_reversed"}'::jsonb;
  END IF;
  INSERT INTO public.rider_manual_payments (rider_id, kind, reverses_payment_id, amount_minor, currency, note, recorded_by, record_step_up_id)
  VALUES (m.rider_id, 'reversal', m.id, m.amount_minor, m.currency, v_note, p_admin_id, p_step_up_id) RETURNING id INTO v_id;
  PERFORM private.wdmp_audit(p_admin_id, 'reverse_record', v_id, jsonb_build_object('reverses_payment_id', m.id,
    'rider_id', m.rider_id, 'amount_minor', m.amount_minor, 'note', v_note, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('ok', true, 'payment_id', v_id, 'status', 'awaiting_confirmation');
END;
$$;

-- Confirm (a different staff member from the recorder) or cancel (anyone, before it is confirmed) a payment or a
-- reversal. Target of the step-up: the payment or reversal id.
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

-- ════════════════════════════════════════════════════════════════════════════
-- §5. Reads
-- ════════════════════════════════════════════════════════════════════════════
-- The admin view for one rider: every base earning with what is unpaid, and the rider's manual payments.
CREATE OR REPLACE FUNCTION private.wdmp_rider(p_rider_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'earnings', COALESCE((SELECT jsonb_agg(jsonb_build_object('earning_id', u.earning_id, 'job_id', u.job_id, 'kind', u.kind,
        'currency', u.currency, 'earned_at', u.earned_at, 'net_minor', u.net_minor, 'auto_paid_minor', u.auto_paid_minor,
        'confirmed_minor', u.confirmed_minor, 'pending_minor', u.pending_minor, 'unpaid_minor', u.unpaid_minor, 'blocked', u.blocked,
        'order_ref', (SELECT o.reference_code FROM public.delivery_jobs j JOIN public.orders o ON o.id = j.order_id WHERE j.id = u.job_id))
        ORDER BY u.earned_at, u.earning_id)
      FROM private.wdmp_unpaid(p_rider_id, NULL) u), '[]'::jsonb),
    'payments', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', m.id, 'kind', m.kind, 'reverses_payment_id', m.reverses_payment_id,
        'amount_minor', m.amount_minor, 'currency', m.currency, 'bank_reference', m.bank_reference, 'paid_on', m.paid_on, 'note', m.note,
        'status', m.status, 'recorded_by', m.recorded_by, 'recorded_at', m.recorded_at, 'decided_by', m.decided_by,
        'decided_at', m.decided_at, 'decide_note', m.decide_note, 'over_minor', m.over_minor, 'over_reason', m.over_reason,
        'reversed', EXISTS (SELECT 1 FROM public.rider_manual_payments r WHERE r.reverses_payment_id = m.id AND r.status = 'confirmed'),
        'items', (SELECT COALESCE(jsonb_agg(jsonb_build_object('earning_id', i.earning_id, 'amount_minor', i.amount_minor)
                    ORDER BY i.earning_id), '[]'::jsonb) FROM public.rider_manual_payment_items i WHERE i.payment_id = m.id))
        ORDER BY m.recorded_at DESC, m.id)
      FROM public.rider_manual_payments m WHERE m.rider_id = p_rider_id), '[]'::jsonb))
$$;

-- MY PAY: a rider's own confirmed, not reversed, bank-transfer payments (the last 5). Looked up by the phone the
-- message came from, as private.wdp_statement does.
CREATE OR REPLACE FUNCTION private.wdmp_statement(p_phone text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_rider uuid;
BEGIN
  SELECT r.id INTO v_rider FROM public.riders r JOIN public.rider_pool_members m ON m.rider_id = r.id
   WHERE r.phone = p_phone AND m.status IN ('approved', 'paused', 'suspended', 'removed');
  IF v_rider IS NULL THEN RETURN NULL; END IF;
  RETURN COALESCE((SELECT jsonb_agg(jsonb_build_object('amount_minor', x.amount_minor, 'bank_reference', x.bank_reference,
      'paid_on', x.paid_on) ORDER BY x.paid_on DESC, x.decided_at DESC)
    FROM (SELECT m.amount_minor, m.bank_reference, m.paid_on, m.decided_at FROM public.rider_manual_payments m
           WHERE m.rider_id = v_rider AND m.kind = 'payment' AND m.status = 'confirmed' AND private.wdmp_live(m.id)
           ORDER BY m.paid_on DESC, m.decided_at DESC LIMIT 5) x), '[]'::jsonb);
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- Grants and service_role wrappers
-- ════════════════════════════════════════════════════════════════════════════
REVOKE ALL ON FUNCTION private.wdmp_payment_guard(), private.wdmp_live(uuid), private.wdmp_unpaid(uuid, uuid),
  private.wdmp_lock_payouts(uuid[]), private.wdmp_audit(uuid, text, uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.wdmp_record(uuid, text, uuid, uuid, uuid[], bigint, text, date, text, text),
  private.wdmp_reverse(uuid, text, uuid, uuid, text), private.wdmp_decide(uuid, text, uuid, uuid, text, text),
  private.wdmp_rider(uuid), private.wdmp_statement(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.wdmp_record(uuid, text, uuid, uuid, uuid[], bigint, text, date, text, text),
  private.wdmp_reverse(uuid, text, uuid, uuid, text), private.wdmp_decide(uuid, text, uuid, uuid, text, text),
  private.wdmp_rider(uuid), private.wdmp_statement(text)
  TO service_role;

CREATE OR REPLACE FUNCTION public.svc_wdmp_record(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_rider_id uuid,
  p_earning_ids uuid[], p_amount_minor bigint, p_bank_reference text, p_paid_on date, p_note text, p_over_reason text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdmp_record(p_admin_id, p_session_id, p_step_up_id, p_rider_id, p_earning_ids, p_amount_minor, p_bank_reference, p_paid_on, p_note, p_over_reason) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdmp_reverse(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_payment_id uuid,
  p_note text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdmp_reverse(p_admin_id, p_session_id, p_step_up_id, p_payment_id, p_note) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdmp_decide(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_payment_id uuid,
  p_action text, p_note text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdmp_decide(p_admin_id, p_session_id, p_step_up_id, p_payment_id, p_action, p_note) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdmp_rider(p_rider_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdmp_rider(p_rider_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdmp_statement(p_phone text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdmp_statement(p_phone) $function$;

REVOKE ALL ON FUNCTION public.svc_wdmp_record(uuid, text, uuid, uuid, uuid[], bigint, text, date, text, text),
  public.svc_wdmp_reverse(uuid, text, uuid, uuid, text), public.svc_wdmp_decide(uuid, text, uuid, uuid, text, text),
  public.svc_wdmp_rider(uuid), public.svc_wdmp_statement(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_wdmp_record(uuid, text, uuid, uuid, uuid[], bigint, text, date, text, text),
  public.svc_wdmp_reverse(uuid, text, uuid, uuid, text), public.svc_wdmp_decide(uuid, text, uuid, uuid, text, text),
  public.svc_wdmp_rider(uuid), public.svc_wdmp_statement(text)
  TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §6. M624 stop probe: a payout paid by bank transfer is paid (SC3)
-- ════════════════════════════════════════════════════════════════════════════
-- Exactly M624's text except the SC3 status list. CREATE OR REPLACE keeps the owner and the M624 grants.
CREATE OR REPLACE FUNCTION private.wdp_stop_probe() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'sc3', COALESCE((SELECT jsonb_agg(id ORDER BY earned_at) FROM public.rider_payouts
                      WHERE status NOT IN ('paid', 'paid_manually') AND earned_at < now() - interval '24 hours'
                        AND COALESCE(wait_reason, '') <> 'bank_hold'), '[]'::jsonb),
    'sc9', COALESCE((SELECT jsonb_agg(x.id ORDER BY x.waiting_since) FROM public.rider_payouts x
                      WHERE x.status = 'waiting_float' AND x.waiting_since < now() - interval '2 hours'
                        AND EXISTS (SELECT 1 FROM public.delivery_cities c
                                     WHERE c.slug = 'lagos'
                                       AND extract(hour FROM now() AT TIME ZONE c.timezone) * 60 + extract(minute FROM now() AT TIME ZONE c.timezone)
                                           BETWEEN private.wdp_num('desk_open_minute') AND private.wdp_num('desk_close_minute') - 1)), '[]'::jsonb))
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- Verify
-- ════════════════════════════════════════════════════════════════════════════
DO $m631_verify$
DECLARE r record; t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rider_manual_payments', 'rider_manual_payment_items', 'rider_manual_payment_closures'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass)
       OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t)
       OR has_table_privilege('anon', 'public.' || t, 'SELECT') OR has_table_privilege('authenticated', 'public.' || t, 'SELECT')
       OR has_table_privilege('service_role', 'public.' || t, 'INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'M631: public.% must be RLS on, no policy, service_role SELECT only', t;
    END IF;
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace AND p.proname LIKE 'wdmp\_%' LOOP
    IF r.proconfig IS DISTINCT FROM ARRAY['search_path=""']
       OR has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M631: % must have search_path '''' and no anon/authenticated EXECUTE', r.sig;
    END IF;
    IF NOT r.prosecdef AND has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M631: helper % must have no app-role EXECUTE', r.sig;
    END IF;
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'svc\_wdmp\_%' LOOP
    IF r.prosecdef OR has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M631: wrapper % must be SECURITY INVOKER, service_role only', r.sig;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.rider_payouts'::regclass AND conname = 'rider_payouts_status_check'
                      AND pg_get_constraintdef(oid) LIKE '%paid_manually%')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.rider_payouts'::regclass AND conname = 'rider_payouts_wait_reason_check'
                      AND pg_get_constraintdef(oid) LIKE '%manual_reversed%') THEN
    RAISE EXCEPTION 'M631: rider_payouts checks were not widened';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'private.wdp_stop_probe()'::regprocedure AND prosecdef
                   AND proconfig = ARRAY['search_path=""'] AND prosrc LIKE '%NOT IN (''paid'', ''paid_manually'')%')
     OR has_function_privilege('anon', 'private.wdp_stop_probe()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'private.wdp_stop_probe()', 'EXECUTE') THEN
    RAISE EXCEPTION 'M631: private.wdp_stop_probe was not replaced as expected';
  END IF;
END $m631_verify$;

COMMIT;
