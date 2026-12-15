-- M624: Waaiio Delivery PR-6 — instant rider payouts from the payout float, with a platform daily cap (switched off).
-- Requirements waaiio-delivery r3.1 §10b PR-6 (private Owner work folder): WD-F54, WD-F55, WD-F57 (data), WD-M11 payouts
-- and attempts, WD-M12 float ledger, WD-M13 fee; Owner 2026-12-14: one daily cap for all rider payouts, ₦1,000,000.
--
-- Everything stays OFF: a payout is only ever sent while the platform switch `waaiio_delivery_enabled` is on (the
-- rider sign-up switch never matters here), and the app sends nothing without PAYSTACK_RIDER_PAYOUT_SECRET_KEY.
--
-- §1  Settings (M603 table, changed only through private.wd_set_setting with a step-up; owner_only = any change needs
--     the Owner's recorded OK, like the other OL8 payout guards): payout_platform_daily_cap_minor (₦1,000,000),
--     float_low_water_minor (₦50,000, Q19), payout_max_transfer_minor (₦3,640, G-PILOT compensating control),
--     payout_transfer_fee_minor (₦10, WD-M13, UNVERIFIED until Paystack test mode). wd_setting_problem restated: the
--     M603 keys, M619's sign-up switch key, and these four.
-- §2  Tables (RLS on, no policy, service_role SELECT only; written by the functions below only):
--     rider_payouts         one per earning (WD-M11), the state machine row
--     rider_payout_attempts one per Paystack transfer, reference rdrpay_<payout id>_<attempt no>, one open per payout
--     rider_payout_events   every provider result (webhook or verify-by-reference), unique provider event id
--     rider_payout_log      append-only trail of every status change and every admin action
--     rider_payout_notices  W-D67 / W-D67a / W-D68 claimed once each
--     delivery_float_top_ups  two admins: one records (bank reference), a different one approves
--     delivery_float_ledger append-only: top-ups, each attempt's reservation (amount + fee), releases, reversal credits
-- §3  A payout row is written in the same transaction as its earning (AFTER INSERT trigger on rider_earnings).
-- §4  private.wdp_evaluate: under one advisory lock (every payout and float writer takes it first, then the payout
--     row), runs the guards in order and either parks the payout with a reason or reserves amount + fee in the float
--     ledger and opens one attempt. Guards: switch on, two-person hold (M617), currency NGN, per-transfer maximum,
--     a check for a new rider's first jobs / the per-rider daily automatic cap / adjustments / reversals, the bank
--     hold and a payable account, the platform daily cap (Lagos day), the float ledger, and the Paystack balance
--     (passed in by the caller; NULL fails closed).
-- §5  Results: wdp_record_initiate (Paystack's answer to the send call) and wdp_apply_result (transfer.success /
--     failed / reversed, from the webhook or from verify-by-reference). `paid` only on a provider success. A failed
--     attempt releases its reservation; retries after 5 and 30 minutes, then failed_final for the desk. A reversed
--     transfer credits the float and goes back to a desk check. An unknown attempt is only ever verified by its own
--     reference; no new attempt is opened while one is sending or unknown (unique index).
-- §6  Admin (step-up 'delivery_desk_action' bound to {action, ...}; audited; a different admin from the job's):
--     check, re-open after failed_final, float top-up record and approve.
--
-- DB-001/DB-002/DB-006: definers in private with search_path ''; helpers INVOKER with no app-role EXECUTE; service_role
-- reaches the definers only through public.svc_wdp_* wrappers (SECURITY INVOKER). No extension call. DB-003: RLS on.
-- Merchant payouts (business_payouts), payments, fees and refunds are not touched (custody policy unchanged).
-- Naming: private.wdp_* / public.svc_wdp_*; trigger names avoid "rider" and "append_only" (counted by M599 tests).
-- ROLLBACK: docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- Drift pin: wd_setting_problem must be M603's, M619's or this migration's own text.
DO $m624_pins$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'private.wd_setting_problem(text, jsonb)'::regprocedure
                   AND (md5(p.prosrc) IN ('bebf7cd30952b60311cb96e09afb2174', 'ffce9c7b85d7e12086f8bc2590b72949') OR p.prosrc LIKE '%-- M624: %')) THEN
    RAISE EXCEPTION 'M624: private.wd_setting_problem drift (expected the M603 or M619 body)';
  END IF;
END $m624_pins$;

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Settings
-- ════════════════════════════════════════════════════════════════════════════
INSERT INTO public.delivery_operational_settings (key, value, rule, description) VALUES
  ('payout_platform_daily_cap_minor', '100000000', 'owner_only',
   'Owner 2026-12-14: all rider payouts together per Lagos day, kobo (₦1,000,000). Payouts past it wait until a second admin releases them (step-up).'),
  ('float_low_water_minor', '5000000', 'owner_only', 'Q19: payout float low-water mark, kobo (₦50,000); the desk tops up below it.'),
  ('payout_max_transfer_minor', '364000', 'owner_only', 'G-PILOT: largest single rider transfer, kobo (₦3,640, the 25 km job pay).'),
  ('payout_transfer_fee_minor', '1000', 'owner_only', 'WD-M13: Paystack fee per rider transfer, kobo (₦10), paid by Waaiio.')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION private.wd_setting_problem(p_key text, p_value jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE v numeric;
BEGIN
  -- M624: the M603 keys, M619's sign-up switch, and the four payout keys.
  IF p_key IN ('waaiio_delivery_enabled', 'waaiio_delivery_rider_signup_enabled') THEN
    RETURN CASE WHEN jsonb_typeof(p_value) = 'boolean' THEN NULL ELSE 'not_boolean' END;
  END IF;
  IF jsonb_typeof(p_value) <> 'number' THEN RETURN 'not_number'; END IF;
  v := (p_value #>> '{}')::numeric;
  RETURN CASE p_key
    WHEN 'desk_open_minute' THEN CASE WHEN v = trunc(v) AND v BETWEEN 0 AND 1439 THEN NULL ELSE 'out_of_range' END
    WHEN 'desk_close_minute' THEN CASE WHEN v = trunc(v) AND v BETWEEN 1 AND 1440 THEN NULL ELSE 'out_of_range' END
    WHEN 'max_goods_value_minor' THEN CASE WHEN v = trunc(v) AND v BETWEEN 100 AND 100000000 THEN NULL ELSE 'out_of_range' END
    WHEN 'offer_radius_start_km' THEN CASE WHEN v * 10 = trunc(v * 10) AND v > 0 AND v <= 50 THEN NULL ELSE 'out_of_range' END
    WHEN 'offer_radius_max_km' THEN CASE WHEN v * 10 = trunc(v * 10) AND v > 0 AND v <= 50 THEN NULL ELSE 'out_of_range' END
    WHEN 'offer_widen_after_minutes' THEN CASE WHEN v = trunc(v) AND v BETWEEN 1 AND 60 THEN NULL ELSE 'out_of_range' END
    WHEN 'min_rider_age' THEN CASE WHEN v = trunc(v) AND v BETWEEN 18 AND 70 THEN NULL ELSE 'out_of_range' END
    WHEN 'payout_first_jobs_checked' THEN CASE WHEN v = trunc(v) AND v BETWEEN 0 AND 50 THEN NULL ELSE 'out_of_range' END
    WHEN 'payout_daily_auto_cap_minor' THEN CASE WHEN v = trunc(v) AND v BETWEEN 0 AND 100000000 THEN NULL ELSE 'out_of_range' END
    WHEN 'bank_change_hold_hours' THEN CASE WHEN v = trunc(v) AND v BETWEEN 0 AND 720 THEN NULL ELSE 'out_of_range' END
    WHEN 'door_wait_minutes' THEN CASE WHEN v = trunc(v) AND v BETWEEN 1 AND 60 THEN NULL ELSE 'out_of_range' END
    WHEN 'payout_platform_daily_cap_minor' THEN CASE WHEN v = trunc(v) AND v BETWEEN 0 AND 1000000000 THEN NULL ELSE 'out_of_range' END
    WHEN 'float_low_water_minor' THEN CASE WHEN v = trunc(v) AND v BETWEEN 0 AND 1000000000 THEN NULL ELSE 'out_of_range' END
    WHEN 'payout_max_transfer_minor' THEN CASE WHEN v = trunc(v) AND v BETWEEN 100 AND 10000000 THEN NULL ELSE 'out_of_range' END
    WHEN 'payout_transfer_fee_minor' THEN CASE WHEN v = trunc(v) AND v BETWEEN 0 AND 100000 THEN NULL ELSE 'out_of_range' END
    ELSE 'unknown_key' END;
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §2. Tables
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.rider_payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id uuid NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  earning_id uuid NOT NULL UNIQUE REFERENCES public.rider_earnings(id) ON DELETE RESTRICT,
  job_id uuid NOT NULL REFERENCES public.delivery_jobs(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('job', 'cancel_trip', 'adjustment')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- queued: earned, not yet looked at. waiting_*: parked with wait_reason. sending/unknown: one open attempt.
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'waiting_check', 'waiting_float', 'waiting_cap',
    'sending', 'unknown', 'retry_wait', 'paid', 'failed_final', 'reversed')),
  wait_reason text CHECK (wait_reason IS NULL OR wait_reason IN ('two_person', 'first_jobs', 'rider_daily_cap', 'over_max',
    'no_account', 'bank_hold', 'currency', 'adjustment', 'adjusted_down', 'reversed', 'float_short', 'balance_short',
    'platform_daily_cap')),
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  next_attempt_at timestamptz,
  waiting_since timestamptz,
  checked_by uuid,
  checked_at timestamptz,
  check_note text,
  -- Owner 2026-12-14 (Q1 = B): a payout parked at the daily cap goes only when a second admin releases it (step-up);
  -- a released payout may go over the cap. Cleared when the transfer is reversed (it then passes the cap again).
  cap_released_by uuid,
  cap_released_at timestamptz,
  -- When the worker last looked at it (a balance_short payout is looked at again at most every 5 minutes).
  last_evaluated_at timestamptz,
  paid_at timestamptz,
  earned_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rider_payouts_paid CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CONSTRAINT rider_payouts_waiting CHECK ((status IN ('waiting_check', 'waiting_float', 'waiting_cap')) = (wait_reason IS NOT NULL)),
  CONSTRAINT rider_payouts_retry CHECK ((status = 'retry_wait') = (next_attempt_at IS NOT NULL)),
  CONSTRAINT rider_payouts_checked CHECK ((checked_by IS NULL) = (checked_at IS NULL)),
  CONSTRAINT rider_payouts_cap_released CHECK ((cap_released_by IS NULL) = (cap_released_at IS NULL))
);
CREATE INDEX IF NOT EXISTS rider_payouts_rider ON public.rider_payouts (rider_id, created_at DESC);
CREATE INDEX IF NOT EXISTS rider_payouts_open ON public.rider_payouts (status, earned_at) WHERE status <> 'paid';
COMMENT ON TABLE public.rider_payouts IS
  'M624 WD-M11/WD-F54: one payout per rider earning; paid only on the provider''s transfer.success. Written only by private.wdp_* functions.';

CREATE TABLE IF NOT EXISTS public.rider_payout_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payout_id uuid NOT NULL REFERENCES public.rider_payouts(id) ON DELETE RESTRICT,
  attempt_no integer NOT NULL CHECK (attempt_no BETWEEN 1 AND 50),
  reference text NOT NULL UNIQUE,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  fee_minor bigint NOT NULL CHECK (fee_minor >= 0),
  payout_account_id uuid NOT NULL REFERENCES public.rider_payout_accounts(id) ON DELETE RESTRICT,
  recipient_code text NOT NULL CHECK (recipient_code ~ '^RCP_[A-Za-z0-9]{4,40}$'),
  paystack_transfer_code text UNIQUE CHECK (paystack_transfer_code IS NULL OR paystack_transfer_code ~ '^TRF_[A-Za-z0-9]{4,60}$'),
  status text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'success', 'failed', 'reversed', 'unknown')),
  sent_at timestamptz NOT NULL DEFAULT now(),
  unknown_since timestamptz,
  -- When it was last handed out for a verify-by-reference (wdp_stale rotates through unknown attempts).
  verify_checked_at timestamptz,
  result_at timestamptz,
  failure_reason text CHECK (failure_reason IS NULL OR length(failure_reason) <= 300),
  provider_event_id text UNIQUE,
  UNIQUE (payout_id, attempt_no),
  CONSTRAINT rider_payout_attempts_reference CHECK (reference = 'rdrpay_' || payout_id::text || '_' || attempt_no::text),
  CONSTRAINT rider_payout_attempts_result CHECK ((status IN ('sending', 'unknown')) = (result_at IS NULL))
);
-- One open attempt per payout (WD-M11): never a second transfer while one is sending or unknown.
CREATE UNIQUE INDEX IF NOT EXISTS rider_payout_attempts_one_open ON public.rider_payout_attempts (payout_id)
  WHERE status IN ('sending', 'unknown');
