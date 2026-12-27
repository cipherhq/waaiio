-- ════════════════════════════════════════════════════════════════════════════
-- Migration 713: Starter quiet-shop WhatsApp-bot pause (F19/F16).
--
-- Requirements: Owner-approved master r26 F19 (line 42), Q10 (Owner-settled
-- 2026-12-23, line 98), acceptance (line 120, starter-dormancy-db.test.ts).
-- A Starter (free) shop that records NO successful payment (subscription OR customer
-- order) AND buys NO messaging credit for N full calendar months (N = country setting,
-- default 2) has its WhatsApp bot paused. Online shop, links and dashboard stay live. It
-- resumes the same day it takes a payment or buys credit; a customer merely messaging does
-- not. A free shop actively taking customer orders is never paused (Owner 2026-12-27).
-- The owner is emailed 7 days before and on the day. Paying plans are never paused.
--
-- INERT: the pause is COMPUTED, not stored — there is no paused flag to flip. The
-- months + on/off are a COUNTRY SETTING in the versioned commercial config under the
-- new optional `starter_dormancy` key; NO value is written here (default off), so
-- every shop resolves to "not paused" until the Owner's gated activation save sets
-- `starter_dormancy.by_country.NG`. No Nigeria figure in this migration (cost-leak).
--
-- Reuse: the by-country shallow-merge + active-config read mirror M686
-- (reply_fair_use_for_country, platform_config_versions); the service-only +
-- DEFINER/INVOKER + RLS-default-deny pattern mirrors M712 (agent pay). This feature
-- adds NO admin step-up action (the pause is automatic), so M710's CHECK is untouched.
--
-- §1 starter_dormancy_private schema.
-- §2 starter_dormancy_notices guard table (service-only; once-each / rate-limited
--    notice dedup; writes go only through the DEFINER recorder below).
-- §3 country_dormancy_setting(cc, at) — resolves {enabled, months}, default off.
-- §4 is_starter_dormant(business_id, as_of) — the computed pause state.
-- §5 due_dormancy_owner_notices(as_of) — shops owed a 7-day or on-day owner email.
-- §6 record_dormancy_notice(...) — CAS claim of one notice (once-ever or windowed).
-- §7 Contract verification (DB-001/DB-002/DB-003/DB-006).
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Private schema for the SECURITY DEFINER functions.
-- ════════════════════════════════════════════════════════════════════════════
CREATE SCHEMA IF NOT EXISTS starter_dormancy_private;
REVOKE ALL ON SCHEMA starter_dormancy_private FROM PUBLIC;
GRANT USAGE ON SCHEMA starter_dormancy_private TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §2. Notice-sent guard. One row per (business, kind, subject, quiet-episode).
--     Owner emails (warning_7day, paused_day) are once-ever per episode; the
--     customer pointer is rate-limited per (shop, customer) per episode. Writes go
--     only through record_dormancy_notice (DEFINER); service_role has SELECT only.
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.starter_dormancy_notices (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id    uuid NOT NULL,                 -- copied (no FK: survives business delete)
  notice_kind    text NOT NULL CHECK (notice_kind IN ('warning_7day', 'paused_day', 'customer_pointer')),
  subject_key    text NOT NULL,                 -- owner emails: ''(episode-scoped); pointer: the customer E.164 digits
  episode_anchor date NOT NULL,                 -- the effective quiet-clock anchor this notice belongs to
  sent_at        timestamptz NOT NULL DEFAULT now()
);
-- Once-each per (business, kind, subject, episode); the recorder upserts on this key.
CREATE UNIQUE INDEX IF NOT EXISTS starter_dormancy_notices_once
  ON public.starter_dormancy_notices (business_id, notice_kind, subject_key, episode_anchor);

ALTER TABLE public.starter_dormancy_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.starter_dormancy_notices FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.starter_dormancy_notices TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §3. Country dormancy setting: {enabled, months} from the active commercial config
--     under `starter_dormancy`, with by_country[cc] shallow-merged over the global.
--     Absent / unset → disabled (inert). Mirrors M686 reply_fair_use_for_country.
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION starter_dormancy_private.country_dormancy_setting(p_country text, p_as_of timestamptz)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_snap jsonb;
  v_cfg  jsonb;
  v_merged jsonb;
