-- M688 (rebuild of the parked M688): Waaiio Delivery PR-5b — desk alerts, stop conditions, the daily reconciliation and
-- the Owner report (switched off). Reconstructed fresh on current main; the earlier M688 (PR #1372) was never merged.
-- Requirements waaiio-delivery r3.1 §10b PR-5 (private Owner work folder), second half (coordinator split, 2026-12-14):
-- WD-F37, WD-S12, WD-S13, F38 (customer "Report a problem" intake), §10a SC1, SC2, SC4–SC8 and the daily Owner report;
-- AT-18 (desk alert part), AT-29, AT-30, SC-T1, SC-T2, SC-T3. SC3 and SC9 (payouts, float) and the earnings and float
-- legs of SC1 belong to PR-6.
--
-- Everything stays OFF: alerts are raised only by Waaiio Delivery jobs (M617), which exist only while the platform
-- switch `waaiio_delivery_enabled` is on. Nothing here reads the rider sign-up switch (coordinator rule, #1368).
--
-- §1  The step-up list takes two actions: 'delivery_stop_clear' (restarting after a stop needs the Owner's recorded OK)
--     and 'delivery_report_settings' (the email address and time for the Owner report and the alert email backup).
-- §2  New tables, deny-all RLS, service_role SELECT only, written by the functions below only:
--     waaiio_delivery_alert_numbers (an admin's WhatsApp number for alerts, verified by a one-time code, opt-in),
--     waaiio_delivery_desk_alerts (one row per alert; email backup state), waaiio_delivery_alert_sends (one WhatsApp
--     send per opted-in admin), waaiio_delivery_stops (SC records: who, why, when, and the Owner OK that cleared it),
--     waaiio_delivery_reconciliations (the daily SC1 check), waaiio_delivery_owner_reports (one per day),
--     waaiio_delivery_report_settings (one row: email address, send time, time zone; all empty).
--     Owner decision 2026-12-14: the address and time are settings with no default recipient. Until they are set no
--     email is sent (not the report, not an alert's email backup); stops are still recorded and alerted on the desk
--     and by WhatsApp. Nothing in code names a recipient.
-- §3  Alerts: a trigger on the M617 job timeline raises an alert for the WD-F37 events; a stop raises "pilot paused".
-- §4  Stops: SC4, SC5, SC6 are checked by the timer; SC2, SC7, SC8 are a desk switch; SC1 is the reconciliation. An open
--     stop is a quote blocker ('paused') in private.wd_quote_context (restated from M603 with that one line added);
--     live jobs finish. Clearing a stop needs a step-up and the Owner's recorded OK.
-- §5  The customer's "Report a problem" (W-D31, Owner decision 2026-12-14 option A): after "delivered" on a pool job,
--     one more message (wd_customer_report_offer: "Anything wrong with order {ref}?" with one [Report a problem]
--     button) goes inside the customer's 24-hour window only; the answer is a timeline event, a desk task and an alert.
--     The desk opens the claim.
-- §6  The daily reconciliation (SC1) and the Owner report figures.
--
-- DB-001/DB-002/DB-006: definers in private with search_path ''; helpers INVOKER with no app-role EXECUTE; service_role
-- reaches the definers only through public.svc_wda_* / svc_wds_* wrappers (SECURITY INVOKER). No extension call.
-- ROLLBACK: docs/ops/688-waaiio-delivery-alerts-stops-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- Drift pin: wd_quote_context must be exactly M603's body or M688's, so a re-run changes nothing and a changed install
-- is refused, not overwritten.
DO $m618_pins$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'private'::regnamespace AND p.proname = 'wd_quote_context'
                   AND md5(p.prosrc) IN ('56a46c663aca7eee3ed0f0ace8731cd3', '3d0a09c89713a8a0a66be87021495410')) THEN
    RAISE EXCEPTION 'M688: private.wd_quote_context drift (expected the M603 body)';
  END IF;
  IF to_regclass('public.waaiio_delivery_job_events') IS NULL THEN
    RAISE EXCEPTION 'M688 needs M617 (waaiio_delivery_job_events)';
  END IF;
END
$m618_pins$;

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Step-up action types: the M617 list plus 'delivery_stop_clear' and 'delivery_report_settings'.
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.admin_step_up_authorizations
  DROP CONSTRAINT IF EXISTS admin_step_up_authorizations_action_type_check;
-- The full current list (as M682 left it) plus the two new M688 actions, so no existing step-up action is dropped.
ALTER TABLE public.admin_step_up_authorizations
  ADD CONSTRAINT admin_step_up_authorizations_action_type_check
  CHECK (action_type IN (
    'payout_approve','payout_reject','payout_generate','payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject','reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension','business_status','channel_change_execute',
    'passkey_approve','passkey_remove','customer_suspension','admin_broadcast','subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout','payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve','refund_request_decide',
    'reply_topup','reply_rate_set','reply_rate_remove','delivery_tariff_create','delivery_setting_change','delivery_rider_bank_approve',
    'delivery_rider_adjust','delivery_rider_approve','delivery_refund','delivery_desk_action','late_payment_hand_close','late_payment_reclassify','late_payment_custody_correct',
    'titan_dva_test_configure','titan_dva_shop_enrollment','titan_dva_test_rollout','titan_dva_refund_reserve','titan_dva_test_authorize_held_recovery','titan_dva_test_reconcile_held','titan_dva_test_repair_confirmation',
    'genuine_group_member_invite','genuine_group_close','delivery_stop_clear','delivery_report_settings'));

-- ════════════════════════════════════════════════════════════════════════════
-- §2. Tables
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.waaiio_delivery_alert_numbers (
  admin_user_id uuid PRIMARY KEY,
  phone text NOT NULL CHECK (phone ~ '^[1-9][0-9]{7,14}$'),
  verified_at timestamptz,
  opted_in boolean NOT NULL DEFAULT false,
  -- The one-time code is kept only as its sha256; 10 minutes, 5 tries, a new code at most once a minute.
  code_hash text CHECK (code_hash IS NULL OR code_hash ~ '^[0-9a-f]{64}$'),
  code_sent_at timestamptz,
  code_tries integer NOT NULL DEFAULT 0 CHECK (code_tries BETWEEN 0 AND 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT waaiio_delivery_alert_numbers_opt_in_verified CHECK (NOT opted_in OR verified_at IS NOT NULL)
);
COMMENT ON TABLE public.waaiio_delivery_alert_numbers IS
  'M688 WD-F37 (b), WD-S12: an admin''s WhatsApp number for desk alerts. Alerts go only to opted-in numbers verified by a one-time code.';

CREATE TABLE IF NOT EXISTS public.waaiio_delivery_desk_alerts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event text NOT NULL CHECK (event IN ('new_job', 'released', 'no_rider', 'rider_lost', 'code_locked', 'problem_reported',
    'pilot_paused')),
  -- One alert per timeline event or per stop.
  dedup_key text NOT NULL UNIQUE CHECK (dedup_key ~ '^(ev|stop):[0-9a-f-]{1,40}$'),
  job_id uuid REFERENCES public.delivery_jobs(id) ON DELETE RESTRICT,
  stop_id uuid,
  city_id uuid REFERENCES public.delivery_cities(id),
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  -- (c) email backup to the admin alert address.
  -- 'skipped': no address was set within an hour of the alert (it is not emailed later, as a flood).
  email_state text NOT NULL DEFAULT 'pending' CHECK (email_state IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
  email_lease_until timestamptz,
  email_attempts integer NOT NULL DEFAULT 0 CHECK (email_attempts BETWEEN 0 AND 10),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT waaiio_delivery_desk_alerts_subject CHECK ((job_id IS NULL) <> (stop_id IS NULL))
);
CREATE INDEX IF NOT EXISTS waaiio_delivery_desk_alerts_recent ON public.waaiio_delivery_desk_alerts (created_at DESC);
CREATE INDEX IF NOT EXISTS waaiio_delivery_desk_alerts_email ON public.waaiio_delivery_desk_alerts (id)
  WHERE email_state IN ('pending', 'sending');
COMMENT ON TABLE public.waaiio_delivery_desk_alerts IS
  'M688 WD-F37: one desk alert (dashboard live list, WhatsApp to opted-in on-call admins, email backup).';

CREATE TABLE IF NOT EXISTS public.waaiio_delivery_alert_sends (
  alert_id bigint NOT NULL REFERENCES public.waaiio_delivery_desk_alerts(id) ON DELETE RESTRICT,
  admin_user_id uuid NOT NULL,
  phone text NOT NULL CHECK (phone ~ '^[1-9][0-9]{7,14}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  meta_message_id text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (alert_id, admin_user_id)
);
CREATE INDEX IF NOT EXISTS waaiio_delivery_alert_sends_due ON public.waaiio_delivery_alert_sends (created_at)
  WHERE status IN ('pending', 'sending');
COMMENT ON TABLE public.waaiio_delivery_alert_sends IS
  'M688 WD-S12/S13: one WhatsApp alert to one admin, a platform send on Waaiio''s number (template waaiio_delivery_desk_alert), never charged to a shop.';

CREATE TABLE IF NOT EXISTS public.waaiio_delivery_stops (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code IN ('SC1', 'SC2', 'SC4', 'SC5', 'SC6', 'SC7', 'SC8')),
  kind text NOT NULL CHECK (kind IN ('automatic', 'manual')),
  -- NULL: every city (the pilot is Lagos only, OL1).
  city_id uuid REFERENCES public.delivery_cities(id),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  started_by uuid,
  started_at timestamptz NOT NULL DEFAULT now(),
  cleared_at timestamptz,
  cleared_by uuid,
  clear_reason text CHECK (clear_reason IS NULL OR length(btrim(clear_reason)) BETWEEN 3 AND 500),
  owner_ok_ref text CHECK (owner_ok_ref IS NULL OR length(btrim(owner_ok_ref)) BETWEEN 3 AND 200),
  clear_step_up_id uuid UNIQUE,
  CONSTRAINT waaiio_delivery_stops_manual_actor CHECK (kind = 'automatic' OR started_by IS NOT NULL),
  CONSTRAINT waaiio_delivery_stops_kind_code CHECK ((kind = 'manual') = (code IN ('SC2', 'SC7', 'SC8'))),
  CONSTRAINT waaiio_delivery_stops_cleared CHECK (
    (cleared_at IS NULL AND cleared_by IS NULL AND clear_reason IS NULL AND owner_ok_ref IS NULL AND clear_step_up_id IS NULL)
    OR (cleared_at IS NOT NULL AND cleared_by IS NOT NULL AND clear_reason IS NOT NULL AND owner_ok_ref IS NOT NULL
        AND clear_step_up_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS waaiio_delivery_stops_one_open ON public.waaiio_delivery_stops
  (code, COALESCE(city_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE cleared_at IS NULL;
COMMENT ON TABLE public.waaiio_delivery_stops IS
  'M688 §10a stop conditions: while a row is open, Waaiio Delivery quotes stop (live jobs finish). Cleared only with a step-up and the Owner''s recorded OK.';

CREATE TABLE IF NOT EXISTS public.waaiio_delivery_reconciliations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  checked_at timestamptz NOT NULL DEFAULT now(),
  -- Cumulative to checked_at, in kobo.
  ledger_fee_minor bigint NOT NULL,
  payments_delivery_minor bigint NOT NULL,
  ledger_refunded_minor bigint NOT NULL,
  refunds_success_minor bigint NOT NULL,
  mismatch boolean NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  stop_id uuid REFERENCES public.waaiio_delivery_stops(id)
);
CREATE INDEX IF NOT EXISTS waaiio_delivery_reconciliations_recent ON public.waaiio_delivery_reconciliations (checked_at DESC);
COMMENT ON TABLE public.waaiio_delivery_reconciliations IS
  'M688 SC1: the daily check that the delivery ledger equals the successful payments'' delivery parts and the successful delivery refunds, to the kobo. Earnings/float legs: PR-6.';

CREATE TABLE IF NOT EXISTS public.waaiio_delivery_owner_reports (
  day date PRIMARY KEY,
  body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
  claimed_at timestamptz,
  sent_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.waaiio_delivery_owner_reports IS
  'M688: the daily Waaiio Delivery report to the Owner, once per day in the report time zone.';

CREATE TABLE IF NOT EXISTS public.waaiio_delivery_report_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  -- No default recipient (Owner decision 2026-12-14): NULL means no email is sent.
  email text CHECK (email IS NULL OR (length(email) BETWEEN 6 AND 254 AND email ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$')),
  send_minute integer CHECK (send_minute IS NULL OR send_minute BETWEEN 0 AND 1439),
  timezone text,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT waaiio_delivery_report_settings_time CHECK ((send_minute IS NULL) = (timezone IS NULL))
);
INSERT INTO public.waaiio_delivery_report_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING;
COMMENT ON TABLE public.waaiio_delivery_report_settings IS
  'M688: where and when the Owner report and the alert email backup go. Empty until an admin sets it with a step-up.';

DROP TRIGGER IF EXISTS waaiio_delivery_reconciliations_frozen ON public.waaiio_delivery_reconciliations;
CREATE TRIGGER waaiio_delivery_reconciliations_frozen BEFORE UPDATE OR DELETE ON public.waaiio_delivery_reconciliations
  FOR EACH ROW EXECUTE FUNCTION private.wdj_events_frozen();

ALTER TABLE public.waaiio_delivery_alert_numbers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_desk_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_alert_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_stops ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_owner_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_report_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.waaiio_delivery_alert_numbers, public.waaiio_delivery_desk_alerts, public.waaiio_delivery_alert_sends,
  public.waaiio_delivery_stops, public.waaiio_delivery_reconciliations, public.waaiio_delivery_owner_reports,
  public.waaiio_delivery_report_settings
  FROM PUBLIC, anon, authenticated, service_role;
-- The code hash is never readable, not even by service_role: an admin reads only their own number state through svc_wda_number_get.
GRANT SELECT ON public.waaiio_delivery_desk_alerts, public.waaiio_delivery_alert_sends,
  public.waaiio_delivery_stops, public.waaiio_delivery_reconciliations, public.waaiio_delivery_owner_reports,
  public.waaiio_delivery_report_settings TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §3. Alerts
-- ════════════════════════════════════════════════════════════════════════════
-- Raise one alert (INVOKER, called with the caller's locks held). Recipients: opted-in, verified admins; for a job
-- alert only those on call for the job's city today (WD-F37 (b)); "pilot paused" goes to every opted-in admin.
CREATE OR REPLACE FUNCTION private.wda_raise(p_event text, p_dedup text, p_job_id uuid, p_stop_id uuid, p_city_id uuid,
  p_details jsonb)
RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE v_id bigint; v_day date;
BEGIN
  INSERT INTO public.waaiio_delivery_desk_alerts (event, dedup_key, job_id, stop_id, city_id, details)
  VALUES (p_event, p_dedup, p_job_id, p_stop_id, p_city_id, COALESCE(p_details, '{}'::jsonb))
  ON CONFLICT (dedup_key) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN RETURN NULL; END IF;
  -- A release goes to the dashboard and the email only, never WhatsApp (Owner decision 2026-12-14, option B: WhatsApp is
  -- for problems only).
  IF p_event = 'released' THEN RETURN v_id; END IF;
  IF p_job_id IS NOT NULL THEN
    SELECT (pg_catalog.now() AT TIME ZONE c.timezone)::date INTO v_day FROM public.delivery_cities c WHERE c.id = p_city_id;
    INSERT INTO public.waaiio_delivery_alert_sends (alert_id, admin_user_id, phone)
    SELECT v_id, n.admin_user_id, n.phone FROM public.waaiio_delivery_alert_numbers n
     WHERE n.opted_in AND n.verified_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.delivery_on_call_admins o
                    WHERE o.city_id = p_city_id AND o.day = v_day AND o.admin_user_id = n.admin_user_id);
  ELSE
    INSERT INTO public.waaiio_delivery_alert_sends (alert_id, admin_user_id, phone)
    SELECT v_id, n.admin_user_id, n.phone FROM public.waaiio_delivery_alert_numbers n
     WHERE n.opted_in AND n.verified_at IS NOT NULL;
  END IF;
  RETURN v_id;
END;
$$;

-- The M617 timeline → WD-F37 events. Runs inside the wdj_ definers that write the timeline.
CREATE OR REPLACE FUNCTION private.wda_on_job_event() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE v_event text; v_city uuid;
BEGIN
  v_event := CASE NEW.kind
    WHEN 'created' THEN 'new_job'
    WHEN 'released' THEN 'released'
    WHEN 'no_rider' THEN 'no_rider'
    WHEN 'rider_no_show' THEN 'rider_lost'
    WHEN 'code_locked' THEN 'code_locked'
    WHEN 'handover_locked' THEN 'code_locked'
    WHEN 'problem_reported' THEN 'problem_reported'
    ELSE NULL END;
  IF v_event IS NULL THEN RETURN NULL; END IF;
  SELECT w.city_id INTO v_city FROM public.waaiio_delivery_jobs w WHERE w.job_id = NEW.job_id;
  IF v_city IS NULL THEN RETURN NULL; END IF;
  PERFORM private.wda_raise(v_event, 'ev:' || NEW.id::text, NEW.job_id, NULL, v_city,
    pg_catalog.jsonb_build_object('event_id', NEW.id));
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS waaiio_delivery_job_events_alert ON public.waaiio_delivery_job_events;
CREATE TRIGGER waaiio_delivery_job_events_alert AFTER INSERT ON public.waaiio_delivery_job_events
  FOR EACH ROW EXECUTE FUNCTION private.wda_on_job_event();

-- W-D80 fields for one alert: event, order ref, shop, pickup area, drop-off area, minutes (since release, else since
-- payment); a stop gives its reason.
CREATE OR REPLACE FUNCTION private.wda_render(p_alert_id bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE a public.waaiio_delivery_desk_alerts%ROWTYPE; j public.delivery_jobs%ROWTYPE; d public.waaiio_delivery_jobs%ROWTYPE;
  v_stop public.waaiio_delivery_stops%ROWTYPE;
BEGIN
  SELECT * INTO a FROM public.waaiio_delivery_desk_alerts WHERE id = p_alert_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF a.stop_id IS NOT NULL THEN
    SELECT * INTO v_stop FROM public.waaiio_delivery_stops WHERE id = a.stop_id;
    RETURN pg_catalog.jsonb_build_object('alert_id', a.id, 'event', a.event, 'stop_code', v_stop.code, 'reason', v_stop.reason,
      'created_at', a.created_at);
  END IF;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = a.job_id;
  SELECT * INTO d FROM public.waaiio_delivery_jobs WHERE job_id = a.job_id;
  RETURN pg_catalog.jsonb_build_object('alert_id', a.id, 'event', a.event, 'job_id', j.id, 'created_at', a.created_at,
    'order_ref', (SELECT o.reference_code FROM public.orders o WHERE o.id = j.order_id),
    'shop_name', (SELECT b.name FROM public.businesses b WHERE b.id = j.business_id),
    'shop_neighborhood', (SELECT b.neighborhood FROM public.businesses b WHERE b.id = j.business_id),
    'shop_city', (SELECT b.city FROM public.businesses b WHERE b.id = j.business_id),
    'dropoff_area', (SELECT w.dropoff_area FROM public.waaiio_delivery_orders w WHERE w.order_id = j.order_id),
    'minutes', GREATEST(0, floor(extract(epoch FROM (a.created_at - COALESCE(j.released_at, d.paid_at))) / 60))::integer);
END;
$$;

-- WhatsApp sends due now, leased so two timers never send the same alert twice.
CREATE OR REPLACE FUNCTION private.wda_claim(p_limit integer, p_lease_seconds integer)
RETURNS SETOF jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record;
BEGIN
  FOR r IN
    UPDATE public.waaiio_delivery_alert_sends s
       SET status = 'sending', attempts = s.attempts + 1,
           lease_until = pg_catalog.now() + pg_catalog.make_interval(secs => GREATEST(30, LEAST(COALESCE(p_lease_seconds, 60), 600))),
           updated_at = pg_catalog.now()
     WHERE (s.alert_id, s.admin_user_id) IN (
       SELECT x.alert_id, x.admin_user_id FROM public.waaiio_delivery_alert_sends x
        WHERE (x.status = 'pending' OR (x.status = 'sending' AND x.lease_until < pg_catalog.now())) AND x.attempts < 5
        ORDER BY x.created_at LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 100))
        FOR UPDATE SKIP LOCKED)
    RETURNING s.alert_id, s.admin_user_id, s.phone
  LOOP
    RETURN NEXT private.wda_render(r.alert_id) || pg_catalog.jsonb_build_object('admin_user_id', r.admin_user_id, 'phone', r.phone);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION private.wda_record(p_alert_id bigint, p_admin_user_id uuid, p_meta_message_id text, p_failed boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.waaiio_delivery_alert_sends
     SET status = CASE WHEN p_failed THEN (CASE WHEN attempts >= 5 THEN 'failed' ELSE 'pending' END) ELSE 'sent' END,
         meta_message_id = CASE WHEN p_failed THEN meta_message_id ELSE p_meta_message_id END,
         lease_until = NULL, updated_at = pg_catalog.now()
   WHERE alert_id = p_alert_id AND admin_user_id = p_admin_user_id AND status = 'sending';
END;
$$;

-- Email backup (WD-F37 (c)): alerts not yet emailed, leased, each with the address to use. With no address set nothing
-- is claimed, and alerts older than an hour are marked skipped.
CREATE OR REPLACE FUNCTION private.wda_email_claim(p_limit integer)
RETURNS SETOF jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record; v_email text;
BEGIN
  UPDATE public.waaiio_delivery_desk_alerts SET email_state = 'skipped', email_lease_until = NULL
   WHERE email_state = 'pending' AND created_at < pg_catalog.now() - interval '1 hour';
  SELECT s.email INTO v_email FROM public.waaiio_delivery_report_settings s WHERE s.id;
  IF v_email IS NULL THEN RETURN; END IF;
  FOR r IN
    UPDATE public.waaiio_delivery_desk_alerts a
       SET email_state = 'sending', email_attempts = a.email_attempts + 1,
           email_lease_until = pg_catalog.now() + interval '2 minutes'
     WHERE a.id IN (
       SELECT x.id FROM public.waaiio_delivery_desk_alerts x
        WHERE (x.email_state = 'pending' OR (x.email_state = 'sending' AND x.email_lease_until < pg_catalog.now()))
          AND x.email_attempts < 5
        ORDER BY x.id LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 100))
        FOR UPDATE SKIP LOCKED)
    RETURNING a.id
  LOOP
    RETURN NEXT private.wda_render(r.id) || pg_catalog.jsonb_build_object('email', v_email);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION private.wda_email_record(p_alert_id bigint, p_failed boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.waaiio_delivery_desk_alerts
     SET email_state = CASE WHEN p_failed THEN (CASE WHEN email_attempts >= 5 THEN 'failed' ELSE 'pending' END) ELSE 'sent' END,
         email_lease_until = NULL
   WHERE id = p_alert_id AND email_state = 'sending';
END;
$$;

-- An admin's alert number. The route checks the admin's role and sends the code from Waaiio's number; the database
-- keeps only the code's sha256. Replies: code_sent | too_soon | invalid.
CREATE OR REPLACE FUNCTION private.wda_number_start(p_admin_id uuid, p_phone text, p_code text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE n public.waaiio_delivery_alert_numbers%ROWTYPE;
BEGIN
  IF p_admin_id IS NULL OR p_phone IS NULL OR p_phone !~ '^[1-9][0-9]{7,14}$' OR p_code IS NULL OR p_code !~ '^[0-9]{6}$'
     OR NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_admin_id
                      AND u.raw_app_meta_data ->> 'role' IN ('admin', 'operations', 'support', 'finance')) THEN
    RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
  END IF;
  SELECT * INTO n FROM public.waaiio_delivery_alert_numbers WHERE admin_user_id = p_admin_id FOR UPDATE;
  IF FOUND AND n.code_sent_at > pg_catalog.now() - interval '1 minute' THEN RETURN '{"ok":false,"reason":"too_soon"}'::jsonb; END IF;
  INSERT INTO public.waaiio_delivery_alert_numbers (admin_user_id, phone, code_hash, code_sent_at, code_tries)
  VALUES (p_admin_id, p_phone, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_admin_id::text || ':' || p_code, 'UTF8')), 'hex'),
          pg_catalog.now(), 0)
  ON CONFLICT (admin_user_id) DO UPDATE
    SET phone = EXCLUDED.phone, code_hash = EXCLUDED.code_hash, code_sent_at = EXCLUDED.code_sent_at, code_tries = 0,
        -- A new number is unverified until its code comes back; alerts stop meanwhile.
        verified_at = CASE WHEN public.waaiio_delivery_alert_numbers.phone = EXCLUDED.phone
                           THEN public.waaiio_delivery_alert_numbers.verified_at END,
        opted_in = CASE WHEN public.waaiio_delivery_alert_numbers.phone = EXCLUDED.phone
                        THEN public.waaiio_delivery_alert_numbers.opted_in ELSE false END,
        updated_at = pg_catalog.now();
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_alert_number_code', 'admin_user', p_admin_id,
          pg_catalog.jsonb_build_object('phone_last4', pg_catalog.right(p_phone, 4)));
  RETURN '{"ok":true,"reason":"code_sent"}'::jsonb;
END;
$$;

-- Replies: verified | code_wrong (tries_left) | expired | locked | invalid.
CREATE OR REPLACE FUNCTION private.wda_number_confirm(p_admin_id uuid, p_code text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE n public.waaiio_delivery_alert_numbers%ROWTYPE;
BEGIN
  SELECT * INTO n FROM public.waaiio_delivery_alert_numbers WHERE admin_user_id = p_admin_id FOR UPDATE;
  IF NOT FOUND OR n.code_hash IS NULL OR p_code IS NULL OR p_code !~ '^[0-9]{6}$' THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  IF n.code_tries >= 5 THEN RETURN '{"ok":false,"reason":"locked"}'::jsonb; END IF;
  IF n.code_sent_at < pg_catalog.now() - interval '10 minutes' THEN RETURN '{"ok":false,"reason":"expired"}'::jsonb; END IF;
  IF n.code_hash <> pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_admin_id::text || ':' || p_code, 'UTF8')), 'hex') THEN
    UPDATE public.waaiio_delivery_alert_numbers SET code_tries = code_tries + 1, updated_at = pg_catalog.now()
     WHERE admin_user_id = p_admin_id;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'code_wrong', 'tries_left', 4 - n.code_tries);
  END IF;
  UPDATE public.waaiio_delivery_alert_numbers
     SET verified_at = pg_catalog.now(), code_hash = NULL, code_tries = 0, updated_at = pg_catalog.now()
   WHERE admin_user_id = p_admin_id;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_alert_number_verified', 'admin_user', p_admin_id,
          pg_catalog.jsonb_build_object('phone_last4', pg_catalog.right(n.phone, 4)));
  RETURN '{"ok":true,"reason":"verified"}'::jsonb;
END;
$$;

CREATE OR REPLACE FUNCTION private.wda_number_opt(p_admin_id uuid, p_opted_in boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.waaiio_delivery_alert_numbers SET opted_in = COALESCE(p_opted_in, false), updated_at = pg_catalog.now()
   WHERE admin_user_id = p_admin_id AND (NOT COALESCE(p_opted_in, false) OR verified_at IS NOT NULL);
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_verified"}'::jsonb; END IF;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_alert_opt', 'admin_user', p_admin_id,
          pg_catalog.jsonb_build_object('opted_in', COALESCE(p_opted_in, false)));
  RETURN '{"ok":true}'::jsonb;
END;
$$;

-- The admin's own number state, without the code hash.
CREATE OR REPLACE FUNCTION private.wda_number_get(p_admin_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT pg_catalog.jsonb_build_object('phone_last4', pg_catalog.right(n.phone, 4), 'verified', n.verified_at IS NOT NULL,
           'opted_in', n.opted_in, 'code_pending', n.code_hash IS NOT NULL)
    FROM public.waaiio_delivery_alert_numbers n WHERE n.admin_user_id = p_admin_id
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §4. Stops
-- ════════════════════════════════════════════════════════════════════════════
-- Open a stop unless the same code is already open for that city; alert "pilot paused" (W-D80). INVOKER helper.
CREATE OR REPLACE FUNCTION private.wds_open(p_code text, p_kind text, p_city_id uuid, p_reason text, p_details jsonb,
  p_actor uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO public.waaiio_delivery_stops (code, kind, city_id, reason, details, started_by)
  VALUES (p_code, p_kind, p_city_id, pg_catalog.btrim(p_reason), COALESCE(p_details, '{}'::jsonb), p_actor)
  ON CONFLICT (code, COALESCE(city_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE cleared_at IS NULL DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    PERFORM private.wda_raise('pilot_paused', 'stop:' || v_id::text, NULL, v_id, p_city_id,
      pg_catalog.jsonb_build_object('code', p_code));
  END IF;
  RETURN v_id;
END;
$$;

-- SC4, SC5, SC6 over the last 7 days (§10a). Called by the timer; opens what is due and returns the codes opened.
--  SC4: 3+ damaged/lost claims (not rejected), or one over ₦50,000.
--  SC5: orders with a delivery-fee refund > 15% of the orders paid (after at least 20).
--  SC6: orders that reached No rider for want of a rider > 25% (after at least 20). A No rider because the shop never
--       released the order (release deadline) is the shop's, not a missing rider, and is not counted.
CREATE OR REPLACE FUNCTION private.wds_check()
RETURNS text[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_since timestamptz := pg_catalog.now() - interval '7 days'; v_claims integer; v_big integer; v_orders integer;
  v_refunded integer; v_no_rider integer; v_opened text[] := '{}'; v_id uuid;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE c.goods_value_minor > 5000000) INTO v_claims, v_big
    FROM public.waaiio_delivery_claims c
   WHERE c.kind IN ('damaged', 'lost') AND c.status <> 'rejected' AND c.created_at >= v_since;
  IF v_claims >= 3 OR v_big >= 1 THEN
    v_id := private.wds_open('SC4', 'automatic', NULL,
      CASE WHEN v_big >= 1 THEN 'A lost or damaged goods claim over ₦50,000' ELSE v_claims || ' lost or damaged goods claims in 7 days' END,
      pg_catalog.jsonb_build_object('claims', v_claims, 'over_50000', v_big), NULL);
    IF v_id IS NOT NULL THEN v_opened := pg_catalog.array_append(v_opened, 'SC4'); END IF;
  END IF;

  SELECT count(*),
         count(*) FILTER (WHERE l.refunded_minor > 0),
         count(*) FILTER (WHERE w.no_rider_at IS NOT NULL AND w.no_rider_reason IS DISTINCT FROM 'release_deadline')
    INTO v_orders, v_refunded, v_no_rider
    FROM public.waaiio_delivery_jobs w JOIN public.waaiio_delivery_ledger l ON l.order_id = w.order_id
   WHERE w.paid_at >= v_since;
  IF v_orders >= 20 AND v_refunded * 100 > v_orders * 15 THEN
    v_id := private.wds_open('SC5', 'automatic', NULL, 'Delivery-fee refunds on ' || v_refunded || ' of ' || v_orders || ' orders in 7 days',
      pg_catalog.jsonb_build_object('orders', v_orders, 'refunded', v_refunded), NULL);
    IF v_id IS NOT NULL THEN v_opened := pg_catalog.array_append(v_opened, 'SC5'); END IF;
  END IF;
  IF v_orders >= 20 AND v_no_rider * 100 > v_orders * 25 THEN
    v_id := private.wds_open('SC6', 'automatic', NULL, 'No rider for ' || v_no_rider || ' of ' || v_orders || ' orders in 7 days',
      pg_catalog.jsonb_build_object('orders', v_orders, 'no_rider', v_no_rider), NULL);
    IF v_id IS NOT NULL THEN v_opened := pg_catalog.array_append(v_opened, 'SC6'); END IF;
  END IF;
  RETURN v_opened;
END;
$$;

-- SC2 / SC7 / SC8: the desk switch. Any desk admin, at once, no step-up (it only tightens); who and why recorded.
CREATE OR REPLACE FUNCTION private.wds_desk_stop(p_admin_id uuid, p_code text, p_city_id uuid, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid;
BEGIN
  IF p_admin_id IS NULL OR p_code NOT IN ('SC2', 'SC7', 'SC8') OR length(pg_catalog.btrim(COALESCE(p_reason, ''))) NOT BETWEEN 10 AND 500
     OR (p_city_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.delivery_cities c WHERE c.id = p_city_id)) THEN
    RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
  END IF;
  v_id := private.wds_open(p_code, 'manual', p_city_id, p_reason, '{}'::jsonb, p_admin_id);
  IF v_id IS NULL THEN RETURN '{"ok":false,"reason":"already_stopped"}'::jsonb; END IF;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_stop', 'waaiio_delivery_stop', v_id,
          pg_catalog.jsonb_build_object('code', p_code, 'city_id', p_city_id, 'reason', pg_catalog.btrim(p_reason)));
  RETURN pg_catalog.jsonb_build_object('ok', true, 'stop_id', v_id);
END;
$$;

-- Restart (Q18): needs a step-up bound to {stop_id, owner_ok_ref, reason} and the Owner's recorded OK. SC1 clears only
-- when the latest reconciliation has no mismatch.
CREATE OR REPLACE FUNCTION private.wds_clear(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_stop_id uuid,
  p_owner_ok_ref text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE s public.waaiio_delivery_stops%ROWTYPE; v_ok text := pg_catalog.btrim(COALESCE(p_owner_ok_ref, ''));
  v_reason text := pg_catalog.btrim(COALESCE(p_reason, ''));
BEGIN
  IF p_admin_id IS NULL OR p_stop_id IS NULL OR length(v_ok) NOT BETWEEN 3 AND 200 OR length(v_reason) NOT BETWEEN 3 AND 500 THEN
    RETURN '{"ok":false,"reason":"owner_ok_required"}'::jsonb;
  END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_stop_clear', p_stop_id::text,
    '{"owner_ok_ref":' || to_json(v_ok)::text || ',"reason":' || to_json(v_reason)::text || ',"stop_id":' || to_json(p_stop_id::text)::text || '}');
  SELECT * INTO s FROM public.waaiio_delivery_stops WHERE id = p_stop_id FOR UPDATE;
  IF NOT FOUND OR s.cleared_at IS NOT NULL THEN RETURN '{"ok":false,"reason":"not_open"}'::jsonb; END IF;
  IF s.code = 'SC1' AND COALESCE((SELECT r.mismatch FROM public.waaiio_delivery_reconciliations r ORDER BY r.id DESC LIMIT 1), true) THEN
    RETURN '{"ok":false,"reason":"still_mismatched"}'::jsonb;
  END IF;
  UPDATE public.waaiio_delivery_stops
     SET cleared_at = pg_catalog.now(), cleared_by = p_admin_id, clear_reason = v_reason, owner_ok_ref = v_ok,
         clear_step_up_id = p_step_up_id
   WHERE id = p_stop_id;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_stop_clear', 'waaiio_delivery_stop', p_stop_id,
          pg_catalog.jsonb_build_object('code', s.code, 'owner_ok_ref', v_ok, 'reason', v_reason));
  RETURN '{"ok":true}'::jsonb;
END;
$$;

-- An open stop (for every city, or this city).
CREATE OR REPLACE FUNCTION private.wds_paused(p_city_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.waaiio_delivery_stops s
                  WHERE s.cleared_at IS NULL AND (s.city_id IS NULL OR s.city_id = p_city_id))
$$;

-- M603's quote context with one more blocker: 'paused' while a stop is open (AT-30, SC-T1, SC-T3). Live jobs are not
-- touched: a stop only stops new quotes.
CREATE OR REPLACE FUNCTION private.wd_quote_context(p_business_id uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE l record; c record; t record; v_local timestamp; v_minute integer; v_blockers text[] := '{}';
BEGIN
  SELECT * INTO l FROM public.business_pickup_locations WHERE business_id = p_business_id AND status = 'approved';
  IF NOT FOUND THEN RETURN jsonb_build_object('refused', 'no_approved_pickup'); END IF;
  SELECT * INTO c FROM public.delivery_cities WHERE id = l.city_id;
  SELECT * INTO t FROM public.delivery_tariffs WHERE city_id = c.id AND active_from <= p_at ORDER BY version DESC LIMIT 1;
  IF t.id IS NULL THEN RETURN jsonb_build_object('refused', 'no_tariff'); END IF;
  IF COALESCE(private.wd_setting('waaiio_delivery_enabled') = 'true'::jsonb, false) IS NOT TRUE THEN v_blockers := pg_catalog.array_append(v_blockers, 'platform_off'); END IF;
  IF NOT c.active THEN v_blockers := pg_catalog.array_append(v_blockers, 'city_inactive'); END IF;
  IF private.wds_paused(c.id) THEN v_blockers := pg_catalog.array_append(v_blockers, 'paused'); END IF;
  IF NOT private.dispatch_plan_ok(p_business_id) THEN v_blockers := pg_catalog.array_append(v_blockers, 'plan'); END IF;
  IF NOT COALESCE((SELECT s.enabled FROM public.waaiio_delivery_shop_settings s WHERE s.business_id = p_business_id), false) THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'shop_off');
  END IF;
  IF (SELECT s.terms_version FROM public.waaiio_delivery_shop_settings s WHERE s.business_id = p_business_id)
     IS DISTINCT FROM private.wd_latest_terms() THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'terms_outdated');
  END IF;
  IF c.radius_km IS NULL
     OR private.wd_distance_m(c.centre_lat, c.centre_lng, l.lat, l.lng) > c.radius_km * 1000 THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'pickup_outside_area');
  END IF;
  v_local := p_at AT TIME ZONE c.timezone;
  v_minute := extract(hour FROM v_local)::integer * 60 + extract(minute FROM v_local)::integer;
  IF v_minute < (private.wd_setting('desk_open_minute') #>> '{}')::integer
     OR v_minute >= (private.wd_setting('desk_close_minute') #>> '{}')::integer THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'outside_desk_hours');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.delivery_on_call_admins o WHERE o.city_id = c.id AND o.day = v_local::date) THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'no_on_call_admin');
  END IF;
  RETURN jsonb_build_object(
    'pickup', jsonb_build_object('id', l.id, 'version', l.version, 'lat', l.lat, 'lng', l.lng,
                                 'formatted_address', l.formatted_address),
    'city', jsonb_build_object('id', c.id, 'name', c.name, 'country_code', c.country_code, 'currency', c.currency,
                               'centre_lat', c.centre_lat, 'centre_lng', c.centre_lng, 'radius_km', c.radius_km),
    'tariff', jsonb_build_object('id', t.id, 'version', t.version, 'base_fee_minor', t.base_fee_minor,
      'per_km_minor', t.per_km_minor, 'minimum_fee_minor', t.minimum_fee_minor, 'maximum_fee_minor', t.maximum_fee_minor,
      'max_distance_km', t.max_distance_km, 'rounding_step_minor', t.rounding_step_minor,
      'rider_share_bps', t.rider_share_bps, 'min_rider_pay_minor', t.min_rider_pay_minor),
    'max_goods_value_minor', private.wd_setting('max_goods_value_minor'),
    'blockers', to_jsonb(v_blockers));
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §5. The customer's "Report a problem" (W-D31, WD-F38): the desk decides; this only records and alerts.
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION private.wdo_customer_report(p_customer_token text, p_phone text, p_kind text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_job uuid; j public.delivery_jobs%ROWTYPE;
BEGIN
  IF p_kind NOT IN ('not_delivered', 'damaged', 'wrong_item', 'other') THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  SELECT s.job_id INTO v_job FROM public.delivery_job_secrets s JOIN public.delivery_jobs jj ON jj.id = s.job_id
   WHERE s.customer_token = p_customer_token AND jj.source = 'pool_order';
  IF v_job IS NULL OR private.wdj_customer_phone((SELECT x.order_id FROM public.delivery_jobs x WHERE x.id = v_job))
       IS DISTINCT FROM p_phone THEN
    RETURN '{"ok":false,"reply":"invalid"}'::jsonb;
  END IF;
  IF NOT private.wdj_lock(v_job) THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = v_job;
  -- A report is for a job that was handed over (picked up or delivered); at most one open report task per job.
  IF j.status NOT IN ('picked_up', 'delivered') THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  IF EXISTS (SELECT 1 FROM public.waaiio_delivery_desk_tasks t WHERE t.job_id = v_job AND t.kind = 'claim' AND t.status = 'open') THEN
    RETURN '{"ok":true,"reply":"already_reported"}'::jsonb;
  END IF;
  PERFORM private.wdj_task(v_job, 'claim', pg_catalog.jsonb_build_object('source', 'customer', 'kind', p_kind,
    'job_status', j.status, 'delivered_at', j.delivered_at));
  PERFORM private.wdj_event(v_job, 'problem_reported', 'customer', NULL, pg_catalog.jsonb_build_object('kind', p_kind));
  RETURN '{"ok":true,"reply":"reported"}'::jsonb;
END;
$$;

-- The follow-up row, queued right after a pool job's "delivered" message (same job, step 'report'; once per job).
CREATE OR REPLACE FUNCTION private.wdo_report_offer_queue() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF NEW.kind = 'customer_delivered' AND NEW.job_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.delivery_jobs j WHERE j.id = NEW.job_id AND j.source = 'pool_order') THEN
    PERFORM private.dispatch_outbox_add(NEW.business_id, NEW.order_id, NEW.job_id, 'wd_customer_report_offer',
      private.wdj_customer_phone(NEW.order_id), 'report');
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS delivery_outbox_wd_report_offer ON public.delivery_outbox;
CREATE TRIGGER delivery_outbox_wd_report_offer AFTER INSERT ON public.delivery_outbox
  FOR EACH ROW WHEN (NEW.kind = 'customer_delivered') EXECUTE FUNCTION private.wdo_report_offer_queue();

-- ════════════════════════════════════════════════════════════════════════════
-- §6. Reconciliation (SC1) and the Owner report
-- ════════════════════════════════════════════════════════════════════════════
-- Cumulative, to the kobo: (a) every ledger fee equals its payment's delivery part, and every successful payment with a
-- delivery part older than an hour has a ledger row; (b) the ledger's refunded total equals the successful delivery
-- refunds, order by order. Any difference opens SC1.
CREATE OR REPLACE FUNCTION private.wds_reconcile()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_ledger bigint; v_payments bigint; v_led_ref bigint; v_refunds bigint; v_bad jsonb; v_missing jsonb; v_refund_bad jsonb;
  v_mismatch boolean; v_stop uuid; v_id bigint;
BEGIN
  SELECT COALESCE(sum(l.fee_minor), 0), COALESCE(sum(l.refunded_minor), 0) INTO v_ledger, v_led_ref FROM public.waaiio_delivery_ledger l;
  SELECT COALESCE(sum(round(p.waaiio_delivery_amount * 100)::bigint), 0) INTO v_payments
    FROM public.payments p
   WHERE p.waaiio_delivery_amount IS NOT NULL AND p.status IN ('success', 'refunded')
     AND (EXISTS (SELECT 1 FROM public.waaiio_delivery_ledger l WHERE l.payment_id = p.id)
          OR p.created_at < pg_catalog.now() - interval '1 hour');
  SELECT COALESCE(sum(round(r.amount * 100)::bigint), 0) INTO v_refunds
    FROM public.waaiio_delivery_refunds r WHERE r.status = 'success';
  -- Order by order, so two errors cannot cancel out.
  SELECT COALESCE(pg_catalog.jsonb_agg(l.order_id ORDER BY l.order_id), '[]'::jsonb) INTO v_bad
    FROM public.waaiio_delivery_ledger l JOIN public.payments p ON p.id = l.payment_id
   WHERE p.status NOT IN ('success', 'refunded') OR p.waaiio_delivery_amount IS NULL
      OR round(p.waaiio_delivery_amount * 100)::bigint <> l.fee_minor;
  SELECT COALESCE(pg_catalog.jsonb_agg(p.id ORDER BY p.id), '[]'::jsonb) INTO v_missing
    FROM public.payments p
   WHERE p.waaiio_delivery_amount IS NOT NULL AND p.status IN ('success', 'refunded')
     AND p.created_at < pg_catalog.now() - interval '1 hour'
     AND NOT EXISTS (SELECT 1 FROM public.waaiio_delivery_ledger l WHERE l.payment_id = p.id);
  SELECT COALESCE(pg_catalog.jsonb_agg(l.order_id ORDER BY l.order_id), '[]'::jsonb) INTO v_refund_bad
    FROM public.waaiio_delivery_ledger l
   WHERE l.refunded_minor <> COALESCE((SELECT sum(round(r.amount * 100)::bigint) FROM public.waaiio_delivery_refunds r
                                        WHERE r.order_id = l.order_id AND r.status = 'success'), 0);
  v_mismatch := v_ledger <> v_payments OR v_led_ref <> v_refunds OR pg_catalog.jsonb_array_length(v_bad) > 0
    OR pg_catalog.jsonb_array_length(v_missing) > 0 OR pg_catalog.jsonb_array_length(v_refund_bad) > 0;
  IF v_mismatch THEN
    v_stop := private.wds_open('SC1', 'automatic', NULL, 'Daily reconciliation mismatch',
      pg_catalog.jsonb_build_object('ledger_fee_minor', v_ledger, 'payments_delivery_minor', v_payments,
        'ledger_refunded_minor', v_led_ref, 'refunds_success_minor', v_refunds), NULL);
    IF v_stop IS NULL THEN
      SELECT s.id INTO v_stop FROM public.waaiio_delivery_stops s WHERE s.code = 'SC1' AND s.cleared_at IS NULL AND s.city_id IS NULL;
    END IF;
  END IF;
  INSERT INTO public.waaiio_delivery_reconciliations (ledger_fee_minor, payments_delivery_minor, ledger_refunded_minor,
    refunds_success_minor, mismatch, details, stop_id)
  VALUES (v_ledger, v_payments, v_led_ref, v_refunds, v_mismatch,
    pg_catalog.jsonb_build_object('fee_mismatch_orders', v_bad, 'payments_without_ledger', v_missing,
      'refund_mismatch_orders', v_refund_bad), v_stop)
  RETURNING id INTO v_id;
  RETURN pg_catalog.jsonb_build_object('id', v_id, 'mismatch', v_mismatch, 'stop_id', v_stop);
END;
$$;

-- The Owner report: once a day at the set time, covering the 24 hours that end then. Returns the body and the address,
-- or NULL when no address or time is set, the time has not come, or that day's report was sent or is being sent.
-- Payouts and float lines are PR-6.
CREATE OR REPLACE FUNCTION private.wdo_report_claim(p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE st public.waaiio_delivery_report_settings%ROWTYPE; v_local timestamp; v_day date; v_from timestamptz; v_to timestamptz;
  v_body jsonb; r public.waaiio_delivery_owner_reports%ROWTYPE;
BEGIN
  SELECT * INTO st FROM public.waaiio_delivery_report_settings WHERE id;
  IF p_now IS NULL OR st.email IS NULL OR st.send_minute IS NULL THEN RETURN NULL; END IF;
  v_local := p_now AT TIME ZONE st.timezone;
  IF extract(hour FROM v_local)::integer * 60 + extract(minute FROM v_local)::integer < st.send_minute THEN RETURN NULL; END IF;
  v_day := v_local::date;
  v_to := (v_day::timestamp + pg_catalog.make_interval(mins => st.send_minute)) AT TIME ZONE st.timezone;
  v_from := v_to - interval '1 day';
  SELECT * INTO r FROM public.waaiio_delivery_owner_reports WHERE day = v_day FOR UPDATE;
  IF FOUND AND (r.sent_at IS NOT NULL OR r.claimed_at > pg_catalog.now() - interval '5 minutes' OR r.attempts >= 5) THEN
    RETURN NULL;
  END IF;
  SELECT pg_catalog.jsonb_build_object(
    'day', v_day, 'from', v_from, 'to', v_to,
    'orders', (SELECT count(*) FROM public.waaiio_delivery_jobs w WHERE w.paid_at >= v_from AND w.paid_at < v_to),
    'fees_collected_minor', (SELECT COALESCE(sum(l.fee_minor), 0) FROM public.waaiio_delivery_ledger l
                              WHERE l.collected_at >= v_from AND l.collected_at < v_to),
    'refunds_count', (SELECT count(*) FROM public.waaiio_delivery_refunds x WHERE x.status = 'success'
                       AND x.finalized_at >= v_from AND x.finalized_at < v_to),
    'refunds_minor', (SELECT COALESCE(sum(round(x.amount * 100)::bigint), 0) FROM public.waaiio_delivery_refunds x
                       WHERE x.status = 'success' AND x.finalized_at >= v_from AND x.finalized_at < v_to),
    'rider_pay_earned_minor', (SELECT COALESCE(sum(e.amount_minor), 0) FROM public.rider_earnings e
                                WHERE e.created_at >= v_from AND e.created_at < v_to),
    'delivered', (SELECT count(*) FROM public.waaiio_delivery_job_events e WHERE e.kind = 'closed'
                   AND e.details ->> 'outcome' = 'delivered' AND e.created_at >= v_from AND e.created_at < v_to),
    'no_rider', (SELECT count(*) FROM public.waaiio_delivery_jobs w WHERE w.no_rider_at >= v_from AND w.no_rider_at < v_to),
    'claims_opened', (SELECT count(*) FROM public.waaiio_delivery_claims c WHERE c.created_at >= v_from AND c.created_at < v_to),
    'problems_reported', (SELECT count(*) FROM public.waaiio_delivery_job_events e WHERE e.kind = 'problem_reported'
                           AND e.created_at >= v_from AND e.created_at < v_to),
    'open_tasks', (SELECT count(*) FROM public.waaiio_delivery_desk_tasks t WHERE t.status = 'open'),
    'stops_open', (SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('code', s.code, 'reason', s.reason,
                     'since', s.started_at) ORDER BY s.started_at), '[]'::jsonb)
                     FROM public.waaiio_delivery_stops s WHERE s.cleared_at IS NULL),
    'stops_today', (SELECT count(*) FROM public.waaiio_delivery_stops s WHERE s.started_at >= v_from AND s.started_at < v_to),
    'reconciliation', (SELECT pg_catalog.jsonb_build_object('checked_at', x.checked_at, 'mismatch', x.mismatch)
                         FROM public.waaiio_delivery_reconciliations x ORDER BY x.id DESC LIMIT 1),
    'admin_money_actions', (SELECT count(*) FROM public.waaiio_delivery_job_events e WHERE e.actor_kind = 'admin'
                             AND e.kind IN ('confirmed_by_phone', 'courier_booked', 'cancel', 'customer_choice', 'claim_decided',
                                            'hold_cleared', 'fee_refund_requested')
                             AND e.created_at >= v_from AND e.created_at < v_to))
  INTO v_body;
  INSERT INTO public.waaiio_delivery_owner_reports (day, body, claimed_at, attempts) VALUES (v_day, v_body, pg_catalog.now(), 1)
  ON CONFLICT (day) DO UPDATE SET body = EXCLUDED.body, claimed_at = EXCLUDED.claimed_at,
    attempts = public.waaiio_delivery_owner_reports.attempts + 1;
  RETURN v_body || pg_catalog.jsonb_build_object('email', st.email);
END;
$$;

-- The address, time and time zone (admin role only, with a step-up bound to the new values). Empty values switch the
-- emails off again. Replies: ok | invalid | not_admin.
CREATE OR REPLACE FUNCTION private.wdo_settings_set(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_email text,
  p_send_minute integer, p_timezone text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_email text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, ''))), '');
  v_tz text := NULLIF(pg_catalog.btrim(COALESCE(p_timezone, '')), ''); old public.waaiio_delivery_report_settings%ROWTYPE;
