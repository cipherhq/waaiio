-- ══════════════════════════════════════════════════════════
-- 561: When the business phone number last changed (#1175, slice 5b)
--
-- The admin Sign-in help page warns when the business phone changed recently,
-- because the lost-authenticator WhatsApp code goes to that number. Today no
-- record shows when a merchant changed it (Settings saves it from the browser).
--
-- 1. businesses.phone_changed_at (timestamptz, NULL). Existing rows stay NULL:
--    "not known". No data is changed.
-- 2. trg_stamp_business_phone_changed_at, BEFORE UPDATE, sets it to now() only
--    when phone IS DISTINCT FROM the old value. Never on INSERT. Plain
--    SECURITY INVOKER function (not SECURITY DEFINER: DB-001/002/006 untouched).
--    BEFORE triggers fire in name order, so this one ("trg_stamp…") runs after
--    trg_guard_server_managed_columns ("trg_guard…"): the guard sees the
--    caller's own values, and the stamp is applied after it.
-- 3. guard_server_managed_columns (last defined in M508) gains
--    phone_changed_at, so no client can set it. The rest of its body is M508's,
--    unchanged.
-- No grant, policy or RLS change.
-- ══════════════════════════════════════════════════════════

BEGIN;

-- ── 1. Column ──
ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS phone_changed_at TIMESTAMPTZ;

COMMENT ON COLUMN public.businesses.phone_changed_at IS
  'When phone last changed (M561 trigger). NULL = not known (before M561 or never changed). Server-managed.';

-- ── 2. Stamp trigger ──
CREATE OR REPLACE FUNCTION public.stamp_business_phone_changed_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.phone IS DISTINCT FROM OLD.phone THEN
    NEW.phone_changed_at := now();
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.stamp_business_phone_changed_at() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.stamp_business_phone_changed_at() FROM anon;
REVOKE ALL ON FUNCTION public.stamp_business_phone_changed_at() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.stamp_business_phone_changed_at() TO service_role;

DROP TRIGGER IF EXISTS trg_stamp_business_phone_changed_at ON public.businesses;
CREATE TRIGGER trg_stamp_business_phone_changed_at
  BEFORE UPDATE OF phone ON public.businesses
  FOR EACH ROW
  EXECUTE FUNCTION public.stamp_business_phone_changed_at();

-- ── 3. Guard (M508 body plus phone_changed_at) ──
CREATE OR REPLACE FUNCTION public.guard_server_managed_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_db_owner TEXT;
BEGIN
  -- Allow service_role (used by API routes and cron via PostgREST)
  IF current_setting('role', true) = 'service_role' THEN
    RETURN NEW;
  END IF;

  -- Allow the database owner role (SECURITY DEFINER functions run as the
  -- function owner). The owner of this trigger function is the trusted boundary.
  SELECT r.rolname INTO v_db_owner
    FROM pg_proc p
    JOIN pg_namespace n ON p.pronamespace = n.oid
    JOIN pg_roles r ON p.proowner = r.oid
   WHERE n.nspname = 'public'
     AND p.proname = 'guard_server_managed_columns'
   LIMIT 1;

  IF v_db_owner IS NOT NULL AND current_user = v_db_owner THEN
    RETURN NEW;
  END IF;

  -- 442 columns
  IF NEW.verification_level IS DISTINCT FROM OLD.verification_level THEN
    RAISE EXCEPTION 'verification_level can only be modified by the server';
  END IF;
  IF NEW.verification_status IS DISTINCT FROM OLD.verification_status THEN
    RAISE EXCEPTION 'verification_status can only be modified by the server';
  END IF;
  IF NEW.payout_limit_monthly IS DISTINCT FROM OLD.payout_limit_monthly THEN
    RAISE EXCEPTION 'payout_limit_monthly can only be modified by the server';
  END IF;
  IF NEW.payout_mode IS DISTINCT FROM OLD.payout_mode THEN
    RAISE EXCEPTION 'payout_mode can only be modified by the server';
  END IF;
  IF NEW.custom_fee_percentage IS DISTINCT FROM OLD.custom_fee_percentage THEN
    RAISE EXCEPTION 'custom_fee_percentage can only be modified by the server';
  END IF;
  IF NEW.custom_fee_flat IS DISTINCT FROM OLD.custom_fee_flat THEN
    RAISE EXCEPTION 'custom_fee_flat can only be modified by the server';
  END IF;
  IF NEW.subscription_tier IS DISTINCT FROM OLD.subscription_tier THEN
    RAISE EXCEPTION 'subscription_tier can only be modified by the server';
  END IF;
  IF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    RAISE EXCEPTION 'owner_id can only be modified by the server';
  END IF;
  IF NEW.reseller_id IS DISTINCT FROM OLD.reseller_id THEN
    RAISE EXCEPTION 'reseller_id can only be modified by the server';
  END IF;

  -- 508 control columns
  IF NEW.assigned_channel_id IS DISTINCT FROM OLD.assigned_channel_id THEN
    RAISE EXCEPTION 'assigned_channel_id can only be modified by the server';
  END IF;
  IF NEW.whatsapp_channel_id IS DISTINCT FROM OLD.whatsapp_channel_id THEN
    RAISE EXCEPTION 'whatsapp_channel_id can only be modified by the server';
  END IF;
  IF NEW.wa_method IS DISTINCT FROM OLD.wa_method THEN
    RAISE EXCEPTION 'wa_method can only be modified by the server';
  END IF;
  IF NEW.country_code IS DISTINCT FROM OLD.country_code THEN
    RAISE EXCEPTION 'country_code can only be modified by the server';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'status can only be modified by the server';
  END IF;
  IF NEW.bot_code IS DISTINCT FROM OLD.bot_code THEN
    RAISE EXCEPTION 'bot_code can only be modified by the server';
  END IF;
  IF NEW.trial_ends_at IS DISTINCT FROM OLD.trial_ends_at THEN
    RAISE EXCEPTION 'trial_ends_at can only be modified by the server';
  END IF;
  IF NEW.is_verified IS DISTINCT FROM OLD.is_verified THEN
    RAISE EXCEPTION 'is_verified can only be modified by the server';
  END IF;
  IF NEW.verified_at IS DISTINCT FROM OLD.verified_at THEN
    RAISE EXCEPTION 'verified_at can only be modified by the server';
  END IF;
  IF NEW.verified_by IS DISTINCT FROM OLD.verified_by THEN
    RAISE EXCEPTION 'verified_by can only be modified by the server';
  END IF;
  IF NEW.whatsapp_plan IS DISTINCT FROM OLD.whatsapp_plan THEN
    RAISE EXCEPTION 'whatsapp_plan can only be modified by the server';
  END IF;
  IF NEW.is_whitelabel IS DISTINCT FROM OLD.is_whitelabel THEN
    RAISE EXCEPTION 'is_whitelabel can only be modified by the server';
  END IF;

  -- 561: when the business phone last changed, stamped by
  -- trg_stamp_business_phone_changed_at only.
  IF NEW.phone_changed_at IS DISTINCT FROM OLD.phone_changed_at THEN
    RAISE EXCEPTION 'phone_changed_at can only be modified by the server';
  END IF;

  -- messaging_suspended is guarded by trg_guard_messaging_suspended (363).
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_server_managed_columns() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_server_managed_columns() FROM anon;
REVOKE ALL ON FUNCTION public.guard_server_managed_columns() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.guard_server_managed_columns() TO service_role;

-- ── 4. Self-verification ──
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_class c ON t.tgrelid = c.oid JOIN pg_namespace n ON c.relnamespace = n.oid
     WHERE n.nspname = 'public' AND c.relname = 'businesses' AND t.tgname = 'trg_guard_server_managed_columns'
  ) THEN
    RAISE EXCEPTION '561: trg_guard_server_managed_columns is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_class c ON t.tgrelid = c.oid JOIN pg_namespace n ON c.relnamespace = n.oid
     WHERE n.nspname = 'public' AND c.relname = 'businesses' AND t.tgname = 'trg_stamp_business_phone_changed_at'
  ) THEN
    RAISE EXCEPTION '561: trg_stamp_business_phone_changed_at is missing';
  END IF;
  -- The stamp must fire after the guard (name order).
  IF NOT ('trg_guard_server_managed_columns' < 'trg_stamp_business_phone_changed_at') THEN
    RAISE EXCEPTION '561: trigger order';
  END IF;
END;
$$;

COMMIT;