BEGIN
  SELECT config_snapshot INTO v_snap
    FROM public.platform_config_versions
   WHERE effective_from <= p_as_of
   ORDER BY effective_from DESC
   LIMIT 1;

  v_cfg := COALESCE(v_snap -> 'starter_dormancy', '{}'::jsonb);
  v_merged := CASE
    WHEN p_country IS NOT NULL
         AND pg_catalog.jsonb_typeof(v_cfg -> 'by_country' -> p_country) = 'object'
      THEN v_cfg || (v_cfg -> 'by_country' -> p_country)
    ELSE v_cfg
  END;

  RETURN pg_catalog.jsonb_build_object(
    'enabled', COALESCE((v_merged ->> 'enabled')::boolean, false),
    'months',  GREATEST(COALESCE((v_merged ->> 'months')::int, 2), 1)
  );
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §4. is_starter_dormant: the COMPUTED pause state. No stored flag.
--     anchor      = greatest(signup, most recent downgrade receipt) — the day the
--                   shop entered Starter (M505 action='downgrade'); Pro-era activity
--                   does not pre-satisfy the Starter clock.
--     effective   = greatest(anchor, most recent success subscription payment amount>0,
--                   most recent completed top-up, most recent successful CUSTOMER-ORDER
--                   payment amount>0 — all since anchor) — a payment/credit resets the
--                   clock (→ same-day resume; a bare message never does). A free Starter
--                   shop that is actively taking customer orders is NOT paused
--                   (Owner 2026-12-27: customer orders count as activity).
--     pause_at    = effective + N months. paused ⇔ enabled ∧ Starter ∧ as_of ≥ pause_at.
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION starter_dormancy_private.is_starter_dormant(p_business_id uuid, p_as_of timestamptz)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  b            record;
  v_set        jsonb;
  v_enabled    boolean;
  v_months     int;
  v_is_starter boolean;
  v_anchor     timestamptz;
  v_downgrade  timestamptz;
  v_pay        timestamptz;
  v_credit     timestamptz;
  v_order      timestamptz;
  v_effective  timestamptz;
  v_pause_at   timestamptz;
BEGIN
  SELECT id, country_code, COALESCE(subscription_tier, 'free') AS tier, created_at
    INTO b
    FROM public.businesses
   WHERE id = p_business_id;
  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('paused', false, 'reason', 'no_business');
  END IF;

  v_is_starter := (b.tier = 'free');
  v_set     := starter_dormancy_private.country_dormancy_setting(b.country_code::text, p_as_of);
  v_enabled := (v_set ->> 'enabled')::boolean;
  v_months  := (v_set ->> 'months')::int;

  -- Short-circuit: paying plans and dormancy-off countries are never paused.
  IF NOT v_enabled OR NOT v_is_starter THEN
    RETURN pg_catalog.jsonb_build_object(
      'paused', false, 'enabled', v_enabled, 'is_starter', v_is_starter);
  END IF;

  -- anchor = entering Starter: the most recent successful downgrade receipt, else sign-up.
  SELECT pg_catalog.max(sp.created_at) INTO v_downgrade
    FROM public.subscription_payments sp
   WHERE sp.business_id = p_business_id
     AND sp.action = 'downgrade'
     AND sp.status = 'success';
  v_anchor := GREATEST(b.created_at, COALESCE(v_downgrade, b.created_at));

  -- activity since the anchor resets the clock (a paid upgrade/renewal, or a paid top-up).
  SELECT pg_catalog.max(sp.created_at) INTO v_pay
    FROM public.subscription_payments sp
   WHERE sp.business_id = p_business_id
     AND sp.status = 'success'
     AND sp.amount > 0
     AND sp.created_at >= v_anchor;
  SELECT pg_catalog.max(mtp.completed_at) INTO v_credit
    FROM public.messaging_topup_purchases mtp
   WHERE mtp.business_id = p_business_id
     AND mtp.status = 'completed'
     AND mtp.completed_at IS NOT NULL
     AND mtp.completed_at >= v_anchor;

  -- A successful customer-order payment is activity too (Owner 2026-12-27): a free Starter
  -- shop actively selling must not be paused. Money-arrival time is paid_at (created_at
  -- fallback for rows settled without it); success only (payment_status enum: 'success',
  -- never 'completed'), amount>0, live rows only (payments is soft-deletable).
  SELECT pg_catalog.max(COALESCE(p.paid_at, p.created_at)) INTO v_order
    FROM public.payments p
   WHERE p.business_id = p_business_id
     AND p.status = 'success'
     AND p.amount > 0
     AND p.deleted_at IS NULL
     AND COALESCE(p.paid_at, p.created_at) >= v_anchor;

  v_effective := GREATEST(v_anchor, COALESCE(v_pay, v_anchor),
                          COALESCE(v_credit, v_anchor), COALESCE(v_order, v_anchor));
  v_pause_at  := v_effective + pg_catalog.make_interval(months => v_months);

  RETURN pg_catalog.jsonb_build_object(
    'paused',         (p_as_of >= v_pause_at),
    'enabled',        true,
    'is_starter',     true,
    'episode_anchor', v_effective::date,
    'pause_at',       v_pause_at,
    'months',         v_months
  );
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §5. due_dormancy_owner_notices: Starter shops in dormancy-enabled countries owed
--     an owner email now — 'warning_7day' in the 7 days before pause_at, 'paused_day'
--     from pause_at on — and not yet recorded for this episode. The caller resolves
--     the owner address, sends, then records the claim (§6).
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION starter_dormancy_private.due_dormancy_owner_notices(p_as_of timestamptz)
RETURNS TABLE (business_id uuid, notice_kind text, episode_anchor date)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  b          record;
  v_state    jsonb;
  v_pause_at timestamptz;
  v_anchor   date;
  v_kind     text;