BEGIN
  IF p_admin_id IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_admin_id AND u.raw_app_meta_data ->> 'role' = 'admin') THEN
    RETURN '{"ok":false,"reason":"not_admin"}'::jsonb;
  END IF;
  IF (p_send_minute IS NULL) <> (v_tz IS NULL) OR (p_send_minute IS NOT NULL AND p_send_minute NOT BETWEEN 0 AND 1439)
     OR (v_tz IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = v_tz))
     OR (v_email IS NOT NULL AND (length(v_email) NOT BETWEEN 6 AND 254 OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$')) THEN
    RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
  END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_report_settings', 'report_settings',
    '{"email":' || COALESCE(to_json(v_email)::text, 'null') || ',"send_minute":' || COALESCE(p_send_minute::text, 'null')
    || ',"timezone":' || COALESCE(to_json(v_tz)::text, 'null') || '}');
  SELECT * INTO old FROM public.waaiio_delivery_report_settings WHERE id FOR UPDATE;
  UPDATE public.waaiio_delivery_report_settings
     SET email = v_email, send_minute = p_send_minute, timezone = v_tz, updated_by = p_admin_id, updated_at = pg_catalog.now()
   WHERE id;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_report_settings', 'delivery_setting', NULL,
          pg_catalog.jsonb_build_object('email_set', v_email IS NOT NULL, 'email_changed', v_email IS DISTINCT FROM old.email,
            'send_minute', p_send_minute, 'timezone', v_tz));
  RETURN '{"ok":true}'::jsonb;