CREATE INDEX IF NOT EXISTS rider_payout_attempts_day ON public.rider_payout_attempts (sent_at) WHERE status IN ('sending', 'unknown', 'success');
COMMENT ON TABLE public.rider_payout_attempts IS
  'M624 WD-M11: one Paystack transfer per row (reference rdrpay_<payout id>_<attempt no>, never reused). Written only by private.wdp_* functions.';

CREATE TABLE IF NOT EXISTS public.rider_payout_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider_event_id text NOT NULL UNIQUE CHECK (length(provider_event_id) BETWEEN 8 AND 200),
  reference text NOT NULL,
  attempt_id uuid REFERENCES public.rider_payout_attempts(id) ON DELETE RESTRICT,
  event text NOT NULL CHECK (event IN ('success', 'failed', 'reversed')),
  source text NOT NULL CHECK (source IN ('webhook', 'verify')),
  amount_minor bigint,
  transfer_code text,
  outcome text NOT NULL CHECK (outcome IN ('applied', 'already', 'unknown_reference', 'amount_mismatch', 'conflict')),
  reason text CHECK (reason IS NULL OR length(reason) <= 300),
  received_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.rider_payout_events IS
  'M624 WD-F55: every provider transfer result for a rider payout (webhook or verify by reference). Append-only.';

CREATE TABLE IF NOT EXISTS public.rider_payout_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payout_id uuid REFERENCES public.rider_payouts(id) ON DELETE RESTRICT,
  top_up_id uuid,
  action text NOT NULL CHECK (action ~ '^[a-z_]{3,40}$'),
  from_status text,
  to_status text,
  reason text,
  actor_kind text NOT NULL CHECK (actor_kind IN ('system', 'provider', 'admin')),
  actor_id uuid,
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rider_payout_log_payout ON public.rider_payout_log (payout_id, id);
COMMENT ON TABLE public.rider_payout_log IS 'M624: the payout trail (status changes, checks, top-ups). Append-only.';

CREATE TABLE IF NOT EXISTS public.rider_payout_notices (
  payout_id uuid NOT NULL REFERENCES public.rider_payouts(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('paid', 'waiting', 'failed')),
  attempt_no integer NOT NULL CHECK (attempt_no >= 0),
  claimed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (payout_id, kind, attempt_no)
);
COMMENT ON TABLE public.rider_payout_notices IS 'M624: W-D67 (paid), W-D67a (waiting), W-D68 (failed) claimed once each.';

CREATE TABLE IF NOT EXISTS public.delivery_float_top_ups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 10000000000),
  bank_reference text NOT NULL UNIQUE CHECK (bank_reference ~ '^[A-Za-z0-9/_.:-]{4,80}$'),
  note text NOT NULL CHECK (length(btrim(note)) BETWEEN 3 AND 300),
  status text NOT NULL DEFAULT 'awaiting_approval' CHECK (status IN ('awaiting_approval', 'approved', 'rejected')),
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  record_step_up_id uuid NOT NULL UNIQUE,
  decided_by uuid,
  decided_at timestamptz,
  decide_note text,
  decide_step_up_id uuid UNIQUE,
  CONSTRAINT delivery_float_top_ups_decided CHECK ((status = 'awaiting_approval') = (decided_by IS NULL)
    AND (decided_by IS NULL) = (decided_at IS NULL) AND (decided_by IS NULL) = (decide_step_up_id IS NULL)),
  -- WD-M12 (ii): two admins sign a top-up off.
  CONSTRAINT delivery_float_top_ups_two_people CHECK (decided_by IS NULL OR decided_by <> recorded_by)
);
COMMENT ON TABLE public.delivery_float_top_ups IS
  'M624 WD-M12 (ii): money an admin moved into the rider-payout Paystack account; counts in the float only after a different admin approves.';

