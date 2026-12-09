-- Rollback of M599 (rider delivery dispatch, step 1, database core). NOT a migration: copy into a new, reviewed
-- migration with its own number, catalog delta and Owner approval, AFTER reverting the app (the app calls the
-- public.svc_dispatch_*, svc_rider_*, svc_handover_* and svc_delivery_settings_set functions).
--
-- SAFE while the platform setting rider_dispatch_enabled has never been true: then no job, rider link, consent or
-- outbox row exists and nothing a shop or customer sees changes. AFTER launch, reverting DELETES every rider link,
-- delivery job, consent record and hand-over audit row: export them first (the consent log is a record the
-- requirements keep), and move any live job's order to the shop by hand.
--
-- The enum value capability_type 'delivery' stays (PostgreSQL cannot drop an enum value); the app no longer uses it.
-- Drops only what M599 added. business_staff rows that are riders are deleted (they exist only for dispatch).
-- Do NOT run this while M603 (Waaiio Delivery settings) is present: M603's functions call private.dispatch_plan_ok,
-- which this file drops. Roll back M603 first (docs/ops/603-waaiio-delivery-settings-rollback.sql).
BEGIN;

DROP TRIGGER IF EXISTS orders_dispatch_watch ON public.orders;
DROP TRIGGER IF EXISTS business_members_handover_revoke ON public.business_members;
DROP TRIGGER IF EXISTS business_staff_rider_hook ON public.business_staff;
DROP TRIGGER IF EXISTS business_staff_rider_hook_delete ON public.business_staff;
DROP TRIGGER IF EXISTS business_staff_rider_guard ON public.business_staff;
DROP TRIGGER IF EXISTS rider_consents_append_only ON public.rider_consents;
DROP TRIGGER IF EXISTS delivery_job_events_append_only ON public.delivery_job_events;

-- Wrappers first, then the private functions they call, then the tables.
DO $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE (n.nspname = 'public' AND (p.proname LIKE 'svc\_dispatch\_%' OR p.proname LIKE 'svc\_rider\_%'
                     OR p.proname LIKE 'svc\_handover\_%' OR p.proname = 'svc_delivery_settings_set'))
            ORDER BY 1 LOOP
    EXECUTE format('DROP FUNCTION %s', f.sig);
  END LOOP;
END $$;

DO $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'private'
              AND (p.proname LIKE 'dispatch\_%' OR p.proname LIKE 'rider\_%' OR p.proname LIKE 'handover\_%'
                   OR p.proname IN ('delivery_settings_set', 'orders_dispatch_watch', 'business_staff_rider_guard',
                                    'business_staff_rider_hook', 'business_members_handover_revoke'))
            ORDER BY 1 LOOP
    EXECUTE format('DROP FUNCTION %s', f.sig);
  END LOOP;
END $$;

DROP TABLE IF EXISTS public.delivery_message_refs, public.delivery_job_secrets, public.delivery_offers,
  public.delivery_job_events, public.delivery_outbox, public.delivery_jobs, public.rider_shifts, public.delivery_settings,
  public.order_handover_grants, public.rider_consents, public.rider_invites, public.rider_add_drafts,
  public.rider_web_logins, public.rider_web_sessions, private.dispatch_write_marks;

DELETE FROM public.business_staff WHERE is_rider;
DROP INDEX IF EXISTS public.business_staff_one_live_rider_link;
DROP INDEX IF EXISTS public.business_staff_rider_phone_idx;
ALTER TABLE public.business_staff
  DROP CONSTRAINT IF EXISTS business_staff_rider_complete_check,
  DROP CONSTRAINT IF EXISTS business_staff_rider_status_check,
  DROP COLUMN IF EXISTS rider_status_at,
  DROP COLUMN IF EXISTS rider_status,
  DROP COLUMN IF EXISTS rider_phone,
  DROP COLUMN IF EXISTS rider_id,
  DROP COLUMN IF EXISTS is_rider;
DROP TABLE IF EXISTS public.riders;

DELETE FROM public.platform_settings WHERE key = 'rider_dispatch_enabled';

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE (n.nspname = 'private' AND p.proname ~ '^(dispatch_|rider_|handover_)')
                 OR (n.nspname = 'public' AND p.proname ~ '^svc_(dispatch_|rider_|handover_)'))
     OR to_regclass('public.delivery_jobs') IS NOT NULL
     OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'business_staff' AND column_name = 'is_rider') THEN
    RAISE EXCEPTION 'M599 rollback: something M599 added is still there';
  END IF;
END $$;

COMMIT;
