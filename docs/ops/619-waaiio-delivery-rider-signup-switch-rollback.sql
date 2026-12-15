-- Rollback for M619 (Waaiio Delivery rider sign-up only switch). NOT a migration: copy into a new, reviewed migration
-- with its own number, catalog delta and Owner approval. Tested by lib/__tests__/waaiio-delivery-619.pg.test.ts and
-- the CI rollback proof in the "M619" step.
--
-- READ FIRST:
--   * Run the M624 rollback (docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql) first: M624 restates
--     private.wd_setting_problem on top of M619 and adds the four payout settings it checks.
--   * Revert the app first: the WhatsApp rider handler and the admin settings page read the new key.
--   * If the sign-up switch is on, rolling back closes rider sign-up at once (only the main switch is read again).
--     Applications, members and bank changes already recorded stay as they are.
--   * Rows in delivery_operational_setting_changes for the key are append-only history and stay.
--
-- What it does, in one transaction: deletes the setting row and puts private.wd_setting_problem (M603) and
-- private.wdr_platform_on() (M605) back exactly as those migrations wrote them (same ACL: no app-role EXECUTE).
-- Order: roll back M619 before M605 and M603.
BEGIN;

DELETE FROM public.delivery_operational_settings WHERE key = 'waaiio_delivery_rider_signup_enabled';

CREATE OR REPLACE FUNCTION private.wd_setting_problem(p_key text, p_value jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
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
$$;

CREATE OR REPLACE FUNCTION private.wdr_platform_on() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT COALESCE((SELECT value FROM public.delivery_operational_settings WHERE key = 'waaiio_delivery_enabled') = 'true'::jsonb, false)
$$;

REVOKE ALL ON FUNCTION private.wd_setting_problem(text, jsonb), private.wdr_platform_on()
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