CREATE TABLE IF NOT EXISTS public.delivery_float_ledger (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('top_up', 'reserve', 'release', 'reversal_credit')),
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),
  attempt_id uuid REFERENCES public.rider_payout_attempts(id) ON DELETE RESTRICT,
  top_up_id uuid UNIQUE REFERENCES public.delivery_float_top_ups(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT delivery_float_ledger_shape CHECK (
    (kind = 'top_up' AND amount_minor > 0 AND top_up_id IS NOT NULL AND attempt_id IS NULL)
    OR (kind = 'reserve' AND amount_minor < 0 AND attempt_id IS NOT NULL AND top_up_id IS NULL)
    OR (kind IN ('release', 'reversal_credit') AND amount_minor > 0 AND attempt_id IS NOT NULL AND top_up_id IS NULL))
);
-- Each attempt reserves once and is given back at most once (released when it failed, credited when reversed).
CREATE UNIQUE INDEX IF NOT EXISTS delivery_float_ledger_reserve_once ON public.delivery_float_ledger (attempt_id) WHERE kind = 'reserve';
CREATE UNIQUE INDEX IF NOT EXISTS delivery_float_ledger_back_once ON public.delivery_float_ledger (attempt_id)
  WHERE kind IN ('release', 'reversal_credit');
COMMENT ON TABLE public.delivery_float_ledger IS
  'M624 WD-M12 (iii): the rider payout float. Available = sum(amount_minor). Append-only.';

CREATE OR REPLACE FUNCTION private.wdp_frozen() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION '% rows are never changed or deleted', TG_TABLE_NAME USING ERRCODE = '42501';
END;
$$;
DROP TRIGGER IF EXISTS payout_events_frozen ON public.rider_payout_events;
CREATE TRIGGER payout_events_frozen BEFORE UPDATE OR DELETE ON public.rider_payout_events
  FOR EACH ROW EXECUTE FUNCTION private.wdp_frozen();
DROP TRIGGER IF EXISTS payout_log_frozen ON public.rider_payout_log;
CREATE TRIGGER payout_log_frozen BEFORE UPDATE OR DELETE ON public.rider_payout_log
  FOR EACH ROW EXECUTE FUNCTION private.wdp_frozen();
DROP TRIGGER IF EXISTS float_ledger_frozen ON public.delivery_float_ledger;
CREATE TRIGGER float_ledger_frozen BEFORE UPDATE OR DELETE ON public.delivery_float_ledger
  FOR EACH ROW EXECUTE FUNCTION private.wdp_frozen();

-- Payouts, attempts and top-ups move forward but are never deleted; an attempt's money facts never change.
CREATE OR REPLACE FUNCTION private.wdp_row_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION '% rows are never deleted', TG_TABLE_NAME USING ERRCODE = '42501'; END IF;
  -- Each table's columns are read only inside its own branch (plpgsql resolves every NEW.field in one condition).
  IF TG_TABLE_NAME = 'rider_payouts' THEN
    IF (NEW.id, NEW.rider_id, NEW.earning_id, NEW.job_id, NEW.kind, NEW.amount_minor, NEW.currency, NEW.earned_at, NEW.created_at)
       IS DISTINCT FROM (OLD.id, OLD.rider_id, OLD.earning_id, OLD.job_id, OLD.kind, OLD.amount_minor, OLD.currency, OLD.earned_at,
       OLD.created_at) THEN
      RAISE EXCEPTION 'a payout''s money facts never change' USING ERRCODE = '42501';
    END IF;
  ELSIF TG_TABLE_NAME = 'rider_payout_attempts' THEN
    IF (NEW.id, NEW.payout_id, NEW.attempt_no, NEW.reference, NEW.amount_minor, NEW.fee_minor, NEW.payout_account_id,
       NEW.recipient_code, NEW.sent_at) IS DISTINCT FROM (OLD.id, OLD.payout_id, OLD.attempt_no, OLD.reference, OLD.amount_minor,
       OLD.fee_minor, OLD.payout_account_id, OLD.recipient_code, OLD.sent_at)
       OR (OLD.paystack_transfer_code IS NOT NULL AND NEW.paystack_transfer_code IS DISTINCT FROM OLD.paystack_transfer_code) THEN
      RAISE EXCEPTION 'an attempt''s transfer facts never change' USING ERRCODE = '42501';
    END IF;
  ELSIF TG_TABLE_NAME = 'delivery_float_top_ups' THEN
    IF (NEW.id, NEW.amount_minor, NEW.bank_reference, NEW.note, NEW.recorded_by, NEW.recorded_at, NEW.record_step_up_id)
       IS DISTINCT FROM (OLD.id, OLD.amount_minor, OLD.bank_reference, OLD.note, OLD.recorded_by, OLD.recorded_at,
       OLD.record_step_up_id) OR OLD.status <> 'awaiting_approval' THEN
      RAISE EXCEPTION 'a top-up is decided once and never edited' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS payouts_guard ON public.rider_payouts;
CREATE TRIGGER payouts_guard BEFORE UPDATE OR DELETE ON public.rider_payouts FOR EACH ROW EXECUTE FUNCTION private.wdp_row_guard();
DROP TRIGGER IF EXISTS payout_attempts_guard ON public.rider_payout_attempts;
CREATE TRIGGER payout_attempts_guard BEFORE UPDATE OR DELETE ON public.rider_payout_attempts FOR EACH ROW EXECUTE FUNCTION private.wdp_row_guard();
DROP TRIGGER IF EXISTS float_top_ups_guard ON public.delivery_float_top_ups;
CREATE TRIGGER float_top_ups_guard BEFORE UPDATE OR DELETE ON public.delivery_float_top_ups FOR EACH ROW EXECUTE FUNCTION private.wdp_row_guard();
DROP TRIGGER IF EXISTS payout_notices_frozen ON public.rider_payout_notices;
CREATE TRIGGER payout_notices_frozen BEFORE UPDATE OR DELETE ON public.rider_payout_notices
  FOR EACH ROW EXECUTE FUNCTION private.wdp_frozen();

ALTER TABLE public.rider_payouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_payout_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_payout_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_payout_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_payout_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_float_top_ups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_float_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rider_payouts, public.rider_payout_attempts, public.rider_payout_events, public.rider_payout_log,
  public.rider_payout_notices, public.delivery_float_top_ups, public.delivery_float_ledger
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.rider_payouts, public.rider_payout_attempts, public.rider_payout_events, public.rider_payout_log,
  public.rider_payout_notices, public.delivery_float_top_ups, public.delivery_float_ledger TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- Helpers (INVOKER, no app-role EXECUTE)
-- ════════════════════════════════════════════════════════════════════════════
-- Every payout and float writer takes this first (then the payout row): parallel sends are serialised (WD-M12 (iv)).
CREATE OR REPLACE FUNCTION private.wdp_lock() RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT pg_catalog.pg_advisory_xact_lock(6240624001)
$$;

