-- Rollback of M624 (Waaiio Delivery PR-6: instant rider payouts, the payout float and the daily cap). NOT a migration:
-- copy into a new, reviewed migration with its own number, catalog delta and Owner approval.
--
-- READ FIRST:
--   * Revert the app first: the payouts timer, the admin payouts route, MY PAY and the rider branch of the Paystack
--     transfer webhook call the public.svc_wdp_* functions.
--   * Refused while any payout, payout attempt, provider event, float top-up or float ledger row exists, or while any
--     of the four M624 settings has been changed (its change log row would be left behind). Money has moved by then:
--     keep the records by a reviewed decision instead.
--   * Run this before any rollback of M619, M617, M613, M609 or M605.
--   * private.wd_setting_problem goes back to the body it had before M624: M619's when the rider sign-up setting exists,
--     otherwise M603's (same attributes; its grants never changed).
-- Proof: on a replay without M624, applying M624 and then this file leaves the catalog of public and private equal to
-- before; the CI step "Waaiio Delivery PR-6 payouts (M624)" checks it, and that M624 re-applies.
BEGIN;

DO $r624$
BEGIN
  IF EXISTS (SELECT 1 FROM public.rider_payouts) OR EXISTS (SELECT 1 FROM public.rider_payout_attempts)
     OR EXISTS (SELECT 1 FROM public.rider_payout_events) OR EXISTS (SELECT 1 FROM public.delivery_float_top_ups)
     OR EXISTS (SELECT 1 FROM public.delivery_float_ledger) THEN
    RAISE EXCEPTION 'M624 rollback: payout or float records exist';
  END IF;
  IF EXISTS (SELECT 1 FROM public.delivery_operational_setting_changes WHERE setting_key IN ('payout_platform_daily_cap_minor',
               'float_low_water_minor', 'payout_max_transfer_minor', 'payout_transfer_fee_minor')) THEN
    RAISE EXCEPTION 'M624 rollback: an M624 setting was changed';
  END IF;
END $r624$;

DROP TRIGGER IF EXISTS earnings_payout ON public.rider_earnings;

DO $r624_drop$
DECLARE r record;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'svc\_wdp\_%' LOOP
    EXECUTE 'DROP FUNCTION ' || r.sig::text;
  END LOOP;
END $r624_drop$;

DROP TABLE public.rider_payout_notices, public.rider_payout_log, public.rider_payout_events, public.delivery_float_ledger,
  public.rider_payout_attempts, public.delivery_float_top_ups, public.rider_payouts;

DO $r624_drop2$
DECLARE r record;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace AND p.proname LIKE 'wdp\_%' LOOP
    EXECUTE 'DROP FUNCTION ' || r.sig::text;
  END LOOP;
END $r624_drop2$;

DELETE FROM public.delivery_operational_settings
 WHERE key IN ('payout_platform_daily_cap_minor', 'float_low_water_minor', 'payout_max_transfer_minor', 'payout_transfer_fee_minor');

-- private.wd_setting_problem as it was before M624.
DO $r624_restore$
BEGIN
  IF EXISTS (SELECT 1 FROM public.delivery_operational_settings WHERE key = 'waaiio_delivery_rider_signup_enabled') THEN
    EXECUTE $q619$
CREATE OR REPLACE FUNCTION private.wd_setting_problem(p_key text, p_value jsonb)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
DECLARE v numeric;
BEGIN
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
    ELSE 'unknown_key' END;
END;
$function$;
$q619$;
  ELSE
    EXECUTE $q603$
CREATE OR REPLACE FUNCTION private.wd_setting_problem(p_key text, p_value jsonb)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
DECLARE v numeric;
BEGIN
  IF p_key = 'waaiio_delivery_enabled' THEN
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
    ELSE 'unknown_key' END;
END;
$function$;
$q603$;
  END IF;
END $r624_restore$;

DO $r624_verify$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'private.wd_setting_problem(text, jsonb)'::regprocedure
                   AND md5(p.prosrc) IN ('bebf7cd30952b60311cb96e09afb2174', 'ffce9c7b85d7e12086f8bc2590b72949')) THEN
    RAISE EXCEPTION 'M624 rollback: wd_setting_problem was not restored';
  END IF;
  IF to_regclass('public.rider_payouts') IS NOT NULL OR EXISTS (SELECT 1 FROM pg_proc WHERE proname LIKE 'wdp\_%' OR proname LIKE 'svc\_wdp\_%') THEN
    RAISE EXCEPTION 'M624 rollback: objects remain';
  END IF;
END $r624_verify$;

COMMIT;