BEGIN
  FOR b IN
    SELECT bus.id
      FROM public.businesses bus
     WHERE COALESCE(bus.subscription_tier, 'free') = 'free'
       AND (starter_dormancy_private.country_dormancy_setting(bus.country_code::text, p_as_of) ->> 'enabled')::boolean
  LOOP
    v_state := starter_dormancy_private.is_starter_dormant(b.id, p_as_of);
    IF COALESCE((v_state ->> 'enabled')::boolean, false) IS NOT TRUE THEN
      CONTINUE;
    END IF;
    v_pause_at := (v_state ->> 'pause_at')::timestamptz;
    v_anchor   := (v_state ->> 'episode_anchor')::date;

    IF p_as_of >= v_pause_at THEN
      v_kind := 'paused_day';
    ELSIF p_as_of >= v_pause_at - pg_catalog.make_interval(days => 7) THEN
      v_kind := 'warning_7day';
    ELSE
      CONTINUE;
    END IF;

    -- Not already recorded for this episode (owner notices are once-ever per episode).
    IF NOT EXISTS (
      SELECT 1 FROM public.starter_dormancy_notices n
       WHERE n.business_id = b.id AND n.notice_kind = v_kind
         AND n.subject_key = '' AND n.episode_anchor = v_anchor
    ) THEN
      business_id := b.id; notice_kind := v_kind; episode_anchor := v_anchor;
      RETURN NEXT;
    END IF;
  END LOOP;
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §6. record_dormancy_notice: claim one notice. p_window = interval '0' means
--     once-ever (owner emails); a positive interval rate-limits (customer pointer:
--     re-send only after the window). Returns true iff THIS call claimed the send,
--     so two concurrent callers send once. Writes the guard (DEFINER).
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION starter_dormancy_private.record_dormancy_notice(
  p_business_id  uuid,
  p_notice_kind  text,
  p_subject_key  text,
  p_episode_anchor date,
  p_window       interval,
  p_as_of        timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_rows integer;
BEGIN
  IF p_notice_kind NOT IN ('warning_7day', 'paused_day', 'customer_pointer') THEN
    RAISE EXCEPTION 'invalid_dormancy_notice_kind';
  END IF;

  -- First send for this (business, kind, subject, episode): insert and claim.
  INSERT INTO public.starter_dormancy_notices
    (business_id, notice_kind, subject_key, episode_anchor, sent_at)
  VALUES (p_business_id, p_notice_kind, COALESCE(p_subject_key, ''), p_episode_anchor, p_as_of)
  ON CONFLICT (business_id, notice_kind, subject_key, episode_anchor) DO NOTHING;
  IF FOUND THEN
    RETURN true;
  END IF;

  -- Already recorded. Once-ever notices never re-claim; windowed notices re-claim
  -- only when the last send is older than the window (CAS on the stored sent_at).
  IF p_window <= interval '0' THEN
    RETURN false;
  END IF;

  UPDATE public.starter_dormancy_notices
     SET sent_at = p_as_of
   WHERE business_id = p_business_id AND notice_kind = p_notice_kind
     AND subject_key = COALESCE(p_subject_key, '') AND episode_anchor = p_episode_anchor
     AND sent_at <= p_as_of - p_window;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$$;

-- ── Function grants: service_role-only EXECUTE on the private functions ──
REVOKE ALL ON FUNCTION starter_dormancy_private.country_dormancy_setting(text, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION starter_dormancy_private.country_dormancy_setting(text, timestamptz) TO service_role;
REVOKE ALL ON FUNCTION starter_dormancy_private.is_starter_dormant(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION starter_dormancy_private.is_starter_dormant(uuid, timestamptz) TO service_role;
REVOKE ALL ON FUNCTION starter_dormancy_private.due_dormancy_owner_notices(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION starter_dormancy_private.due_dormancy_owner_notices(timestamptz) TO service_role;
REVOKE ALL ON FUNCTION starter_dormancy_private.record_dormancy_notice(uuid, text, text, date, interval, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION starter_dormancy_private.record_dormancy_notice(uuid, text, text, date, interval, timestamptz) TO service_role;

-- ── Public SECURITY INVOKER wrappers (service_role-only) for PostgREST/.rpc() ──
CREATE OR REPLACE FUNCTION public.is_starter_dormant(p_business_id uuid, p_as_of timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT starter_dormancy_private.is_starter_dormant(p_business_id, p_as_of)
$$;
REVOKE ALL ON FUNCTION public.is_starter_dormant(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_starter_dormant(uuid, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.due_dormancy_owner_notices(p_as_of timestamptz DEFAULT now())
RETURNS TABLE (business_id uuid, notice_kind text, episode_anchor date)
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT * FROM starter_dormancy_private.due_dormancy_owner_notices(p_as_of)
$$;
REVOKE ALL ON FUNCTION public.due_dormancy_owner_notices(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.due_dormancy_owner_notices(timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.record_dormancy_notice(
  p_business_id uuid, p_notice_kind text, p_subject_key text,
  p_episode_anchor date, p_window interval DEFAULT interval '0', p_as_of timestamptz DEFAULT now()
) RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT starter_dormancy_private.record_dormancy_notice(
    p_business_id, p_notice_kind, p_subject_key, p_episode_anchor, p_window, p_as_of)
$$;
REVOKE ALL ON FUNCTION public.record_dormancy_notice(uuid, text, text, date, interval, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_dormancy_notice(uuid, text, text, date, interval, timestamptz) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §7. Contract verification (DB-001/DB-002/DB-003/DB-006). Fails closed if any
--     invariant is wrong, so a bad replay can never ship.
-- ════════════════════════════════════════════════════════════════════════════
DO $contract$
DECLARE
  f text;
  a record;
BEGIN
  -- Private functions: SECURITY DEFINER, search_path='' (stored as {search_path=""}), service_role-only.
  FOR f IN SELECT unnest(ARRAY[
    'starter_dormancy_private.country_dormancy_setting(text,timestamptz)',
    'starter_dormancy_private.is_starter_dormant(uuid,timestamptz)',
    'starter_dormancy_private.due_dormancy_owner_notices(timestamptz)',
    'starter_dormancy_private.record_dormancy_notice(uuid,text,text,date,interval,timestamptz)'])
  LOOP
    SELECT prosecdef, proconfig INTO a FROM pg_catalog.pg_proc WHERE oid = f::regprocedure;
    IF NOT a.prosecdef OR a.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN
      RAISE EXCEPTION 'M713 function % must be SECURITY DEFINER with search_path=''''', f;
    END IF;
    IF pg_catalog.has_function_privilege('anon', f::regprocedure, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', f::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'M713 private function % must not be executable by anon/authenticated', f;
    END IF;
  END LOOP;

  -- Public wrappers: SECURITY INVOKER, search_path='', service_role-only, no PUBLIC/anon/authenticated.
  FOR f IN SELECT unnest(ARRAY[
    'public.is_starter_dormant(uuid,timestamptz)',
    'public.due_dormancy_owner_notices(timestamptz)',
    'public.record_dormancy_notice(uuid,text,text,date,interval,timestamptz)'])
  LOOP
    SELECT prosecdef, proconfig INTO a FROM pg_catalog.pg_proc WHERE oid = f::regprocedure;
    IF a.prosecdef OR a.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN
      RAISE EXCEPTION 'M713 public wrapper % must be SECURITY INVOKER with search_path=''''', f;
    END IF;
    IF pg_catalog.has_function_privilege('anon', f::regprocedure, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', f::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'M713 public wrapper % must not be executable by anon/authenticated', f;
    END IF;
    IF NOT pg_catalog.has_function_privilege('service_role', f::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION 'M713 public wrapper % must be executable by service_role', f;
    END IF;
  END LOOP;

  -- Guard table: RLS on, no anon/authenticated/service_role write, no anon/authenticated read.
  IF NOT (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.starter_dormancy_notices'::regclass) THEN
    RAISE EXCEPTION 'M713 starter_dormancy_notices must have RLS enabled';
  END IF;
  IF pg_catalog.has_table_privilege('anon', 'public.starter_dormancy_notices', 'SELECT')
     OR pg_catalog.has_table_privilege('authenticated', 'public.starter_dormancy_notices', 'SELECT') THEN
    RAISE EXCEPTION 'M713 starter_dormancy_notices must not be readable by anon/authenticated';
  END IF;
  IF pg_catalog.has_table_privilege('service_role', 'public.starter_dormancy_notices', 'INSERT')
     OR pg_catalog.has_table_privilege('service_role', 'public.starter_dormancy_notices', 'UPDATE')
     OR pg_catalog.has_table_privilege('service_role', 'public.starter_dormancy_notices', 'DELETE') THEN
    RAISE EXCEPTION 'M713 starter_dormancy_notices must not grant service_role direct write (DEFINER only)';
  END IF;
  IF NOT pg_catalog.has_table_privilege('service_role', 'public.starter_dormancy_notices', 'SELECT') THEN
    RAISE EXCEPTION 'M713 starter_dormancy_notices must be readable by service_role';
  END IF;
END;
$contract$;

COMMIT;