END;
$$;

CREATE OR REPLACE FUNCTION private.wdo_settings_get()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT pg_catalog.jsonb_build_object('email', s.email, 'send_minute', s.send_minute, 'timezone', s.timezone,
           'updated_at', s.updated_at)
    FROM public.waaiio_delivery_report_settings s WHERE s.id
$$;

CREATE OR REPLACE FUNCTION private.wdo_report_sent(p_day date, p_failed boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.waaiio_delivery_owner_reports
     SET sent_at = CASE WHEN p_failed THEN NULL ELSE pg_catalog.now() END,
         claimed_at = CASE WHEN p_failed THEN NULL ELSE claimed_at END
   WHERE day = p_day AND sent_at IS NULL;
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- Grants and service wrappers
-- ════════════════════════════════════════════════════════════════════════════
REVOKE ALL ON FUNCTION private.wda_raise(text, text, uuid, uuid, uuid, jsonb), private.wda_on_job_event(), private.wda_render(bigint),
  private.wds_open(text, text, uuid, text, jsonb, uuid), private.wds_paused(uuid), private.wdo_report_offer_queue()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.wda_claim(integer, integer), private.wda_record(bigint, uuid, text, boolean),
  private.wda_email_claim(integer), private.wda_email_record(bigint, boolean),
  private.wda_number_start(uuid, text, text), private.wda_number_confirm(uuid, text), private.wda_number_opt(uuid, boolean),
  private.wda_number_get(uuid), private.wds_check(), private.wds_desk_stop(uuid, text, uuid, text),
  private.wds_clear(uuid, text, uuid, uuid, text, text), private.wd_quote_context(uuid, timestamptz),
  private.wdo_customer_report(text, text, text), private.wds_reconcile(), private.wdo_report_claim(timestamptz),
  private.wdo_report_sent(date, boolean), private.wdo_settings_set(uuid, text, uuid, text, integer, text), private.wdo_settings_get()
  FROM PUBLIC, anon, authenticated;
-- wd_quote_context keeps M603's grants (service_role through svc_wd_quote_context); the wrappers below are INVOKER.
GRANT EXECUTE ON FUNCTION private.wda_claim(integer, integer), private.wda_record(bigint, uuid, text, boolean),
  private.wda_email_claim(integer), private.wda_email_record(bigint, boolean),
  private.wda_number_start(uuid, text, text), private.wda_number_confirm(uuid, text), private.wda_number_opt(uuid, boolean),
  private.wda_number_get(uuid), private.wds_check(), private.wds_desk_stop(uuid, text, uuid, text),
  private.wds_clear(uuid, text, uuid, uuid, text, text), private.wdo_customer_report(text, text, text), private.wds_reconcile(),
  private.wdo_report_claim(timestamptz), private.wdo_report_sent(date, boolean),
  private.wdo_settings_set(uuid, text, uuid, text, integer, text), private.wdo_settings_get()
  TO service_role;

CREATE OR REPLACE FUNCTION public.svc_wda_claim(p_limit integer, p_lease_seconds integer) RETURNS SETOF jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT * FROM private.wda_claim(p_limit, p_lease_seconds); $$;
CREATE OR REPLACE FUNCTION public.svc_wda_record(p_alert_id bigint, p_admin_user_id uuid, p_meta_message_id text, p_failed boolean)
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wda_record(p_alert_id, p_admin_user_id, p_meta_message_id, p_failed); $$;
CREATE OR REPLACE FUNCTION public.svc_wda_email_claim(p_limit integer) RETURNS SETOF jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT * FROM private.wda_email_claim(p_limit); $$;
CREATE OR REPLACE FUNCTION public.svc_wda_email_record(p_alert_id bigint, p_failed boolean) RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wda_email_record(p_alert_id, p_failed); $$;
CREATE OR REPLACE FUNCTION public.svc_wda_number_start(p_admin_id uuid, p_phone text, p_code text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wda_number_start(p_admin_id, p_phone, p_code); $$;
CREATE OR REPLACE FUNCTION public.svc_wda_number_confirm(p_admin_id uuid, p_code text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wda_number_confirm(p_admin_id, p_code); $$;
CREATE OR REPLACE FUNCTION public.svc_wda_number_opt(p_admin_id uuid, p_opted_in boolean) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wda_number_opt(p_admin_id, p_opted_in); $$;
CREATE OR REPLACE FUNCTION public.svc_wda_number_get(p_admin_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wda_number_get(p_admin_id); $$;
CREATE OR REPLACE FUNCTION public.svc_wds_check() RETURNS text[]
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wds_check(); $$;
CREATE OR REPLACE FUNCTION public.svc_wds_desk_stop(p_admin_id uuid, p_code text, p_city_id uuid, p_reason text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wds_desk_stop(p_admin_id, p_code, p_city_id, p_reason); $$;
CREATE OR REPLACE FUNCTION public.svc_wds_clear(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_stop_id uuid,
  p_owner_ok_ref text, p_reason text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wds_clear(p_admin_id, p_session_id, p_step_up_id, p_stop_id, p_owner_ok_ref, p_reason); $$;
CREATE OR REPLACE FUNCTION public.svc_wdo_customer_report(p_customer_token text, p_phone text, p_kind text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdo_customer_report(p_customer_token, p_phone, p_kind); $$;
CREATE OR REPLACE FUNCTION public.svc_wds_reconcile() RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wds_reconcile(); $$;
CREATE OR REPLACE FUNCTION public.svc_wdo_report_claim(p_now timestamptz) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdo_report_claim(p_now); $$;
CREATE OR REPLACE FUNCTION public.svc_wdo_settings_set(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_email text,
  p_send_minute integer, p_timezone text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdo_settings_set(p_admin_id, p_session_id, p_step_up_id, p_email, p_send_minute, p_timezone); $$;
CREATE OR REPLACE FUNCTION public.svc_wdo_settings_get() RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdo_settings_get(); $$;
CREATE OR REPLACE FUNCTION public.svc_wdo_report_sent(p_day date, p_failed boolean) RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdo_report_sent(p_day, p_failed); $$;
REVOKE ALL ON FUNCTION public.svc_wda_claim(integer, integer), public.svc_wda_record(bigint, uuid, text, boolean),
  public.svc_wda_email_claim(integer), public.svc_wda_email_record(bigint, boolean),
  public.svc_wda_number_start(uuid, text, text), public.svc_wda_number_confirm(uuid, text), public.svc_wda_number_opt(uuid, boolean),
  public.svc_wda_number_get(uuid), public.svc_wds_check(), public.svc_wds_desk_stop(uuid, text, uuid, text),
  public.svc_wds_clear(uuid, text, uuid, uuid, text, text), public.svc_wdo_customer_report(text, text, text),
  public.svc_wds_reconcile(), public.svc_wdo_report_claim(timestamptz), public.svc_wdo_report_sent(date, boolean),
  public.svc_wdo_settings_set(uuid, text, uuid, text, integer, text), public.svc_wdo_settings_get()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_wda_claim(integer, integer), public.svc_wda_record(bigint, uuid, text, boolean),
  public.svc_wda_email_claim(integer), public.svc_wda_email_record(bigint, boolean),
  public.svc_wda_number_start(uuid, text, text), public.svc_wda_number_confirm(uuid, text), public.svc_wda_number_opt(uuid, boolean),
  public.svc_wda_number_get(uuid), public.svc_wds_check(), public.svc_wds_desk_stop(uuid, text, uuid, text),
  public.svc_wds_clear(uuid, text, uuid, uuid, text, text), public.svc_wdo_customer_report(text, text, text),
  public.svc_wds_reconcile(), public.svc_wdo_report_claim(timestamptz), public.svc_wdo_report_sent(date, boolean),
  public.svc_wdo_settings_set(uuid, text, uuid, text, integer, text), public.svc_wdo_settings_get()
  TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- Verification
-- ════════════════════════════════════════════════════════════════════════════
DO $m618_verify$
DECLARE r record;
  v_definers text[] := ARRAY['wda_claim', 'wda_record', 'wda_email_claim', 'wda_email_record', 'wda_number_start',
    'wda_number_confirm', 'wda_number_opt', 'wda_number_get', 'wds_check', 'wds_desk_stop', 'wds_clear', 'wds_reconcile',
    'wdo_report_claim', 'wdo_report_sent', 'wdo_settings_set', 'wdo_settings_get', 'wdo_customer_report', 'wd_quote_context'];
  v_helpers text[] := ARRAY['wda_raise', 'wda_on_job_event', 'wda_render', 'wds_open', 'wds_paused', 'wdo_report_offer_queue'];
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proname, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace AND p.proname = ANY (v_definers || v_helpers) LOOP
    IF r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN
      RAISE EXCEPTION 'M688: % must set search_path ''''', r.sig;
    END IF;
    IF (r.proname = ANY (v_definers)) <> r.prosecdef THEN
      RAISE EXCEPTION 'M688: % has the wrong security mode', r.sig;
    END IF;
    IF has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M688: app roles can execute %', r.sig;
    END IF;
    IF r.proname = ANY (v_helpers) AND has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M688: service_role can execute helper %', r.sig;
    END IF;
  END LOOP;
  FOR r IN SELECT c.relname, c.relrowsecurity FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
            AND c.relname IN ('waaiio_delivery_alert_numbers', 'waaiio_delivery_desk_alerts', 'waaiio_delivery_alert_sends',
                              'waaiio_delivery_stops', 'waaiio_delivery_reconciliations', 'waaiio_delivery_owner_reports',
                              'waaiio_delivery_report_settings') LOOP
    IF NOT r.relrowsecurity THEN RAISE EXCEPTION 'M688: RLS off on %', r.relname; END IF;
  END LOOP;
  IF has_table_privilege('service_role', 'public.waaiio_delivery_alert_numbers', 'SELECT') THEN
    RAISE EXCEPTION 'M688: service_role must not read alert numbers directly';
  END IF;
END
$m618_verify$;

COMMIT;