CREATE OR REPLACE FUNCTION private.wdp_num(p_key text) RETURNS bigint
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT (value #>> '{}')::bigint FROM public.delivery_operational_settings WHERE key = p_key
$$;

CREATE OR REPLACE FUNCTION private.wdp_on() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  -- Payouts follow the main switch only, never the rider sign-up switch.
  SELECT COALESCE((SELECT value FROM public.delivery_operational_settings WHERE key = 'waaiio_delivery_enabled') = 'true'::jsonb, false)
$$;

CREATE OR REPLACE FUNCTION private.wdp_float_available() RETURNS bigint
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT COALESCE(sum(amount_minor), 0)::bigint FROM public.delivery_float_ledger
$$;

-- Today's rider money sent or in flight across all riders (Lagos day), for the platform daily cap.
CREATE OR REPLACE FUNCTION private.wdp_platform_today() RETURNS bigint
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT COALESCE(sum(a.amount_minor), 0)::bigint FROM public.rider_payout_attempts a
   WHERE a.status IN ('sending', 'unknown', 'success')
     AND (a.sent_at AT TIME ZONE 'Africa/Lagos')::date = (now() AT TIME ZONE 'Africa/Lagos')::date
$$;

-- True when the pay a payout carries was corrected down (a negative adjustment or the desk's cancel_pay on the base
-- earning): for a job or cancelled-trip payout, any negative correction of its earning; for a positive adjustment,
-- a negative correction of the same base earning made at or after it (a correction down then up pays the "up").
CREATE OR REPLACE FUNCTION private.wdp_corrected_down(p_payout_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.rider_payouts p
      JOIN public.rider_earnings e ON e.id = p.earning_id
      JOIN public.rider_earnings c ON c.corrects_earning_id = CASE WHEN p.kind = 'adjustment' THEN e.corrects_earning_id ELSE p.earning_id END
     WHERE p.id = p_payout_id AND c.amount_minor < 0 AND (p.kind <> 'adjustment' OR c.created_at >= e.created_at))
$$;

CREATE OR REPLACE FUNCTION private.wdp_log(p_payout_id uuid, p_action text, p_from text, p_to text, p_reason text,
  p_actor_kind text, p_actor_id uuid, p_details jsonb) RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  INSERT INTO public.rider_payout_log (payout_id, action, from_status, to_status, reason, actor_kind, actor_id, details)
  VALUES (p_payout_id, p_action, p_from, p_to, p_reason, p_actor_kind, p_actor_id, COALESCE(p_details, '{}'::jsonb))
$$;

-- Move a payout to a new status (row already locked); logs the change.
CREATE OR REPLACE FUNCTION private.wdp_set(p_payout_id uuid, p_status text, p_reason text, p_action text,
  p_actor_kind text, p_actor_id uuid, p_details jsonb) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE o public.rider_payouts%ROWTYPE;
BEGIN
  SELECT * INTO o FROM public.rider_payouts WHERE id = p_payout_id;
  IF o.status = p_status AND o.wait_reason IS NOT DISTINCT FROM p_reason THEN RETURN; END IF;
  UPDATE public.rider_payouts SET status = p_status,
    wait_reason = CASE WHEN p_status IN ('waiting_check', 'waiting_float', 'waiting_cap') THEN p_reason END,
    waiting_since = CASE WHEN p_status IN ('waiting_check', 'waiting_float', 'waiting_cap')
                         THEN CASE WHEN o.status IN ('waiting_check', 'waiting_float', 'waiting_cap') THEN o.waiting_since ELSE now() END END,
    next_attempt_at = CASE WHEN p_status = 'retry_wait' THEN (p_details ->> 'next_attempt_at')::timestamptz END,
    paid_at = CASE WHEN p_status = 'paid' THEN now() END,
    updated_at = now()
   WHERE id = p_payout_id;
  PERFORM private.wdp_log(p_payout_id, p_action, o.status, p_status, p_reason, p_actor_kind, p_actor_id, p_details);
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §3. A payout for every earning, in the earning's own transaction
-- ════════════════════════════════════════════════════════════════════════════
-- job / cancel_trip → a queued payout. A positive adjustment → its own payout, always waiting for a check. A negative
-- adjustment never takes money back from a rider: if the corrected earning is not sent yet, that payout waits for a
-- check (adjusted_down); if it was already sent, the admin page lists the adjustment for a person.
CREATE OR REPLACE FUNCTION private.wdp_on_earning() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE v_id uuid;
BEGIN
  IF NEW.kind IN ('job', 'cancel_trip') OR (NEW.kind = 'adjustment' AND NEW.amount_minor > 0) THEN
    INSERT INTO public.rider_payouts (rider_id, earning_id, job_id, kind, amount_minor, currency, status, wait_reason,
      waiting_since, earned_at)
    VALUES (NEW.rider_id, NEW.id, NEW.job_id, NEW.kind, NEW.amount_minor, NEW.currency,
      CASE WHEN NEW.kind = 'adjustment' THEN 'waiting_check' ELSE 'queued' END,
      CASE WHEN NEW.kind = 'adjustment' THEN 'adjustment' END,
      CASE WHEN NEW.kind = 'adjustment' THEN now() END, NEW.created_at)
    ON CONFLICT (earning_id) DO NOTHING RETURNING id INTO v_id;
    IF v_id IS NOT NULL THEN
      PERFORM private.wdp_log(v_id, 'created', NULL, CASE WHEN NEW.kind = 'adjustment' THEN 'waiting_check' ELSE 'queued' END,
        NULL, 'system', NULL, jsonb_build_object('earning_id', NEW.id, 'kind', NEW.kind, 'amount_minor', NEW.amount_minor));
    END IF;
  ELSIF NEW.kind = 'adjustment' AND NEW.amount_minor < 0 THEN
    -- A payout that is sending or unknown is left alone here: if its transfer then fails, wdp_fail_attempt parks it
    -- (adjusted_down) instead of retrying, and wdp_evaluate never sends a payout whose earning was corrected down.
    -- The base earning's payout and every earlier positive adjustment of the same base earning are parked.
    PERFORM private.wdp_lock();
    FOR v_id IN SELECT p.id FROM public.rider_payouts p
                 WHERE (p.earning_id = NEW.corrects_earning_id
                        OR p.earning_id IN (SELECT x.id FROM public.rider_earnings x
                                             WHERE x.corrects_earning_id = NEW.corrects_earning_id AND x.amount_minor > 0))
                   AND p.status IN ('queued', 'waiting_check', 'waiting_float', 'waiting_cap', 'retry_wait', 'failed_final')
                 ORDER BY p.id FOR UPDATE OF p LOOP
      UPDATE public.rider_payouts SET status = 'waiting_check', wait_reason = 'adjusted_down', next_attempt_at = NULL,
        waiting_since = COALESCE(waiting_since, now()), checked_by = NULL, checked_at = NULL, check_note = NULL, updated_at = now()
       WHERE id = v_id AND status IN ('queued', 'waiting_check', 'waiting_float', 'waiting_cap', 'retry_wait', 'failed_final');
      PERFORM private.wdp_log(v_id, 'adjusted_down', NULL, 'waiting_check', 'adjusted_down', 'system', NULL,
        jsonb_build_object('adjustment_id', NEW.id, 'amount_minor', NEW.amount_minor));
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS earnings_payout ON public.rider_earnings;
CREATE TRIGGER earnings_payout AFTER INSERT ON public.rider_earnings FOR EACH ROW EXECUTE FUNCTION private.wdp_on_earning();

-- ════════════════════════════════════════════════════════════════════════════
-- §4. Evaluate one payout: park it with a reason, or reserve the float and open one attempt
-- ════════════════════════════════════════════════════════════════════════════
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

-- ════════════════════════════════════════════════════════════════════════════
-- §5. Results
-- ════════════════════════════════════════════════════════════════════════════
-- A failed attempt (row locked, still open): release the reservation, schedule the retry or stop for the desk.
CREATE OR REPLACE FUNCTION private.wdp_fail_attempt(p_attempt_id uuid, p_reason text, p_actor_kind text) RETURNS text
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE a public.rider_payout_attempts%ROWTYPE; p public.rider_payouts%ROWTYPE; v_n integer;
BEGIN
  SELECT * INTO a FROM public.rider_payout_attempts WHERE id = p_attempt_id;
  UPDATE public.rider_payout_attempts SET status = 'failed', result_at = now(), failure_reason = left(p_reason, 300)
   WHERE id = a.id;
  INSERT INTO public.delivery_float_ledger (kind, amount_minor, attempt_id) VALUES ('release', a.amount_minor + a.fee_minor, a.id);
  SELECT * INTO p FROM public.rider_payouts WHERE id = a.payout_id;
  v_n := p.failed_attempts + 1;
  -- A cap release is for one send: a failed transfer passes the daily cap again on its next try (P3-2).
  UPDATE public.rider_payouts SET failed_attempts = v_n, cap_released_by = NULL, cap_released_at = NULL WHERE id = p.id;
  -- Corrected down while this attempt was open: no retry, a person settles it.
  IF private.wdp_corrected_down(p.id) THEN
    PERFORM private.wdp_set(p.id, 'waiting_check', 'adjusted_down', 'failed', p_actor_kind, NULL,
      jsonb_build_object('attempt_no', a.attempt_no, 'reason', left(p_reason, 300)));
    RETURN 'waiting_check';
  END IF;
  -- WD-F55 / WD-M11: retried after 5 min, then 30 min; after the 3rd failed attempt the desk takes over.
  IF v_n >= 3 THEN
    PERFORM private.wdp_set(p.id, 'failed_final', NULL, 'failed', p_actor_kind, NULL,
      jsonb_build_object('attempt_no', a.attempt_no, 'reason', left(p_reason, 300)));
    RETURN 'failed_final';
  END IF;
  PERFORM private.wdp_set(p.id, 'retry_wait', NULL, 'failed', p_actor_kind, NULL,
    jsonb_build_object('attempt_no', a.attempt_no, 'reason', left(p_reason, 300),
      'next_attempt_at', now() + CASE v_n WHEN 1 THEN interval '5 minutes' ELSE interval '30 minutes' END));
  RETURN 'retry_wait';
END;
$$;

-- Paystack's answer to the send call: accepted (keep sending, store the transfer code), rejected (a definite refusal:
-- nothing was created), unknown (timeout / server error) or otp (the account still asks for an OTP: unknown).
CREATE OR REPLACE FUNCTION private.wdp_record_initiate(p_attempt_id uuid, p_outcome text, p_transfer_code text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE a public.rider_payout_attempts%ROWTYPE; v text;
BEGIN
  IF p_outcome NOT IN ('accepted', 'rejected', 'unknown', 'otp') THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  PERFORM private.wdp_lock();
  SELECT * INTO a FROM public.rider_payout_attempts WHERE id = p_attempt_id;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  PERFORM 1 FROM public.rider_payouts WHERE id = a.payout_id FOR UPDATE;
  SELECT * INTO a FROM public.rider_payout_attempts WHERE id = p_attempt_id;
  IF p_transfer_code IS NOT NULL AND a.paystack_transfer_code IS NULL AND p_transfer_code ~ '^TRF_[A-Za-z0-9]{4,60}$' THEN
    UPDATE public.rider_payout_attempts SET paystack_transfer_code = p_transfer_code WHERE id = a.id;
  END IF;
  -- A webhook may already have answered; only an attempt still sending is moved.
  IF a.status <> 'sending' THEN RETURN jsonb_build_object('ok', true, 'status', a.status); END IF;
  IF p_outcome = 'accepted' THEN RETURN '{"ok":true,"status":"sending"}'::jsonb; END IF;
  IF p_outcome = 'rejected' THEN
    v := private.wdp_fail_attempt(a.id, COALESCE(p_reason, 'refused by Paystack'), 'system');
    RETURN jsonb_build_object('ok', true, 'status', v);
  END IF;
  UPDATE public.rider_payout_attempts SET status = 'unknown', unknown_since = now(),
    failure_reason = left(COALESCE(p_reason, p_outcome), 300) WHERE id = a.id;
  PERFORM private.wdp_set(a.payout_id, 'unknown', NULL, p_outcome, 'system', NULL,
    jsonb_build_object('attempt_no', a.attempt_no, 'reason', left(COALESCE(p_reason, p_outcome), 300)));
  RETURN '{"ok":true,"status":"unknown"}'::jsonb;
END;
$$;

-- A provider result for one reference (webhook or verify by reference). Idempotent by provider event id.
CREATE OR REPLACE FUNCTION private.wdp_apply_result(p_reference text, p_transfer_code text, p_event text, p_amount_minor bigint,
  p_provider_event_id text, p_source text, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE a public.rider_payout_attempts%ROWTYPE; p public.rider_payouts%ROWTYPE; v_outcome text; v_status text; v_id bigint;
BEGIN
  IF p_event NOT IN ('success', 'failed', 'reversed') OR p_source NOT IN ('webhook', 'verify')
     OR p_reference IS NULL OR p_provider_event_id IS NULL OR length(p_provider_event_id) NOT BETWEEN 8 AND 200 THEN
    RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
  END IF;
  PERFORM private.wdp_lock();
  IF EXISTS (SELECT 1 FROM public.rider_payout_events WHERE provider_event_id = p_provider_event_id) THEN
    RETURN '{"ok":true,"outcome":"already"}'::jsonb;
  END IF;
  SELECT * INTO a FROM public.rider_payout_attempts WHERE reference = p_reference;
  IF NOT FOUND THEN
    INSERT INTO public.rider_payout_events (provider_event_id, reference, event, source, amount_minor, transfer_code, outcome, reason)
    VALUES (p_provider_event_id, left(p_reference, 200), p_event, p_source, p_amount_minor, left(p_transfer_code, 80),
      'unknown_reference', left(p_reason, 300));
    RETURN '{"ok":true,"outcome":"unknown_reference"}'::jsonb;
  END IF;
  SELECT * INTO p FROM public.rider_payouts WHERE id = a.payout_id FOR UPDATE;
  SELECT * INTO a FROM public.rider_payout_attempts WHERE id = a.id;

  IF p_amount_minor IS NOT NULL AND p_amount_minor <> a.amount_minor THEN
    v_outcome := 'amount_mismatch';
  ELSIF p_transfer_code IS NOT NULL AND a.paystack_transfer_code IS NOT NULL AND p_transfer_code <> a.paystack_transfer_code THEN
    v_outcome := 'conflict';
  ELSIF p_event = 'success' THEN
    IF a.status IN ('sending', 'unknown') THEN
      UPDATE public.rider_payout_attempts SET status = 'success', result_at = now(), provider_event_id = p_provider_event_id,
        paystack_transfer_code = COALESCE(paystack_transfer_code, CASE WHEN p_transfer_code ~ '^TRF_[A-Za-z0-9]{4,60}$' THEN p_transfer_code END)
       WHERE id = a.id;
      PERFORM private.wdp_set(p.id, 'paid', NULL, 'paid', 'provider', NULL,
        jsonb_build_object('attempt_no', a.attempt_no, 'reference', a.reference, 'source', p_source));
      v_outcome := 'applied';
    ELSIF a.status = 'success' THEN v_outcome := 'already';
    ELSE v_outcome := 'conflict';  -- success after a confirmed failure or a reversal: a person looks.
    END IF;
  ELSIF p_event = 'failed' THEN
    IF a.status IN ('sending', 'unknown') THEN
      UPDATE public.rider_payout_attempts SET provider_event_id = p_provider_event_id WHERE id = a.id;
      v_status := private.wdp_fail_attempt(a.id, COALESCE(p_reason, 'transfer failed'), 'provider');
      v_outcome := 'applied';
    ELSIF a.status = 'failed' THEN v_outcome := 'already';
    ELSE v_outcome := 'conflict';  -- failed after success: a reversal would say so; a person looks.
    END IF;
  ELSE -- reversed
    IF a.status IN ('success', 'sending', 'unknown') THEN
      UPDATE public.rider_payout_attempts SET status = 'reversed', result_at = now(), provider_event_id = p_provider_event_id,
        failure_reason = left(COALESCE(p_reason, 'transfer reversed'), 300) WHERE id = a.id;
      -- The money came back to the account: credit the float with what this attempt reserved (WD-F55).
      INSERT INTO public.delivery_float_ledger (kind, amount_minor, attempt_id) VALUES ('reversal_credit', a.amount_minor + a.fee_minor, a.id);
      UPDATE public.rider_payouts SET checked_by = NULL, checked_at = NULL, check_note = NULL, cap_released_by = NULL,
        cap_released_at = NULL WHERE id = p.id;
      PERFORM private.wdp_set(p.id, 'reversed', NULL, 'reversed', 'provider', NULL,
        jsonb_build_object('attempt_no', a.attempt_no, 'reason', left(p_reason, 300)));
      -- Never re-sent on its own: back to a desk check, then a new attempt.
      PERFORM private.wdp_set(p.id, 'waiting_check', 'reversed', 'wait', 'system', NULL, '{}'::jsonb);
      v_outcome := 'applied';
    ELSIF a.status = 'reversed' THEN v_outcome := 'already';
    ELSE v_outcome := 'conflict';
    END IF;
  END IF;
  INSERT INTO public.rider_payout_events (provider_event_id, reference, attempt_id, event, source, amount_minor, transfer_code, outcome, reason)
  VALUES (p_provider_event_id, a.reference, a.id, p_event, p_source, p_amount_minor, left(p_transfer_code, 80), v_outcome,
    left(p_reason, 300)) RETURNING id INTO v_id;
  IF v_outcome IN ('amount_mismatch', 'conflict') THEN
    PERFORM private.wdp_log(p.id, 'provider_' || v_outcome, p.status, p.status, p_event, 'provider', NULL,
      jsonb_build_object('event_id', v_id, 'attempt_no', a.attempt_no));
  END IF;
  RETURN jsonb_build_object('ok', true, 'outcome', v_outcome, 'payout_id', p.id);
END;
$$;

-- Attempts with no answer: 'sending' for 10 minutes becomes 'unknown' (WD-M11); returns the ones to verify by
-- reference (unknown and not verified in the last 5 minutes are all returned; the caller verifies each).
CREATE OR REPLACE FUNCTION private.wdp_stale(p_limit integer) RETURNS TABLE (attempt_id uuid, reference text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record;
BEGIN
  PERFORM private.wdp_lock();
  FOR r IN SELECT a.id, a.payout_id, a.attempt_no FROM public.rider_payout_attempts a
            WHERE a.status = 'sending' AND a.sent_at < now() - interval '10 minutes' ORDER BY a.sent_at LIMIT p_limit LOOP
    PERFORM 1 FROM public.rider_payouts WHERE id = r.payout_id FOR UPDATE;
    UPDATE public.rider_payout_attempts SET status = 'unknown', unknown_since = now(),
      failure_reason = 'no result within 10 minutes' WHERE id = r.id AND status = 'sending';
    PERFORM private.wdp_set(r.payout_id, 'unknown', NULL, 'no_result', 'system', NULL, jsonb_build_object('attempt_no', r.attempt_no));
  END LOOP;
  -- Rotate: an attempt handed out in the last 5 minutes waits, and the least recently checked go first, so a few
  -- attempts Paystack cannot answer never hide the others.
  RETURN QUERY WITH picked AS (
      SELECT a.id FROM public.rider_payout_attempts a
       WHERE a.status = 'unknown' AND (a.verify_checked_at IS NULL OR a.verify_checked_at <= now() - interval '5 minutes')
       ORDER BY a.verify_checked_at NULLS FIRST, a.unknown_since, a.id LIMIT p_limit)
    UPDATE public.rider_payout_attempts u SET verify_checked_at = now() FROM picked WHERE u.id = picked.id
    RETURNING u.id, u.reference;
END;
$$;

-- Payouts the worker should look at, oldest first (after a top-up the oldest waiting payout goes first). A parked
-- payout comes back only once what parked it may have changed, so parked payouts never fill the batch and starve
-- newer ones: the hold is cleared, an account exists, the bank-change hold is over, the float now covers it, or
-- (balance_short, which only the live balance can answer) 5 minutes have passed since it was last looked at.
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

-- ════════════════════════════════════════════════════════════════════════════
-- §6. Admin actions (step-up 'delivery_desk_action', target = the payout or top-up id)
-- ════════════════════════════════════════════════════════════════════════════
-- p_action: 'check' (a desk check: first jobs, the rider's daily cap, a positive adjustment, a reversal)
--           'reopen' (after failed_final: one new attempt after the check)
--           'release_cap' (Owner Q1 = B: send a payout parked at the daily cap; it may go over the cap)
CREATE OR REPLACE FUNCTION private.wdp_admin(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_payout_id uuid,
  p_action text, p_note text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE p public.rider_payouts%ROWTYPE; v_note text := pg_catalog.btrim(COALESCE(p_note, '')); v_involved uuid[]; v_maker uuid;
  v_today bigint; v_details jsonb;
BEGIN
  IF p_admin_id IS NULL OR p_payout_id IS NULL OR p_action NOT IN ('check', 'reopen', 'release_cap') THEN
    RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
  END IF;
  IF length(v_note) NOT BETWEEN 3 AND 300 THEN RETURN '{"ok":false,"reason":"note_required"}'::jsonb; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_desk_action', p_payout_id::text,
    '{"action":' || to_json('payout_' || p_action)::text || ',"note":' || to_json(v_note)::text
    || ',"payout_id":' || to_json(p_payout_id::text)::text || '}');
  PERFORM private.wdp_lock();
  SELECT * INTO p FROM public.rider_payouts WHERE id = p_payout_id FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  -- Two-person rule (AT-27b): never an admin who assigned, confirmed or delivered the job by phone, nor the admin who
  -- created the adjustment being paid or adjusted this earning (Owner Q1 = B).
  SELECT w.involved_admins INTO v_involved FROM public.waaiio_delivery_jobs w WHERE w.job_id = p.job_id;
  SELECT e.created_by INTO v_maker FROM public.rider_earnings e WHERE e.id = p.earning_id;
  IF p_admin_id = ANY (COALESCE(v_involved, '{}'::uuid[])) OR p_admin_id IS NOT DISTINCT FROM v_maker
     OR EXISTS (SELECT 1 FROM public.rider_earnings c WHERE c.corrects_earning_id = p.earning_id AND c.created_by = p_admin_id) THEN
    RETURN '{"ok":false,"reason":"same_admin"}'::jsonb;
  END IF;
  IF p_action = 'check' THEN
    -- adjusted_down is never cleared here: the payout's amount is the original job pay, so a person settles it.
    IF p.status <> 'waiting_check' OR p.wait_reason NOT IN ('first_jobs', 'rider_daily_cap', 'adjustment', 'reversed') THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'not_checkable', 'status', p.status, 'wait_reason', p.wait_reason);
    END IF;
  ELSIF p_action = 'release_cap' THEN
    IF p.status <> 'waiting_cap' THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'not_capped', 'status', p.status);
    END IF;
  ELSIF p.status <> 'failed_final' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_failed_final', 'status', p.status);
  END IF;
  IF p_action = 'release_cap' THEN
    -- Not a desk check: the payout still passes every other guard (float, balance, account) when it is sent.
    UPDATE public.rider_payouts SET cap_released_by = p_admin_id, cap_released_at = now() WHERE id = p.id;
  ELSE
    UPDATE public.rider_payouts SET checked_by = p_admin_id, checked_at = now(), check_note = v_note WHERE id = p.id;
  END IF;
  v_today := private.wdp_platform_today();
  v_details := jsonb_build_object('admin_id', p_admin_id, 'note', v_note, 'step_up_id', p_step_up_id, 'was', p.status,
    'wait_reason', p.wait_reason, 'amount_minor', p.amount_minor, 'platform_today_minor', v_today,
    'platform_daily_cap_minor', private.wdp_num('payout_platform_daily_cap_minor'));
  PERFORM private.wdp_set(p.id, 'queued', NULL, 'admin_' || p_action, 'admin', p_admin_id,
    jsonb_build_object('note', v_note, 'step_up_id', p_step_up_id, 'was', p.wait_reason, 'amount_minor', p.amount_minor,
      'platform_today_minor', v_today));
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_payout_' || p_action, 'rider_payout', p.id,
    v_details);
  RETURN '{"ok":true,"status":"queued"}'::jsonb;
END;
$$;

-- WD-M12 (ii): one admin records money moved into the rider-payout account (bank reference); a different admin approves
-- it into the float ledger, or rejects it.
CREATE OR REPLACE FUNCTION private.wdp_top_up(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_action text,
  p_top_up_id uuid, p_amount_minor bigint, p_bank_reference text, p_note text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE t public.delivery_float_top_ups%ROWTYPE; v_note text := pg_catalog.btrim(COALESCE(p_note, ''));
  v_ref text := pg_catalog.btrim(COALESCE(p_bank_reference, '')); v_id uuid;
BEGIN
  IF p_admin_id IS NULL OR p_action NOT IN ('record', 'approve', 'reject') THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  IF length(v_note) NOT BETWEEN 3 AND 300 THEN RETURN '{"ok":false,"reason":"note_required"}'::jsonb; END IF;
  IF p_action = 'record' THEN
    IF p_amount_minor IS NULL OR p_amount_minor <= 0 OR p_amount_minor > 10000000000 OR v_ref !~ '^[A-Za-z0-9/_.:-]{4,80}$' THEN
      RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
    END IF;
    PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_desk_action', 'float',
      '{"action":"float_top_up_record","amount_minor":' || p_amount_minor::text || ',"bank_reference":' || to_json(v_ref)::text
      || ',"note":' || to_json(v_note)::text || '}');
    PERFORM private.wdp_lock();
    IF EXISTS (SELECT 1 FROM public.delivery_float_top_ups WHERE bank_reference = v_ref) THEN
      RETURN '{"ok":false,"reason":"duplicate_reference"}'::jsonb;
    END IF;
    INSERT INTO public.delivery_float_top_ups (amount_minor, bank_reference, note, recorded_by, record_step_up_id)
    VALUES (p_amount_minor, v_ref, v_note, p_admin_id, p_step_up_id) RETURNING id INTO v_id;
    INSERT INTO public.rider_payout_log (top_up_id, action, to_status, actor_kind, actor_id, details)
    VALUES (v_id, 'top_up_recorded', 'awaiting_approval', 'admin', p_admin_id,
      jsonb_build_object('amount_minor', p_amount_minor, 'bank_reference', v_ref, 'note', v_note));
    INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_float_top_up_record', 'delivery_float_top_up', v_id,
      jsonb_build_object('admin_id', p_admin_id, 'amount_minor', p_amount_minor, 'bank_reference', v_ref, 'step_up_id', p_step_up_id));
    RETURN jsonb_build_object('ok', true, 'top_up_id', v_id);
  END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_desk_action', COALESCE(p_top_up_id::text, ''),
    '{"action":' || to_json('float_top_up_' || p_action)::text || ',"note":' || to_json(v_note)::text
    || ',"top_up_id":' || to_json(p_top_up_id::text)::text || '}');
  PERFORM private.wdp_lock();
  SELECT * INTO t FROM public.delivery_float_top_ups WHERE id = p_top_up_id FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  IF t.status <> 'awaiting_approval' THEN RETURN jsonb_build_object('ok', false, 'reason', 'already_decided'); END IF;
  IF t.recorded_by = p_admin_id THEN RETURN '{"ok":false,"reason":"same_admin"}'::jsonb; END IF;
  UPDATE public.delivery_float_top_ups SET status = CASE WHEN p_action = 'approve' THEN 'approved' ELSE 'rejected' END,
    decided_by = p_admin_id, decided_at = now(), decide_note = v_note, decide_step_up_id = p_step_up_id WHERE id = t.id;
  IF p_action = 'approve' THEN
    INSERT INTO public.delivery_float_ledger (kind, amount_minor, top_up_id) VALUES ('top_up', t.amount_minor, t.id);
  END IF;
  INSERT INTO public.rider_payout_log (top_up_id, action, from_status, to_status, actor_kind, actor_id, details)
  VALUES (t.id, 'top_up_' || p_action, 'awaiting_approval', CASE WHEN p_action = 'approve' THEN 'approved' ELSE 'rejected' END,
    'admin', p_admin_id, jsonb_build_object('note', v_note, 'amount_minor', t.amount_minor));
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_float_top_up_' || p_action,
    'delivery_float_top_up', t.id, jsonb_build_object('admin_id', p_admin_id, 'amount_minor', t.amount_minor, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('ok', true, 'status', CASE WHEN p_action = 'approve' THEN 'approved' ELSE 'rejected' END,
    'float_available_minor', private.wdp_float_available());
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §7. Reads: the admin summary, the rider statement (MY PAY), notices, stop-condition probes
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION private.wdp_summary() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'enabled', private.wdp_on(),
    'float_available_minor', private.wdp_float_available(),
    'float_low_water_minor', private.wdp_num('float_low_water_minor'),
    'platform_today_minor', private.wdp_platform_today(),
    'platform_daily_cap_minor', private.wdp_num('payout_platform_daily_cap_minor'),
    'by_status', COALESCE((SELECT jsonb_object_agg(status, n) FROM (SELECT status, count(*) AS n FROM public.rider_payouts GROUP BY status) s), '{}'::jsonb),
    'top_ups_awaiting', (SELECT count(*) FROM public.delivery_float_top_ups WHERE status = 'awaiting_approval'),
    -- Negative adjustments of pay already sent: a person decides (riders never owe a balance).
    'adjusted_after_paid', (SELECT count(*) FROM public.rider_earnings e JOIN public.rider_payouts x ON x.earning_id = e.corrects_earning_id
                             WHERE e.kind = 'adjustment' AND e.amount_minor < 0 AND x.status = 'paid'))
