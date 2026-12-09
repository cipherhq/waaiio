-- Rollback for M603 (Waaiio Delivery PR-1: pickup locations, cities, tariffs, operational settings, shop terms,
-- on-call admin, geocode cache). Apply as a reviewed migration, after the app is reverted (the app calls the
-- public.svc_wd_* functions below and the admin step-up actions delivery_tariff_create / delivery_setting_change).
--
-- What it does, in one transaction:
--   1. Drops every function M603 created (public.svc_wd_* wrappers, private.wd_* helpers and decision functions).
--   2. Drops the nine M603 tables (their triggers, policies, indexes and grants, including the column-level
--      SELECT grant to authenticated on business_pickup_locations, go with them). Data in them is lost:
--      pickup locations, tariff versions, settings and their history, shop terms and acceptances, on-call days,
--      geocode cache. Audit rows M603 wrote to admin_audit_logs stay.
--   3. Puts the step-up action CHECK back to the M598 list (fails if a delivery_* step-up row exists: delete those
--      first; they are short-lived grants).
-- Order: roll back M603 before any earlier migration that restates the step-up CHECK (M598) or that M603 builds on
-- (M599's private.dispatch_plan_ok).
-- Proof: on a replay without M603, applying M603 and then this file leaves every function (definition, ACL,
-- owner), column, constraint and trigger in public and private equal to before. The CI step "Waaiio Delivery
-- PR-1 database (M603)" checks it on PostgreSQL 17, and that M603 re-applies to the same catalog.

BEGIN;

DO $rollback$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE (n.nspname = 'public' AND p.proname = ANY (ARRAY['svc_wd_create_tariff', 'svc_wd_decide_pickup', 'svc_wd_geocode_cache_get', 'svc_wd_geocode_cache_put', 'svc_wd_publish_terms', 'svc_wd_quote_context', 'svc_wd_set_city_area', 'svc_wd_set_on_call', 'svc_wd_set_setting', 'svc_wd_set_shop', 'svc_wd_shop_state', 'svc_wd_submit_pickup']))
  LOOP
    EXECUTE format('DROP FUNCTION %s', r.sig);
  END LOOP;
END
$rollback$;

DROP TABLE IF EXISTS public.maps_geocode_cache;
DROP TABLE IF EXISTS public.delivery_on_call_admins;
DROP TABLE IF EXISTS public.waaiio_delivery_shop_settings;
DROP TABLE IF EXISTS public.delivery_shop_terms;
DROP TABLE IF EXISTS public.delivery_operational_setting_changes;
DROP TABLE IF EXISTS public.delivery_operational_settings;
DROP TABLE IF EXISTS public.business_pickup_locations;
DROP TABLE IF EXISTS public.delivery_tariffs;
DROP TABLE IF EXISTS public.delivery_cities;

DO $rollback$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE (n.nspname = 'private' AND p.proname = ANY (ARRAY['wd_append_only', 'wd_city_for_point', 'wd_create_tariff', 'wd_decide_pickup', 'wd_distance_m', 'wd_geocode_cache_get', 'wd_geocode_cache_put', 'wd_latest_terms', 'wd_owner_ok', 'wd_pickup_guard', 'wd_publish_terms', 'wd_quote_context', 'wd_reason_ok', 'wd_rider_pay', 'wd_set_city_area', 'wd_set_on_call', 'wd_set_setting', 'wd_set_shop', 'wd_setting', 'wd_setting_direction', 'wd_setting_problem', 'wd_shop_state', 'wd_submit_pickup', 'wd_tariff_fee', 'wd_tariff_problem']))
    ORDER BY p.proname
  LOOP
    EXECUTE format('DROP FUNCTION %s', r.sig);
  END LOOP;
END
$rollback$;

ALTER TABLE public.admin_step_up_authorizations
  DROP CONSTRAINT IF EXISTS admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations
  ADD CONSTRAINT admin_step_up_authorizations_action_type_check
  CHECK (action_type IN (
    'payout_approve','payout_reject','payout_generate',
    'payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject',
    'reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension',
    'business_status','channel_change_execute',
    'passkey_approve','passkey_remove',
    'customer_suspension',
    'admin_broadcast',
    'subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout',
    'payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve',
    'refund_request_decide',
    'reply_topup','reply_rate_set','reply_rate_remove'
  ));

COMMIT;
