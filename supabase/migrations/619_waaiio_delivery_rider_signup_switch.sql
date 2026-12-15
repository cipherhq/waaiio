-- M619: Waaiio Delivery — a separate "rider sign-up only" switch (Owner decision 2026-12-14, "Separate sign-up switch").
--
-- Ships OFF. A second operational setting, `waaiio_delivery_rider_signup_enabled`, opens only rider sign-up: WhatsApp
-- RIDER JOIN (and the desk sign-up), admin approval, and the rider's BANK change. Customer checkout, quotes, delivery
-- payments, jobs, offers and earnings still read only the M603 platform switch `waaiio_delivery_enabled`.
--
-- §1  The setting: rule true_is_looser, like the main switch, so turning it on goes through private.wd_set_setting
--     (reason, recorded Owner OK, admin step-up 'delivery_setting_change', change row and audit row). Ships false.
-- §2  private.wd_setting_problem (M603): the new key takes a JSON boolean. Every other key is unchanged.
-- §3  private.wdr_platform_on() (M605): true when EITHER switch is on. Its only callers are the rider sign-up and
--     bank-change functions (wdr_open_app, wdr_start, wdr_whatsapp_state, wdr_member_step, wdr_bank_change_start).
--     Never call it for jobs, offers, quotes, payments or earnings: those read waaiio_delivery_enabled.
--     City activation and a published rider terms version are still required (wdr_start, wdr_whatsapp_state).
--
-- DB-001/DB-002/DB-006: no new function, no SECURITY DEFINER change, no extension call. Both replaced functions keep
-- their signature, attributes (SECURITY INVOKER, search_path ''), and ACL (no EXECUTE for any app role; re-asserted).
-- No table, column, grant or RLS change. Payments, fees, payouts, refunds, orders and lib/rider-dispatch untouched.
-- ROLLBACK: docs/ops/619-waaiio-delivery-rider-signup-switch-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- §1
INSERT INTO public.delivery_operational_settings (key, value, rule, description) VALUES
  ('waaiio_delivery_rider_signup_enabled', 'false', 'true_is_looser',
   'Rider sign-up only (customers can''t order yet). Opens RIDER JOIN, rider approval and bank changes while waaiio_delivery_enabled is off.')
ON CONFLICT (key) DO NOTHING;

-- §2
CREATE OR REPLACE FUNCTION private.wd_setting_problem(p_key text, p_value jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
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
$$;

-- §3
CREATE OR REPLACE FUNCTION private.wdr_platform_on() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT COALESCE((SELECT value FROM public.delivery_operational_settings WHERE key = 'waaiio_delivery_enabled') = 'true'::jsonb, false)
      OR COALESCE((SELECT value FROM public.delivery_operational_settings WHERE key = 'waaiio_delivery_rider_signup_enabled') = 'true'::jsonb, false)
$$;

REVOKE ALL ON FUNCTION private.wd_setting_problem(text, jsonb), private.wdr_platform_on()
  FROM PUBLIC, anon, authenticated, service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- Verify
-- ════════════════════════════════════════════════════════════════════════════
DO $m619_verify$
DECLARE r record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.delivery_operational_settings
                  WHERE key = 'waaiio_delivery_rider_signup_enabled' AND rule = 'true_is_looser') THEN
    RAISE EXCEPTION 'M619: waaiio_delivery_rider_signup_enabled missing or wrong rule';
  END IF;
  IF (SELECT value FROM public.delivery_operational_settings WHERE key = 'waaiio_delivery_rider_signup_enabled') IS DISTINCT FROM 'false'::jsonb
     AND NOT EXISTS (SELECT 1 FROM public.delivery_operational_setting_changes WHERE setting_key = 'waaiio_delivery_rider_signup_enabled') THEN
    RAISE EXCEPTION 'M619: waaiio_delivery_rider_signup_enabled must ship false';
  END IF;
  IF private.wd_setting_problem('waaiio_delivery_rider_signup_enabled', 'true'::jsonb) IS NOT NULL
     OR private.wd_setting_problem('waaiio_delivery_rider_signup_enabled', '1'::jsonb) IS DISTINCT FROM 'not_boolean'
     OR private.wd_setting_problem('waaiio_delivery_enabled', 'false'::jsonb) IS NOT NULL
     OR private.wd_setting_problem('min_rider_age', '17'::jsonb) IS DISTINCT FROM 'out_of_range' THEN
    RAISE EXCEPTION 'M619: wd_setting_problem is wrong';
  END IF;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.oid IN ('private.wd_setting_problem(text, jsonb)'::regprocedure, 'private.wdr_platform_on()'::regprocedure) LOOP
    IF r.prosecdef OR r.proconfig IS DISTINCT FROM ARRAY['search_path=""']
       OR has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
       OR has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M619: % must be INVOKER, search_path '''', with no app-role EXECUTE', r.sig;
    END IF;
  END LOOP;
END $m619_verify$;

COMMIT;