$$;

-- WD-F57 "MY PAY": a rider's own payouts today and this week (city time). Only the rider's own rows: looked up by
-- the phone the message came from.
CREATE OR REPLACE FUNCTION private.wdp_statement(p_phone text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_rider uuid; v_tz text; v_rows jsonb; v_account jsonb;
BEGIN
  SELECT r.id INTO v_rider FROM public.riders r JOIN public.rider_pool_members m ON m.rider_id = r.id
   WHERE r.phone = p_phone AND m.status IN ('approved', 'paused', 'suspended', 'removed');
  IF v_rider IS NULL THEN RETURN NULL; END IF;
  SELECT c.timezone INTO v_tz FROM public.rider_pool_members m JOIN public.delivery_cities c ON c.id = m.city_id WHERE m.rider_id = v_rider;
  v_tz := COALESCE(v_tz, 'Africa/Lagos');
  SELECT COALESCE(jsonb_agg(jsonb_build_object('amount_minor', x.amount_minor, 'kind', x.kind, 'status', x.status,
           'wait_reason', x.wait_reason, 'order_ref', o.reference_code, 'earned_at', x.earned_at,
           'today', (x.earned_at AT TIME ZONE v_tz)::date = (now() AT TIME ZONE v_tz)::date,
           'reference', (SELECT a.reference FROM public.rider_payout_attempts a WHERE a.payout_id = x.id ORDER BY a.attempt_no DESC LIMIT 1))
           ORDER BY x.earned_at DESC), '[]'::jsonb)
    INTO v_rows
    FROM public.rider_payouts x JOIN public.delivery_jobs j ON j.id = x.job_id LEFT JOIN public.orders o ON o.id = j.order_id
   WHERE x.rider_id = v_rider
     AND (x.earned_at AT TIME ZONE v_tz)::date >= date_trunc('week', now() AT TIME ZONE v_tz)::date;
  -- The account pay goes to (W-D68 "check your bank details with 'MY PAY'"): bank and last 4 digits only.
  SELECT jsonb_build_object('bank_name', a.bank_name, 'last4', a.account_last4, 'status', a.status,
           'hold_until', CASE WHEN a.status = 'on_hold' THEN a.hold_until END)
    INTO v_account
    FROM public.rider_payout_accounts a
   WHERE a.rider_id = v_rider AND a.status IN ('active', 'on_hold')
   ORDER BY (a.status = 'active') DESC, a.created_at DESC LIMIT 1;
  RETURN jsonb_build_object('payouts', v_rows, 'account', v_account);
END;
$$;

-- Claim one rider notice (W-D67 paid / W-D67a waiting / W-D68 failed) and return what it needs; NULL when already
-- claimed or not applicable. 'waiting' is sent once per payout, and only for a desk check (W-D67a says "by 9am"), never for the daily cap (an admin's release has no time).
CREATE OR REPLACE FUNCTION private.wdp_claim_notice(p_payout_id uuid, p_kind text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE p public.rider_payouts%ROWTYPE; a public.rider_payout_attempts%ROWTYPE; acc public.rider_payout_accounts%ROWTYPE;
  v_no integer; v_phone text; v_ref text;
BEGIN
  SELECT * INTO p FROM public.rider_payouts WHERE id = p_payout_id;
  IF NOT FOUND OR p_kind NOT IN ('paid', 'waiting', 'failed') THEN RETURN NULL; END IF;
  SELECT * INTO a FROM public.rider_payout_attempts WHERE payout_id = p.id ORDER BY attempt_no DESC LIMIT 1;
  IF p_kind = 'paid' AND (p.status <> 'paid' OR a.status IS DISTINCT FROM 'success') THEN RETURN NULL; END IF;
  -- W-D68 says "We'll try again": never for a payout parked because its pay was corrected down.
  IF p_kind = 'failed' AND (a.status IS DISTINCT FROM 'failed' OR p.wait_reason IS NOT DISTINCT FROM 'adjusted_down') THEN RETURN NULL; END IF;
  IF p_kind = 'waiting' AND NOT (p.status IN ('waiting_check', 'waiting_cap')
       AND COALESCE(p.wait_reason, '') IN ('two_person', 'first_jobs', 'rider_daily_cap', 'adjustment', 'reversed')) THEN
    RETURN NULL;
  END IF;
  v_no := CASE WHEN p_kind = 'waiting' THEN 0 ELSE a.attempt_no END;
  INSERT INTO public.rider_payout_notices (payout_id, kind, attempt_no) VALUES (p.id, p_kind, v_no) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT phone INTO v_phone FROM public.riders WHERE id = p.rider_id;
  SELECT o.reference_code INTO v_ref FROM public.delivery_jobs j JOIN public.orders o ON o.id = j.order_id WHERE j.id = p.job_id;
  IF a.payout_account_id IS NOT NULL THEN SELECT * INTO acc FROM public.rider_payout_accounts WHERE id = a.payout_account_id; END IF;
  RETURN jsonb_build_object('phone', v_phone, 'amount_minor', p.amount_minor, 'order_ref', v_ref, 'bank_name', acc.bank_name,
    'account_last4', acc.account_last4, 'reference', a.reference);
END;
$$;

-- Stop-condition probes for the desk (SC3: not paid 24 h after it was earned, other than the bank hold; SC9: waiting for
-- the float more than 2 hours while the desk is open). The automatic pause itself is PR-5b's stop machinery.
CREATE OR REPLACE FUNCTION private.wdp_stop_probe() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'sc3', COALESCE((SELECT jsonb_agg(id ORDER BY earned_at) FROM public.rider_payouts
                      WHERE status NOT IN ('paid') AND earned_at < now() - interval '24 hours'
                        AND COALESCE(wait_reason, '') <> 'bank_hold'), '[]'::jsonb),
    'sc9', COALESCE((SELECT jsonb_agg(x.id ORDER BY x.waiting_since) FROM public.rider_payouts x
                      WHERE x.status = 'waiting_float' AND x.waiting_since < now() - interval '2 hours'
                        AND EXISTS (SELECT 1 FROM public.delivery_cities c
                                     WHERE c.slug = 'lagos'
                                       AND extract(hour FROM now() AT TIME ZONE c.timezone) * 60 + extract(minute FROM now() AT TIME ZONE c.timezone)
                                           BETWEEN private.wdp_num('desk_open_minute') AND private.wdp_num('desk_close_minute') - 1)), '[]'::jsonb))
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- Grants and service_role wrappers
-- ════════════════════════════════════════════════════════════════════════════
REVOKE ALL ON FUNCTION private.wd_setting_problem(text, jsonb), private.wdp_frozen(), private.wdp_row_guard(), private.wdp_lock(),
  private.wdp_num(text), private.wdp_on(), private.wdp_float_available(), private.wdp_platform_today(), private.wdp_corrected_down(uuid),
  private.wdp_log(uuid, text, text, text, text, text, uuid, jsonb), private.wdp_set(uuid, text, text, text, text, uuid, jsonb),
  private.wdp_on_earning(), private.wdp_fail_attempt(uuid, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.wdp_evaluate(uuid, bigint), private.wdp_record_initiate(uuid, text, text, text),
  private.wdp_apply_result(text, text, text, bigint, text, text, text), private.wdp_stale(integer), private.wdp_due(integer),
  private.wdp_admin(uuid, text, uuid, uuid, text, text), private.wdp_top_up(uuid, text, uuid, text, uuid, bigint, text, text),
  private.wdp_summary(), private.wdp_statement(text), private.wdp_claim_notice(uuid, text), private.wdp_stop_probe()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.wdp_evaluate(uuid, bigint), private.wdp_record_initiate(uuid, text, text, text),
  private.wdp_apply_result(text, text, text, bigint, text, text, text), private.wdp_stale(integer), private.wdp_due(integer),
  private.wdp_admin(uuid, text, uuid, uuid, text, text), private.wdp_top_up(uuid, text, uuid, text, uuid, bigint, text, text),
  private.wdp_summary(), private.wdp_statement(text), private.wdp_claim_notice(uuid, text), private.wdp_stop_probe()
  TO service_role;

CREATE OR REPLACE FUNCTION public.svc_wdp_evaluate(p_payout_id uuid, p_balance_minor bigint) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdp_evaluate(p_payout_id, p_balance_minor) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdp_record_initiate(p_attempt_id uuid, p_outcome text, p_transfer_code text, p_reason text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdp_record_initiate(p_attempt_id, p_outcome, p_transfer_code, p_reason) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdp_apply_result(p_reference text, p_transfer_code text, p_event text, p_amount_minor bigint,
  p_provider_event_id text, p_source text, p_reason text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdp_apply_result(p_reference, p_transfer_code, p_event, p_amount_minor, p_provider_event_id, p_source, p_reason) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdp_stale(p_limit integer) RETURNS TABLE (attempt_id uuid, reference text)
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT * FROM private.wdp_stale(p_limit) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdp_due(p_limit integer) RETURNS SETOF uuid
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdp_due(p_limit) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdp_admin(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_payout_id uuid,
  p_action text, p_note text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdp_admin(p_admin_id, p_session_id, p_step_up_id, p_payout_id, p_action, p_note) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdp_top_up(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_action text,
  p_top_up_id uuid, p_amount_minor bigint, p_bank_reference text, p_note text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdp_top_up(p_admin_id, p_session_id, p_step_up_id, p_action, p_top_up_id, p_amount_minor, p_bank_reference, p_note) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdp_summary() RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdp_summary() $function$;
CREATE OR REPLACE FUNCTION public.svc_wdp_statement(p_phone text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdp_statement(p_phone) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdp_claim_notice(p_payout_id uuid, p_kind text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdp_claim_notice(p_payout_id, p_kind) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdp_stop_probe() RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdp_stop_probe() $function$;

REVOKE ALL ON FUNCTION public.svc_wdp_evaluate(uuid, bigint), public.svc_wdp_record_initiate(uuid, text, text, text),
  public.svc_wdp_apply_result(text, text, text, bigint, text, text, text), public.svc_wdp_stale(integer), public.svc_wdp_due(integer),
  public.svc_wdp_admin(uuid, text, uuid, uuid, text, text), public.svc_wdp_top_up(uuid, text, uuid, text, uuid, bigint, text, text),
  public.svc_wdp_summary(), public.svc_wdp_statement(text), public.svc_wdp_claim_notice(uuid, text), public.svc_wdp_stop_probe()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_wdp_evaluate(uuid, bigint), public.svc_wdp_record_initiate(uuid, text, text, text),
  public.svc_wdp_apply_result(text, text, text, bigint, text, text, text), public.svc_wdp_stale(integer), public.svc_wdp_due(integer),
  public.svc_wdp_admin(uuid, text, uuid, uuid, text, text), public.svc_wdp_top_up(uuid, text, uuid, text, uuid, bigint, text, text),
  public.svc_wdp_summary(), public.svc_wdp_statement(text), public.svc_wdp_claim_notice(uuid, text), public.svc_wdp_stop_probe()
  TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- Verify
-- ════════════════════════════════════════════════════════════════════════════
DO $m624_verify$
DECLARE r record; t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rider_payouts', 'rider_payout_attempts', 'rider_payout_events', 'rider_payout_log',
                           'rider_payout_notices', 'delivery_float_top_ups', 'delivery_float_ledger'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass)
       OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t)
       OR has_table_privilege('anon', 'public.' || t, 'SELECT') OR has_table_privilege('authenticated', 'public.' || t, 'SELECT')
       OR has_table_privilege('service_role', 'public.' || t, 'INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'M624: public.% must be RLS on, no policy, service_role SELECT only', t;
    END IF;
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace AND p.proname LIKE 'wdp\_%' LOOP
    IF r.proconfig IS DISTINCT FROM ARRAY['search_path=""']
       OR has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M624: % must have search_path '''' and no anon/authenticated EXECUTE', r.sig;
    END IF;
    IF NOT r.prosecdef AND has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M624: helper % must have no app-role EXECUTE', r.sig;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM public.delivery_operational_settings WHERE key IN ('payout_platform_daily_cap_minor',
       'float_low_water_minor', 'payout_max_transfer_minor', 'payout_transfer_fee_minor') AND rule = 'owner_only') <> 4 THEN
    RAISE EXCEPTION 'M624: payout settings missing';
  END IF;
  IF private.wd_setting_problem('payout_platform_daily_cap_minor', '100000000'::jsonb) IS NOT NULL
     OR private.wd_setting_problem('payout_platform_daily_cap_minor', '-1'::jsonb) IS DISTINCT FROM 'out_of_range'
     OR private.wd_setting_problem('waaiio_delivery_rider_signup_enabled', 'true'::jsonb) IS NOT NULL
     OR private.wd_setting_problem('min_rider_age', '17'::jsonb) IS DISTINCT FROM 'out_of_range' THEN
    RAISE EXCEPTION 'M624: wd_setting_problem is wrong';
  END IF;
END $m624_verify$;

COMMIT;
