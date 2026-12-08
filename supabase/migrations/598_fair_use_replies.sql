-- M598: fair-use limit on WhatsApp bot replies, per plan (requirements r4.2, Owner "build approved" 2026-12-08).
--
-- Since 1 Oct 2026 Meta charges for service replies past 1,000 per number per month. Shops on a number Waaiio
-- pays Meta for (shared, or Waaiio-hosted dedicated) now get a number of free replies a month per plan. Past it,
-- each extra reply is priced from the shop's messaging credit; with no credit, orders in progress still finish
-- (grace, capped) and other replies are refused with 'reply_limit_no_credit'. Shops that pay Meta themselves
-- (payer = 'merchant', M564) are never counted. Every number is config, saved by an admin; nothing is charged
-- until an admin saves `reply_fair_use` and an extra-reply price.
--
-- §1. message_send_attempts: billing_purpose, flow_active (set by the server at insert, never changed),
--     reply_allowance + reply_trial (the stamp, set once by the billing check), rate_source + rate_override_id
--     (the over-limit price source, set once by authorize), meta_billable / meta_pricing_type /
--     meta_pricing_category / meta_pricing_subtype (Meta's status-webhook pricing, first value wins).
--     Guard trigger in the M564 style; CHECK reply_allowance IS NULL OR payer IS NULL.
-- §2. Definer-only tables (RLS on, no policies, no anon/authenticated grants; service_role may only read):
--     business_reply_usage, business_reply_trial_usage, payment_step_reply_usage,
--     business_reply_rate_overrides, business_reply_price_notices, reply_limit_notice_claims, reply_fair_use_alerts.
-- §3. authorize_message_send(uuid, uuid, timestamptz, text): a new overload built from the live 3-arg body
--     (M461 + M551, read with pg_get_functiondef), plus a price class: exempt / included / grace cost 0 and skip
--     the spend cap; over_limit uses the lower of the shop's active override and rates[country].service_over_limit
--     (no country price = 0, 'none'); NULL = today's logic exactly. The 3-arg overload becomes a wrapper that
--     passes NULL. The 1-arg overload is unchanged.
-- §4. check_or_authorize_send: the M564 body plus one block for business-scoped 'service' attempts that Waaiio
--     pays for. It locks the month's usage row, works out the class, calls authorize with it, and stamps and
--     counts only when authorize says yes (grace is a second call in the same transaction).
-- §5. settle_message_cost: a real release gives the stamped count back, in the month it was counted.
-- §6. Config: `reply_fair_use` is a commercial key (validated, versioned, in every snapshot list and the
--     guard); rates[country].service_over_limit and service_over_limit_max (the ceiling, checked in the same
--     save) become allowed rate keys.
-- §7. Admin: free-reply top-up (<= 600, this month only) and the per-shop extra-reply price (same or lower than
--     the country price; 0 ends by month end; others within 3 months), each with step-up and an audit row.
--     record_message_pricing for the webhook; the once-a-day customer notice claim; the price-notice claim.
--
-- Lock order everywhere: attempt -> business_reply_usage -> payment_step_reply_usage -> business_reply_trial_usage
-- -> messaging_spend_periods -> messaging_allowances. Overrides are read without a lock.
-- DB-002: every function restated or created is SECURITY DEFINER with search_path '' (or an INVOKER helper
-- with no app-role EXECUTE), with its ACL restated; in-place rewrites keep owner, schema and ACL (checked).
-- DB-001/DB-006: no extension call. DB-003: every new table has RLS on and no anon/authenticated grant.
-- Unchanged: own-number payer logic, marketing / utility / authentication / SMS prices, the spend cap for priced
-- sends, M536 guards, settlement of non-service sends, payments, payouts, fees and refunds.
-- ROLLBACK: docs/ops/598-fair-use-replies-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- ════════════════════════════════════════════════════════════════════════════
-- §2a. Override table first (the attempt column references it)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.business_reply_rate_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  rate_minor integer NOT NULL CHECK (rate_minor >= 0),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 500),
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  removed_by uuid,
  removed_reason text,
  set_step_up_id uuid NOT NULL UNIQUE,
  remove_step_up_id uuid UNIQUE,
  CONSTRAINT business_reply_rate_overrides_window CHECK (ends_at > starts_at),
  CONSTRAINT business_reply_rate_overrides_removed CHECK (
    (removed_at IS NULL AND removed_by IS NULL AND removed_reason IS NULL AND remove_step_up_id IS NULL)
    OR (removed_at IS NOT NULL AND removed_reason IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS business_reply_rate_overrides_one_active
  ON public.business_reply_rate_overrides (business_id) WHERE removed_at IS NULL;
COMMENT ON TABLE public.business_reply_rate_overrides IS
  'M598: per-shop extra-reply price (discount only). Never deleted; only the removal fields change, once.';

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Attempt columns and guard
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.message_send_attempts
  ADD COLUMN IF NOT EXISTS billing_purpose text,
  ADD COLUMN IF NOT EXISTS flow_active boolean,
  ADD COLUMN IF NOT EXISTS reply_allowance text,
  ADD COLUMN IF NOT EXISTS reply_trial boolean,
  ADD COLUMN IF NOT EXISTS rate_source text,
  ADD COLUMN IF NOT EXISTS rate_override_id uuid REFERENCES public.business_reply_rate_overrides(id),
  ADD COLUMN IF NOT EXISTS meta_billable boolean,
  ADD COLUMN IF NOT EXISTS meta_pricing_type text,
  ADD COLUMN IF NOT EXISTS meta_pricing_category text,
  ADD COLUMN IF NOT EXISTS meta_pricing_subtype text;

ALTER TABLE public.message_send_attempts DROP CONSTRAINT IF EXISTS message_send_attempts_billing_purpose_check;
ALTER TABLE public.message_send_attempts ADD CONSTRAINT message_send_attempts_billing_purpose_check
  CHECK (billing_purpose IS NULL OR billing_purpose IN (
    'payment_receipt', 'paid_check', 'payment_step', 'refund', 'security', 'staff_chat', 'delivery_update', 'bill_sent'));
ALTER TABLE public.message_send_attempts DROP CONSTRAINT IF EXISTS message_send_attempts_reply_allowance_check;
ALTER TABLE public.message_send_attempts ADD CONSTRAINT message_send_attempts_reply_allowance_check
  CHECK (reply_allowance IS NULL OR (reply_allowance IN ('included', 'exempt', 'over_limit', 'grace') AND payer IS NULL));
ALTER TABLE public.message_send_attempts DROP CONSTRAINT IF EXISTS message_send_attempts_rate_source_check;
ALTER TABLE public.message_send_attempts ADD CONSTRAINT message_send_attempts_rate_source_check
  CHECK (rate_source IS NULL OR rate_source IN ('override', 'country', 'none'));
ALTER TABLE public.message_send_attempts DROP CONSTRAINT IF EXISTS message_send_attempts_meta_pricing_check;
ALTER TABLE public.message_send_attempts ADD CONSTRAINT message_send_attempts_meta_pricing_check
  CHECK (coalesce(length(meta_pricing_type), 0) <= 64 AND coalesce(length(meta_pricing_category), 0) <= 64
         AND coalesce(length(meta_pricing_subtype), 0) <= 64);

COMMENT ON COLUMN public.message_send_attempts.billing_purpose IS
  'M598: why this message was sent (fixed list, lib/messaging/reply-fair-use.ts). Set by the server at insert; never changes.';
COMMENT ON COLUMN public.message_send_attempts.flow_active IS
  'M598: the customer had a transaction in progress when this reply was sent. Set at insert; never changes.';
COMMENT ON COLUMN public.message_send_attempts.reply_allowance IS
  'M598: fair-use class (included, exempt, over_limit, grace). Set once by check_or_authorize_send after authorize says yes.';
COMMENT ON COLUMN public.message_send_attempts.rate_source IS
  'M598: over-limit price source (override, country, none). Set once by authorize_message_send; NULL for every other class.';

CREATE OR REPLACE FUNCTION private.message_attempt_fair_use_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.reply_allowance IS NOT NULL OR NEW.reply_trial IS NOT NULL OR NEW.rate_source IS NOT NULL
       OR NEW.rate_override_id IS NOT NULL OR NEW.meta_billable IS NOT NULL OR NEW.meta_pricing_type IS NOT NULL
       OR NEW.meta_pricing_category IS NOT NULL OR NEW.meta_pricing_subtype IS NOT NULL THEN
      RAISE EXCEPTION 'message attempt billing stamps are set by the billing check only' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.billing_purpose IS DISTINCT FROM OLD.billing_purpose OR NEW.flow_active IS DISTINCT FROM OLD.flow_active THEN
    RAISE EXCEPTION 'message attempt billing purpose cannot change' USING ERRCODE = '42501';
  END IF;
  IF (OLD.reply_allowance IS NOT NULL AND NEW.reply_allowance IS DISTINCT FROM OLD.reply_allowance)
     OR (OLD.reply_trial IS NOT NULL AND NEW.reply_trial IS DISTINCT FROM OLD.reply_trial)
     OR (OLD.rate_source IS NOT NULL AND NEW.rate_source IS DISTINCT FROM OLD.rate_source)
     OR (OLD.rate_override_id IS NOT NULL AND NEW.rate_override_id IS DISTINCT FROM OLD.rate_override_id)
     OR (OLD.meta_billable IS NOT NULL AND NEW.meta_billable IS DISTINCT FROM OLD.meta_billable)
     OR (OLD.meta_pricing_type IS NOT NULL AND NEW.meta_pricing_type IS DISTINCT FROM OLD.meta_pricing_type)
     OR (OLD.meta_pricing_category IS NOT NULL AND NEW.meta_pricing_category IS DISTINCT FROM OLD.meta_pricing_category)
     OR (OLD.meta_pricing_subtype IS NOT NULL AND NEW.meta_pricing_subtype IS DISTINCT FROM OLD.meta_pricing_subtype) THEN
    RAISE EXCEPTION 'message attempt billing stamps cannot change once set' USING ERRCODE = '42501';
  END IF;

  -- Inside check_or_authorize_send / authorize_message_send / record_message_pricing (SECURITY DEFINER, one owner)
  -- current_user is that owner.
  IF current_user IS DISTINCT FROM (
    SELECT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p
     WHERE p.oid = pg_catalog.to_regprocedure('public.check_or_authorize_send(uuid)')
  ) THEN
    RAISE EXCEPTION 'message attempt billing stamps are set by the billing check only' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.message_attempt_fair_use_guard() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_message_attempt_fair_use_insert ON public.message_send_attempts;
CREATE TRIGGER trg_message_attempt_fair_use_insert
  BEFORE INSERT ON public.message_send_attempts FOR EACH ROW
  WHEN (NEW.reply_allowance IS NOT NULL OR NEW.reply_trial IS NOT NULL OR NEW.rate_source IS NOT NULL
        OR NEW.rate_override_id IS NOT NULL OR NEW.meta_billable IS NOT NULL OR NEW.meta_pricing_type IS NOT NULL
        OR NEW.meta_pricing_category IS NOT NULL OR NEW.meta_pricing_subtype IS NOT NULL)
  EXECUTE FUNCTION private.message_attempt_fair_use_guard();

DROP TRIGGER IF EXISTS trg_message_attempt_fair_use_update ON public.message_send_attempts;
CREATE TRIGGER trg_message_attempt_fair_use_update
  BEFORE UPDATE ON public.message_send_attempts FOR EACH ROW
  WHEN (NEW.billing_purpose IS DISTINCT FROM OLD.billing_purpose OR NEW.flow_active IS DISTINCT FROM OLD.flow_active
        OR NEW.reply_allowance IS DISTINCT FROM OLD.reply_allowance OR NEW.reply_trial IS DISTINCT FROM OLD.reply_trial
        OR NEW.rate_source IS DISTINCT FROM OLD.rate_source OR NEW.rate_override_id IS DISTINCT FROM OLD.rate_override_id
        OR NEW.meta_billable IS DISTINCT FROM OLD.meta_billable OR NEW.meta_pricing_type IS DISTINCT FROM OLD.meta_pricing_type
        OR NEW.meta_pricing_category IS DISTINCT FROM OLD.meta_pricing_category
        OR NEW.meta_pricing_subtype IS DISTINCT FROM OLD.meta_pricing_subtype)
  EXECUTE FUNCTION private.message_attempt_fair_use_guard();

-- Overrides: never deleted; only the removal fields change, once.
CREATE OR REPLACE FUNCTION private.reply_rate_override_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'reply price overrides are never deleted' USING ERRCODE = '42501';
  END IF;
  IF OLD.removed_at IS NOT NULL
     OR (NEW.id, NEW.business_id, NEW.currency_code, NEW.rate_minor, NEW.reason, NEW.starts_at, NEW.ends_at,
         NEW.created_by, NEW.created_at, NEW.set_step_up_id)
        IS DISTINCT FROM
        (OLD.id, OLD.business_id, OLD.currency_code, OLD.rate_minor, OLD.reason, OLD.starts_at, OLD.ends_at,
         OLD.created_by, OLD.created_at, OLD.set_step_up_id) THEN
    RAISE EXCEPTION 'a reply price override can only be removed, once' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.reply_rate_override_guard() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS trg_reply_rate_override_guard ON public.business_reply_rate_overrides;
CREATE TRIGGER trg_reply_rate_override_guard
  BEFORE UPDATE OR DELETE ON public.business_reply_rate_overrides FOR EACH ROW
  EXECUTE FUNCTION private.reply_rate_override_guard();

-- ════════════════════════════════════════════════════════════════════════════
-- §2b. Usage and notice tables
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.business_reply_usage (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  period_start timestamptz NOT NULL,
  included_count integer NOT NULL DEFAULT 0 CHECK (included_count >= 0),
  exempt_count integer NOT NULL DEFAULT 0 CHECK (exempt_count >= 0),
  over_limit_count integer NOT NULL DEFAULT 0 CHECK (over_limit_count >= 0),
  grace_count integer NOT NULL DEFAULT 0 CHECK (grace_count >= 0),
  topup_count integer NOT NULL DEFAULT 0 CHECK (topup_count >= 0),
  -- Included replies this month that came out of a Free shop's trial total; the rest of included_count
  -- in a trial month came out of the month's admin top-up.
  trial_included_count integer NOT NULL DEFAULT 0 CHECK (trial_included_count >= 0),
  warned_80_at timestamptz,
  warned_100_at timestamptz,
  warned_no_credit_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, period_start),
  CONSTRAINT business_reply_usage_month CHECK (period_start = date_trunc('month', period_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
);
COMMENT ON TABLE public.business_reply_usage IS
  'M598: WhatsApp replies counted per shop per UTC month. Written only by the billing functions.';

CREATE TABLE IF NOT EXISTS public.business_reply_trial_usage (
  business_id uuid PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  trial_replies_used integer NOT NULL DEFAULT 0 CHECK (trial_replies_used >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.business_reply_trial_usage IS
  'M598: free replies used during the 14-day trial, across months (Owner Q1b: 300 for the whole trial).';

CREATE TABLE IF NOT EXISTS public.payment_step_reply_usage (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  recipient_phone text NOT NULL,
  usage_date date NOT NULL,
  count integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (business_id, recipient_phone, usage_date)
);
COMMENT ON TABLE public.payment_step_reply_usage IS
  'M598: free replies while a customer is paying, per customer per shop per UTC day (cap 30, R-X1a).';

CREATE TABLE IF NOT EXISTS public.business_reply_price_notices (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  last_notified_minor integer CHECK (last_notified_minor >= 0),
  notified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, currency_code)
);
COMMENT ON TABLE public.business_reply_price_notices IS
  'M598: the extra-reply price each shop was last emailed (O3). One email per real change, whatever triggered it.';

CREATE TABLE IF NOT EXISTS public.reply_limit_notice_claims (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  recipient_phone text NOT NULL,
  notice_date date NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, recipient_phone, notice_date)
);
COMMENT ON TABLE public.reply_limit_notice_claims IS
  'M598: one "can''t reply right now" notice per customer per shop per UTC day (R-D4).';

CREATE TABLE IF NOT EXISTS public.reply_fair_use_alerts (
  period_start timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('config_missing', 'config_malformed', 'missing_service_over_limit')),
  country_code text NOT NULL DEFAULT '',
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (period_start, kind, country_code)
);
COMMENT ON TABLE public.reply_fair_use_alerts IS
  'M598: config faults seen by the fair-use check, one row per month, kind and country (admin view).';

DO $m598_tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['business_reply_usage', 'business_reply_trial_usage', 'payment_step_reply_usage',
                           'business_reply_rate_overrides', 'business_reply_price_notices',
                           'reply_limit_notice_claims', 'reply_fair_use_alerts'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role', t);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO service_role', t);
  END LOOP;
END $m598_tables$;

-- ════════════════════════════════════════════════════════════════════════════
-- §6a. Settings validation helpers (INVOKER, no app-role EXECUTE)
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION private.reply_fair_use_timestamp_ok(p jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF p IS NULL OR jsonb_typeof(p) = 'null' THEN RETURN true; END IF;
  IF jsonb_typeof(p) <> 'string' THEN RETURN false; END IF;
  PERFORM (p #>> '{}')::timestamptz;
  RETURN true;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;

-- A jsonb number as a whole integer (100 and 100.0 alike); NULL when it is not a whole number from 0 to 2147483647.
-- Every read of a fair-use number or an extra-reply price goes through this, so a value such as 13.0 never
-- breaks a cast; the callers treat NULL as "no limit / no price" (the reply is included, never refused).
CREATE OR REPLACE FUNCTION private.reply_jsonb_whole(v jsonb) RETURNS integer
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE n numeric;
BEGIN
  IF v IS NULL OR jsonb_typeof(v) <> 'number' THEN RETURN NULL; END IF;
  n := (v #>> '{}')::numeric;
  IF n < 0 OR n <> trunc(n) OR n > 2147483647 THEN RETURN NULL; END IF;
  RETURN n::integer;
END;
$$;

-- Release condition: the fair-use settings may be saved (which starts counting against the limits, now or at
-- counting_starts_at) only after the warnings, emails and staff "Top up" text (PR-B) are live. M598 ships this
-- as false; the release that ships PR-B replaces it with true in its own small migration, with Owner approval.
CREATE OR REPLACE FUNCTION private.reply_fair_use_release_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ SELECT false $$;

-- NULL when `reply_fair_use` is valid, else the first problem.
CREATE OR REPLACE FUNCTION private.reply_fair_use_problem(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; v jsonb; c text; cv jsonb; n numeric;
BEGIN
  IF p IS NULL THEN RETURN 'missing'; END IF;
  IF jsonb_typeof(p) <> 'object' THEN RETURN 'reply_fair_use must be an object'; END IF;
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF k NOT IN ('monthly_free_replies_by_tier', 'trial_free_replies', 'reply_grace_per_month',
                 'payment_step_exempt_daily_cap', 'soft_until', 'counting_starts_at', 'meta_cost_usd_rates') THEN
      RETURN format('unknown key "%s"', k);
    END IF;
  END LOOP;
  IF jsonb_typeof(p -> 'monthly_free_replies_by_tier') IS DISTINCT FROM 'object'
     OR (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(p -> 'monthly_free_replies_by_tier') x)
        IS DISTINCT FROM ARRAY['business', 'free', 'growth'] THEN
    RETURN 'monthly_free_replies_by_tier must have exactly free, growth and business';
  END IF;
  FOR k, v IN SELECT * FROM jsonb_each(p -> 'monthly_free_replies_by_tier')
    UNION ALL SELECT x, p -> x FROM unnest(ARRAY['trial_free_replies', 'reply_grace_per_month', 'payment_step_exempt_daily_cap']) x
  LOOP
    IF v IS NULL OR jsonb_typeof(v) <> 'number' THEN RETURN format('%s must be a whole number', k); END IF;
    n := (v #>> '{}')::numeric;
    IF n < 0 OR n <> floor(n) OR n > 1000000 THEN RETURN format('%s must be a whole number from 0 to 1000000', k); END IF;
  END LOOP;
  IF NOT private.reply_fair_use_timestamp_ok(p -> 'soft_until') THEN RETURN 'soft_until must be a date and time or null'; END IF;
  IF NOT private.reply_fair_use_timestamp_ok(p -> 'counting_starts_at') THEN RETURN 'counting_starts_at must be a date and time or null'; END IF;
  IF p ? 'meta_cost_usd_rates' THEN
    IF jsonb_typeof(p -> 'meta_cost_usd_rates') <> 'object' THEN RETURN 'meta_cost_usd_rates must be an object'; END IF;
    FOR c, cv IN SELECT * FROM jsonb_each(p -> 'meta_cost_usd_rates') LOOP
      IF c !~ '^[A-Z]{2}$' THEN RETURN format('meta_cost_usd_rates: invalid country "%s"', c); END IF;
      IF jsonb_typeof(cv) <> 'object' THEN RETURN format('meta_cost_usd_rates[%s] must be an object', c); END IF;
      FOR k, v IN SELECT * FROM jsonb_each(cv) LOOP
        IF k NOT IN ('marketing', 'utility', 'authentication', 'service') THEN
          RETURN format('meta_cost_usd_rates[%s]: unknown category "%s"', c, k);
        END IF;
        IF jsonb_typeof(v) <> 'number' OR (v #>> '{}')::numeric < 0 THEN
          RETURN format('meta_cost_usd_rates[%s][%s] must be a number of 0 or more', c, k);
        END IF;
      END LOOP;
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

-- The over-limit price must have a ceiling and stay at or under it, in the same save (O1).
CREATE OR REPLACE FUNCTION private.reply_price_ceiling_problem(p_rates jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF p_rates ? 'service_over_limit' THEN
    IF NOT p_rates ? 'service_over_limit_max' THEN
      RETURN 'service_over_limit needs service_over_limit_max (3x Meta''s cost) in the same save';
    END IF;
    IF (p_rates ->> 'service_over_limit')::numeric > (p_rates ->> 'service_over_limit_max')::numeric THEN
      RETURN 'service_over_limit is above service_over_limit_max';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

-- The extra-reply settings as the billing check uses them: the value when valid, else NULL (fail safe).
CREATE OR REPLACE FUNCTION private.reply_fair_use_settings(p jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT CASE WHEN private.reply_fair_use_problem(p) IS NULL THEN p END
$$;

REVOKE ALL ON FUNCTION private.reply_fair_use_timestamp_ok(jsonb), private.reply_fair_use_problem(jsonb),
  private.reply_price_ceiling_problem(jsonb), private.reply_fair_use_settings(jsonb),
  private.reply_jsonb_whole(jsonb), private.reply_fair_use_release_ready()
  FROM PUBLIC, anon, authenticated, service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §3. authorize_message_send 4-arg overload from the live 3-arg body, then the 3-arg wrapper
-- ════════════════════════════════════════════════════════════════════════════
DO $m598_authorize$
DECLARE
  v_src_oid oid := to_regprocedure('public.authorize_message_send(uuid,uuid,timestamp with time zone)');
  v_def text;
  v_count int;
  r record;
  c_class CONSTANT text := '/* M598: fair-use price class (R-L2, R-P3). NULL = the pricing above, unchanged. */
  IF p_price_class IS NOT NULL THEN
    IF v_category IS DISTINCT FROM ''service'' OR p_price_class NOT IN (''included'', ''exempt'', ''grace'', ''over_limit'') THEN
      RETURN jsonb_build_object(''authorized'', false, ''reason'', ''invalid_price_class'');
    END IF;
    IF p_price_class = ''over_limit'' THEN
      /* a whole number (13 or 13.0); anything else is no price: cost 0, source none, admin alert */
      v_resolved_cost := private.reply_jsonb_whole(v_currency_bucket -> ''rates'' -> v_country -> ''service_over_limit'');
      IF v_resolved_cost IS NOT NULL THEN
        v_rate_source := ''country'';
        SELECT o.id, o.rate_minor INTO v_override_id, v_override_minor
          FROM public.business_reply_rate_overrides o
         WHERE o.business_id = v_attempt.business_id
           AND o.removed_at IS NULL
           AND o.starts_at <= p_decision_time
           AND o.ends_at > p_decision_time
           AND o.currency_code = v_resolved_currency;
        IF v_override_id IS NOT NULL AND v_override_minor <= v_resolved_cost THEN
          v_resolved_cost := v_override_minor;
          v_rate_source := ''override'';
          v_rate_override_id := v_override_id;
        END IF;
      ELSE
        v_resolved_cost := 0;
        v_rate_source := ''none'';
      END IF;
    ELSE
      v_resolved_cost := 0;
    END IF;
  END IF;

  IF v_resolved_cost IS NULL OR v_resolved_cost < 0 THEN';
BEGIN
  IF to_regprocedure('public.authorize_message_send(uuid,uuid,timestamp with time zone,text)') IS NULL THEN
    IF v_src_oid IS NULL THEN RAISE EXCEPTION 'M598: authorize_message_send(uuid,uuid,timestamptz) is missing'; END IF;
    v_def := pg_get_functiondef(v_src_oid);
    IF v_def NOT LIKE '%M551: SMS units%' THEN
      RAISE EXCEPTION 'M598: the 3-arg authorize_message_send is not the M461 + M551 body';
    END IF;
    FOR r IN SELECT * FROM (VALUES
      (1, 'p_decision_time timestamp with time zone\)',
          'p_decision_time timestamp with time zone, p_price_class text)'),
      (2, 'v_reservation_expires_at TIMESTAMPTZ;',
          'v_reservation_expires_at TIMESTAMPTZ;
  -- M598: over-limit price source
  v_rate_source TEXT;
  v_rate_override_id UUID;
  v_override_id UUID;
  v_override_minor INTEGER;'),
      (3, 'IF\s+v_resolved_cost\s+IS\s+NULL\s+OR\s+v_resolved_cost\s*<\s*0\s+THEN', c_class),
      (4, 'IF\s+v_period\.reserved_minor\s*\+\s*v_period\.spent_minor\s*\+\s*v_resolved_cost\s*>\s*v_period\.cap_minor\s+THEN',
          '/* M598: a price class at cost 0 skips the spend cap */
  IF (p_price_class IS NULL OR v_resolved_cost > 0)
     AND v_period.reserved_minor + v_period.spent_minor + v_resolved_cost > v_period.cap_minor THEN'),
      (5, 'reservation_expires_at\s*=\s*v_reservation_expires_at\s+WHERE\s+id\s*=\s*p_attempt_id;',
          'reservation_expires_at = v_reservation_expires_at,
        rate_source = v_rate_source,
        rate_override_id = v_rate_override_id
    WHERE id = p_attempt_id;'),
      (6, '''idempotent'',\s*false\s*\);',
          '''idempotent'', false,
    ''price_class'', p_price_class,
    ''rate_source'', v_rate_source
  );')
    ) AS t(n, pattern, replacement) ORDER BY n LOOP
      SELECT count(*) INTO v_count FROM regexp_matches(v_def, r.pattern, 'g');
      IF v_count <> 1 THEN
        RAISE EXCEPTION 'M598: authorize pattern % matches % times, expected exactly 1', r.n, v_count;
      END IF;
      v_def := regexp_replace(v_def, r.pattern, r.replacement);
    END LOOP;
    EXECUTE v_def;
  END IF;
END $m598_authorize$;

-- No app role calls the price-class overload: only the 3-arg wrapper and the fair-use block inside
-- check_or_authorize_send do, both as the function owner. service_role keeps the 3-arg and 1-arg forms.
REVOKE ALL ON FUNCTION public.authorize_message_send(uuid, uuid, timestamptz, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.authorize_message_send(p_attempt_id uuid, p_config_id uuid, p_decision_time timestamp with time zone)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- M598: the pricing lives in the 4-arg overload; no price class = today's logic exactly.
  RETURN public.authorize_message_send(p_attempt_id, p_config_id, p_decision_time, NULL::text);
END;
$$;
REVOKE ALL ON FUNCTION public.authorize_message_send(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.authorize_message_send(uuid, uuid, timestamptz) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §4. The fair-use block and check_or_authorize_send
-- ════════════════════════════════════════════════════════════════════════════

-- Runs only inside check_or_authorize_send (no app-role EXECUTE), under its attempt row lock.
-- Returns NULL when fair use does not apply (counting not started yet): today's path then runs.
CREATE OR REPLACE FUNCTION private.reply_fair_use_authorize(
  p_attempt_id uuid, p_config_id uuid, p_snapshot jsonb, p_decision_time timestamptz
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  a record;
  b record;
  u record;
  v_raw jsonb := p_snapshot -> 'reply_fair_use';
  s jsonb;
  v_period timestamptz := date_trunc('month', p_decision_time AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_day date := (p_decision_time AT TIME ZONE 'UTC')::date;
  v_class text;
  v_price_class text;
  v_soft boolean := false;
  v_trial boolean := false;
  v_ps boolean := false;
  v_ps_count integer;
  v_trial_used integer;
  v_topup boolean := false;
  v_allow bigint;
  v_phone text;
  v_r jsonb;
  v_grace jsonb;
BEGIN
  s := private.reply_fair_use_settings(v_raw);
  IF s IS NOT NULL AND jsonb_typeof(s -> 'counting_starts_at') = 'string'
     AND (s ->> 'counting_starts_at')::timestamptz > p_decision_time THEN
    RETURN NULL;
  END IF;

  SELECT business_id, recipient_phone, billing_purpose, flow_active INTO a
    FROM public.message_send_attempts WHERE id = p_attempt_id;
  -- One key per customer whatever the format: +234..., 234... and 234 ... are the same person.
  v_phone := regexp_replace(COALESCE(a.recipient_phone, ''), '[^0-9]', '', 'g');

  INSERT INTO public.business_reply_usage (business_id, period_start) VALUES (a.business_id, v_period)
  ON CONFLICT (business_id, period_start) DO NOTHING;
  SELECT * INTO u FROM public.business_reply_usage
   WHERE business_id = a.business_id AND period_start = v_period FOR UPDATE;

  IF s IS NULL THEN
    -- Fail safe (T-PG3h): counted as included, never charged or refused, and the admin view flags it.
    INSERT INTO public.reply_fair_use_alerts (period_start, kind)
    VALUES (v_period, CASE WHEN v_raw IS NULL THEN 'config_missing' ELSE 'config_malformed' END)
    ON CONFLICT DO NOTHING;
  END IF;

  IF a.billing_purpose IN ('payment_receipt', 'paid_check', 'refund', 'security', 'delivery_update', 'bill_sent') THEN
    v_class := 'exempt';
  ELSIF a.billing_purpose = 'payment_step' THEN
    INSERT INTO public.payment_step_reply_usage (business_id, recipient_phone, usage_date)
    VALUES (a.business_id, v_phone, v_day) ON CONFLICT DO NOTHING;
    SELECT count INTO v_ps_count FROM public.payment_step_reply_usage
     WHERE business_id = a.business_id AND recipient_phone = v_phone AND usage_date = v_day FOR UPDATE;
    IF v_ps_count < COALESCE(private.reply_jsonb_whole(s -> 'payment_step_exempt_daily_cap'), 30) THEN
      v_class := 'exempt';
      v_ps := true;
    END IF;
  END IF;

  IF v_class IS NULL THEN
    IF s IS NULL THEN
      v_class := 'included';
    ELSE
      SELECT subscription_tier::text AS tier, feature_trial_ends_at, country_code INTO b
        FROM public.businesses WHERE id = a.business_id;
      IF b.tier = 'free' AND b.feature_trial_ends_at > p_decision_time THEN
        -- Q1b: a Free shop in its trial gets one total for the whole trial, across months.
        INSERT INTO public.business_reply_trial_usage (business_id) VALUES (a.business_id) ON CONFLICT DO NOTHING;
        SELECT trial_replies_used INTO v_trial_used FROM public.business_reply_trial_usage
         WHERE business_id = a.business_id FOR UPDATE;
        -- A number that is not whole cannot happen in valid settings; if it did, the reply is included.
        IF v_trial_used < COALESCE(private.reply_jsonb_whole(s -> 'trial_free_replies'), 2147483647) THEN
          v_class := 'included';
          v_trial := true;
        ELSIF u.included_count - u.trial_included_count < u.topup_count THEN
          -- Trial replies used up: this month's admin top-up still counts (it is per month, not per trial).
          v_class := 'included';
          v_topup := true;
        ELSE
          v_class := 'over_limit';
        END IF;
      ELSE
        v_allow := COALESCE(private.reply_jsonb_whole(s -> 'monthly_free_replies_by_tier' -> b.tier),
                            private.reply_jsonb_whole(s -> 'monthly_free_replies_by_tier' -> 'free'),
                            2147483647)::bigint + u.topup_count;
        v_class := CASE WHEN u.included_count < v_allow THEN 'included' ELSE 'over_limit' END;
      END IF;
    END IF;
  END IF;

  -- R-L4a: the soft month counts and warns but never charges or refuses for fair use.
  v_soft := s IS NOT NULL AND jsonb_typeof(s -> 'soft_until') = 'string' AND (s ->> 'soft_until')::timestamptz > p_decision_time;
  v_price_class := CASE WHEN v_soft AND v_class = 'over_limit' THEN 'included' ELSE v_class END;

  v_r := public.authorize_message_send(p_attempt_id, p_config_id, p_decision_time, v_price_class);

  IF (v_r ->> 'authorized') IS DISTINCT FROM 'true' AND v_class = 'over_limit' AND NOT v_soft THEN
    IF v_r ->> 'reason' = 'insufficient_allowance_balance'
       AND (a.flow_active IS TRUE OR a.billing_purpose = 'staff_chat')
       AND u.grace_count < COALESCE(private.reply_jsonb_whole(s -> 'reply_grace_per_month'), 0) THEN
      v_grace := public.authorize_message_send(p_attempt_id, p_config_id, p_decision_time, 'grace');
      IF (v_grace ->> 'authorized') = 'true' THEN
        v_class := 'grace';
        v_r := v_grace;
      END IF;
    END IF;
    IF (v_r ->> 'authorized') IS DISTINCT FROM 'true' THEN
      RETURN jsonb_build_object('authorized', false, 'reason', 'reply_limit_no_credit',
        'cause', v_r ->> 'reason', 'reply_allowance', NULL);
    END IF;
  END IF;

  IF (v_r ->> 'authorized') IS DISTINCT FROM 'true' THEN
    RETURN v_r;   -- a config fault: nothing stamped or counted
  END IF;

  UPDATE public.message_send_attempts SET reply_allowance = v_class, reply_trial = v_trial WHERE id = p_attempt_id;
  UPDATE public.business_reply_usage
     SET included_count = included_count + (v_class = 'included')::integer,
         exempt_count = exempt_count + (v_class = 'exempt')::integer,
         over_limit_count = over_limit_count + (v_class = 'over_limit')::integer,
         grace_count = grace_count + (v_class = 'grace')::integer,
         trial_included_count = trial_included_count + v_trial::integer,
         updated_at = now()
   WHERE business_id = a.business_id AND period_start = v_period;
  IF v_ps THEN
    UPDATE public.payment_step_reply_usage SET count = count + 1
     WHERE business_id = a.business_id AND recipient_phone = v_phone AND usage_date = v_day;
  END IF;
  IF v_trial THEN
    UPDATE public.business_reply_trial_usage SET trial_replies_used = trial_replies_used + 1, updated_at = now()
     WHERE business_id = a.business_id;
  END IF;
  IF v_class = 'over_limit' AND v_r ->> 'rate_source' = 'none' THEN
    INSERT INTO public.reply_fair_use_alerts (period_start, kind, country_code)
    VALUES (v_period, 'missing_service_over_limit', COALESCE(b.country_code::text, '')) ON CONFLICT DO NOTHING;
  END IF;

  RETURN v_r || jsonb_build_object('reply_allowance', v_class, 'fair_use_soft', v_soft);
END;
$$;
REVOKE ALL ON FUNCTION private.reply_fair_use_authorize(uuid, uuid, jsonb, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- M564 body; the only addition is the block between the M598 markers.
CREATE OR REPLACE FUNCTION public.check_or_authorize_send(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_decision_time TIMESTAMPTZ;
  v_config RECORD;
  v_gate_value JSONB;
  v_auth_result JSONB;
  v_attempt RECORD;
  v_channel RECORD;
BEGIN
  -- Capture single decision timestamp
  v_decision_time := clock_timestamp();

  -- Resolve effective config at decision time
  SELECT id, config_snapshot INTO v_config
    FROM public.platform_config_versions
    WHERE effective_from <= v_decision_time
    ORDER BY effective_from DESC
    LIMIT 1;

  -- No config at all (pre-bootstrap) → gate OFF
  IF v_config.id IS NULL THEN
    RETURN jsonb_build_object(
      'enforcement_required', false,
      'reason', 'no_config_version',
      'decision_time', v_decision_time::TEXT
    );
  END IF;

  -- Read the gate key
  v_gate_value := v_config.config_snapshot -> 'messaging_financial_gate';

  -- Key missing (pre-gate config) → gate OFF
  IF v_gate_value IS NULL THEN
    RETURN jsonb_build_object(
      'enforcement_required', false,
      'reason', 'gate_key_absent',
      'decision_time', v_decision_time::TEXT,
      'config_version_id', v_config.id::TEXT
    );
  END IF;

  -- Validate gate value type
  IF jsonb_typeof(v_gate_value) <> 'boolean' THEN
    -- Malformed: fail closed
    RETURN jsonb_build_object(
      'authorized', false,
      'reason', 'invalid_gate_config',
      'decision_time', v_decision_time::TEXT,
      'config_version_id', v_config.id::TEXT
    );
  END IF;

  -- Gate explicitly OFF (false)
  IF v_gate_value = 'false'::JSONB THEN
    RETURN jsonb_build_object(
      'enforcement_required', false,
      'reason', 'gate_off',
      'decision_time', v_decision_time::TEXT,
      'config_version_id', v_config.id::TEXT
    );
  END IF;

  -- M564 begin: own-number payer. Same row lock authorize_message_send takes next.
  SELECT attempt_scope, business_id, channel_id, phone_number_id, message_category, financial_disposition, payer
    INTO v_attempt
    FROM public.message_send_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

  IF v_attempt.payer IS NULL
     AND v_attempt.financial_disposition = 'pending_authorization'
     AND v_attempt.attempt_scope = 'business'
     AND v_attempt.business_id IS NOT NULL
     AND v_attempt.channel_id IS NOT NULL
     AND v_attempt.message_category IS DISTINCT FROM 'sms' THEN
    SELECT business_id, phone_number_id, connection_method, meta_access_token
      INTO v_channel
      FROM public.whatsapp_channels
      WHERE id = v_attempt.channel_id AND channel_type = 'dedicated';

    IF FOUND THEN
      IF v_channel.business_id IS DISTINCT FROM v_attempt.business_id
         OR (v_attempt.phone_number_id IS NOT NULL
             AND v_channel.phone_number_id IS DISTINCT FROM v_attempt.phone_number_id) THEN
        RETURN jsonb_build_object(
          'authorized', false,
          'reason', 'channel_mismatch',
          'decision_time', v_decision_time::TEXT,
          'config_version_id', v_config.id::TEXT
        );
      END IF;

      -- Without its own key the sender falls back to Waaiio's Meta key, so Waaiio pays.
      IF v_channel.connection_method = 'embedded_signup'
         AND btrim(coalesce(v_channel.meta_access_token, '')) <> ''
         AND v_channel.phone_number_id = v_attempt.phone_number_id THEN
        UPDATE public.message_send_attempts SET payer = 'merchant' WHERE id = p_attempt_id;
        v_attempt.payer := 'merchant';
      END IF;
    END IF;
  END IF;

  -- Payer is decided once: a repeated call must never turn it into a charge.
  IF v_attempt.payer = 'merchant' THEN
    RETURN jsonb_build_object(
      'enforcement_required', false,
      'reason', 'merchant_account',
      'decision_time', v_decision_time::TEXT,
      'config_version_id', v_config.id::TEXT
    );
  END IF;
  -- M564 end

  -- M598 begin: fair-use replies. Only service replies of a shop on a number Waaiio pays Meta for,
  -- not yet authorized; the stamp is written only when authorize says yes (R-C3).
  IF v_attempt.payer IS NULL
     AND v_attempt.financial_disposition = 'pending_authorization'
     AND v_attempt.attempt_scope = 'business'
     AND v_attempt.business_id IS NOT NULL
     AND v_attempt.message_category = 'service' THEN
    v_auth_result := private.reply_fair_use_authorize(p_attempt_id, v_config.id, v_config.config_snapshot, v_decision_time);
    IF v_auth_result IS NOT NULL THEN
      RETURN v_auth_result || jsonb_build_object(
        'decision_time', v_decision_time::TEXT,
        'config_version_id', v_config.id::TEXT
      );
    END IF;
  END IF;
  -- M598 end

  -- Gate ON (true): delegate to authorize_message_send (3-arg overload)
  -- Pass pre-resolved config_id and decision_time to avoid re-resolution drift
  v_auth_result := public.authorize_message_send(p_attempt_id, v_config.id, v_decision_time);

  -- Augment result with decision metadata
  RETURN v_auth_result || jsonb_build_object(
    'decision_time', v_decision_time::TEXT,
    'config_version_id', v_config.id::TEXT
  );
END;
$$;

REVOKE ALL ON FUNCTION public.check_or_authorize_send(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_or_authorize_send(UUID) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §5. settle_message_cost gives a released reply back (in place, from the live body)
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION private.reply_usage_give_back(
  p_business_id uuid, p_period_start timestamptz, p_class text, p_trial boolean
) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  -- Lock order: the usage row right after the attempt, then the trial row, before the spend period.
  UPDATE public.business_reply_usage
     SET included_count = CASE WHEN p_class = 'included' THEN GREATEST(included_count - 1, 0) ELSE included_count END,
         exempt_count = CASE WHEN p_class = 'exempt' THEN GREATEST(exempt_count - 1, 0) ELSE exempt_count END,
         over_limit_count = CASE WHEN p_class = 'over_limit' THEN GREATEST(over_limit_count - 1, 0) ELSE over_limit_count END,
         grace_count = CASE WHEN p_class = 'grace' THEN GREATEST(grace_count - 1, 0) ELSE grace_count END,
         trial_included_count = CASE WHEN p_trial IS TRUE THEN GREATEST(trial_included_count - 1, 0) ELSE trial_included_count END,
         updated_at = now()
   WHERE business_id = p_business_id AND period_start = p_period_start;
  IF p_trial IS TRUE THEN
    UPDATE public.business_reply_trial_usage
       SET trial_replies_used = GREATEST(trial_replies_used - 1, 0), updated_at = now()
     WHERE business_id = p_business_id;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION private.reply_usage_give_back(uuid, timestamptz, text, boolean) FROM PUBLIC, anon, authenticated, service_role;

DO $m598_settle$
DECLARE
  v_oid oid := to_regprocedure('public.settle_message_cost(uuid,text)');
  v_def text;
  v_count int;
  v_before record;
  v_after record;
  c_pattern CONSTANT text := 'IF\s+v_attempt\.financial_disposition\s*<>\s*''reserved''\s+THEN\s*RETURN\s+jsonb_build_object\(''settled'',\s*false,\s*''reason'',\s*''unexpected_disposition''\)\s*;\s*END\s+IF\s*;';
BEGIN
  IF v_oid IS NULL THEN RAISE EXCEPTION 'M598: settle_message_cost(uuid,text) is missing'; END IF;
  IF (SELECT prosrc FROM pg_proc WHERE oid = v_oid) LIKE '%M598: a released reply%' THEN RETURN; END IF;
  SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_proc WHERE oid = v_oid), c_pattern, 'g');
  IF v_count <> 1 THEN RAISE EXCEPTION 'M598: settle_message_cost pattern matches % times, expected exactly 1', v_count; END IF;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
  v_def := regexp_replace(pg_get_functiondef(v_oid), c_pattern,
    'IF v_attempt.financial_disposition <> ''reserved'' THEN
    RETURN jsonb_build_object(''settled'', false, ''reason'', ''unexpected_disposition'');
  END IF;

  /* M598: a released reply gives its count back, in the month it was counted (R-C5). After the replay return. */
  IF p_outcome = ''released'' AND v_attempt.reply_allowance IS NOT NULL THEN
    PERFORM private.reply_usage_give_back(v_attempt.business_id, v_attempt.spend_period_start,
                                          v_attempt.reply_allowance, v_attempt.reply_trial);
  END IF;');
  EXECUTE v_def;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
  IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
     IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
    RAISE EXCEPTION 'M598: settle_message_cost lost an attribute on rewrite';
  END IF;
END $m598_settle$;

-- ════════════════════════════════════════════════════════════════════════════
-- §6b. Config save paths: the new key in every snapshot list and the guard, its validation, the rate keys
-- ════════════════════════════════════════════════════════════════════════════
DO $m598_config$
DECLARE
  r record;
  v_oid oid;
  v_count int;
  v_def text;
  v_before record;
  v_after record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public.guard_commercial_settings()',
     '''messaging_topup_packages''(\s*)\]', '''messaging_topup_packages'', ''reply_fair_use'' /* M598: fair-use replies */\1]',
     'M598: fair-use replies'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     '''messaging_topup_packages''(\s*)\]', '''messaging_topup_packages'', ''reply_fair_use'' /* M598: fair-use replies */\1]',
     'M598: fair-use replies'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     'IF\s+p_key\s*=\s*''messaging_topup_packages''\s+THEN',
     'IF p_key = ''reply_fair_use'' AND private.reply_fair_use_problem(p_value) IS NOT NULL THEN
    RAISE EXCEPTION ''reply_fair_use: %'', private.reply_fair_use_problem(p_value); /* M598: validated */
  END IF;
  IF p_key = ''reply_fair_use'' AND NOT private.reply_fair_use_release_ready() THEN
    RAISE EXCEPTION ''reply_fair_use: not yet released: the warnings, emails and staff Top up text must ship first''; /* M598: release condition */
  END IF;
  IF p_key = ''messaging_topup_packages'' THEN',
     'M598: validated'),
    ('public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
     '''messaging_topup_packages''(\s*)\]', '''messaging_topup_packages'', ''reply_fair_use'' /* M598: fair-use replies */\1]',
     'M598: fair-use replies'),
    ('public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
     'ARRAY\[''\*'',''marketing'',''utility'',''authentication'',''service'',''sms_cost''\] /\* M551: SMS cost per page \*/;\s*BEGIN',
     'ARRAY[''*'',''marketing'',''utility'',''authentication'',''service'',''sms_cost'',''service_over_limit'',''service_over_limit_max''] /* M551: SMS cost per page */ /* M598: extra reply price */; BEGIN
        IF private.reply_price_ceiling_problem(v_rate_val) IS NOT NULL THEN
          RAISE EXCEPTION ''messaging_pricing[%].rates[%]: %'', v_currency, v_country_key, private.reply_price_ceiling_problem(v_rate_val);
        END IF;',
     'M598: extra reply price'),
    ('public.switch_country_provider(text,text,uuid,uuid)',
     '''messaging_pricing''(\s*)\];', '''messaging_pricing'', ''reply_fair_use'' /* M598: fair-use replies */\1];',
     'M598: fair-use replies'),
    ('public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)',
     '''messaging_pricing''(\s*)\];', '''messaging_pricing'', ''reply_fair_use'' /* M598: fair-use replies */\1];',
     'M598: fair-use replies')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M598: % is missing', r.sig; END IF;
    IF (SELECT prosrc FROM pg_proc WHERE oid = v_oid) LIKE '%' || r.marker || '%' THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_proc WHERE oid = v_oid), r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M598: % matches % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
    v_def := regexp_replace(pg_get_functiondef(v_oid), r.pattern, r.replacement);
    EXECUTE v_def;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
      RAISE EXCEPTION 'M598: % lost an attribute on rewrite', r.sig;
    END IF;
  END LOOP;

  -- Every function that writes a config snapshot must carry the key, or a save silently drops it.
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosrc FROM pg_proc p
            WHERE p.prosrc ~ 'INSERT\s+INTO\s+(public\.)?platform_config_versions' LOOP
    IF r.prosrc NOT LIKE '%''reply_fair_use''%' THEN
      RAISE EXCEPTION 'M598: % writes a config snapshot without reply_fair_use', r.sig;
    END IF;
  END LOOP;
END $m598_config$;

-- ════════════════════════════════════════════════════════════════════════════
-- §7a. Step-up action types (the M588 list plus three)
-- ════════════════════════════════════════════════════════════════════════════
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

-- ════════════════════════════════════════════════════════════════════════════
-- §7b. Admin and app functions
-- ════════════════════════════════════════════════════════════════════════════

-- The shop's billing currency: the bucket of the latest effective config that holds its country (as authorize).
CREATE OR REPLACE FUNCTION private.business_billing_currency(p_business_id uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE v_country text; v_pricing jsonb; v_found text[];
BEGIN
  SELECT country_code::text INTO v_country FROM public.businesses WHERE id = p_business_id;
  SELECT config_snapshot -> 'messaging_pricing' INTO v_pricing FROM public.platform_config_versions
   WHERE effective_from <= clock_timestamp() ORDER BY effective_from DESC LIMIT 1;
  IF v_country IS NULL OR jsonb_typeof(v_pricing) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  SELECT array_agg(key) INTO v_found FROM jsonb_each(v_pricing)
   WHERE jsonb_typeof(value) = 'object' AND value -> 'rates' -> v_country IS NOT NULL;
  RETURN CASE WHEN array_length(v_found, 1) = 1 THEN v_found[1] END;
END;
$$;

-- The country extra-reply price that applies to the shop now, in its billing currency (NULL = none).
CREATE OR REPLACE FUNCTION private.business_reply_country_price(p_business_id uuid, p_currency text) RETURNS integer
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT private.reply_jsonb_whole(v.config_snapshot -> 'messaging_pricing' -> p_currency -> 'rates' -> b.country_code::text -> 'service_over_limit')
    FROM public.businesses b,
         LATERAL (SELECT config_snapshot FROM public.platform_config_versions
                   WHERE effective_from <= clock_timestamp() ORDER BY effective_from DESC LIMIT 1) v
   WHERE b.id = p_business_id
$$;

CREATE OR REPLACE FUNCTION private.reply_rate_ts(p timestamptz) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT to_char(p AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
$$;

-- Q10/O4: add free replies to one shop for the current UTC month only (1..600), with step-up and an audit row.
CREATE OR REPLACE FUNCTION private.add_business_reply_topup(
  p_admin_id uuid, p_session_id text, p_business_id uuid, p_replies integer, p_reason text, p_step_up_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_reason text := btrim(COALESCE(p_reason, ''), E' \t\n\r\f\013');
  v_period timestamptz := date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_total integer;
BEGIN
  IF p_replies IS NULL OR p_replies < 1 OR p_replies > 600 THEN RAISE EXCEPTION 'reply_topup_refused: replies_1_to_600'; END IF;
  IF length(v_reason) < 10 OR length(v_reason) > 500 THEN RAISE EXCEPTION 'reply_topup_refused: reason_required'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.businesses WHERE id = p_business_id) THEN RAISE EXCEPTION 'reply_topup_refused: not_found'; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'reply_topup', p_business_id::text,
    '{"reason":' || to_json(v_reason)::text || ',"replies":' || p_replies::text || '}');
  INSERT INTO public.business_reply_usage (business_id, period_start) VALUES (p_business_id, v_period)
  ON CONFLICT (business_id, period_start) DO NOTHING;
  UPDATE public.business_reply_usage SET topup_count = topup_count + p_replies, updated_at = now()
   WHERE business_id = p_business_id AND period_start = v_period
  RETURNING topup_count INTO v_total;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'reply_topup', 'business', p_business_id,
          jsonb_build_object('admin_id', p_admin_id, 'replies', p_replies, 'month', private.reply_rate_ts(v_period),
                             'topup_total', v_total, 'reason', v_reason, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('replies', p_replies, 'topup_total', v_total, 'month', private.reply_rate_ts(v_period));
END;
$$;

-- R-P2: a per-shop extra-reply price, only the same as or lower than the country price (O1), with an end date (O2).
CREATE OR REPLACE FUNCTION private.set_business_reply_rate(
  p_admin_id uuid, p_session_id text, p_business_id uuid, p_currency text, p_rate_minor integer,
  p_reason text, p_starts_at timestamptz, p_ends_at timestamptz, p_step_up_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_reason text := btrim(COALESCE(p_reason, ''), E' \t\n\r\f\013');
  v_starts timestamptz := date_trunc('second', COALESCE(p_starts_at, clock_timestamp()));
  v_ends timestamptz := date_trunc('second', p_ends_at);
  v_currency text;
  v_country_price integer;
  v_old record;
  v_old_price integer;
  v_old_source text;
  v_id uuid;
BEGIN
  IF p_business_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.businesses WHERE id = p_business_id) THEN
    RAISE EXCEPTION 'reply_rate_refused: not_found';
  END IF;
  PERFORM accounting_private.accounting_business_lock(p_business_id);
  IF p_rate_minor IS NULL OR p_rate_minor < 0 THEN RAISE EXCEPTION 'reply_rate_refused: invalid_rate'; END IF;
  IF length(v_reason) < 10 OR length(v_reason) > 500 THEN RAISE EXCEPTION 'reply_rate_refused: reason_required'; END IF;
  IF v_ends IS NULL THEN RAISE EXCEPTION 'reply_rate_refused: end_required'; END IF;
  IF v_starts < date_trunc('second', v_now) - interval '5 minutes' OR v_starts > v_now + interval '31 days' THEN
    RAISE EXCEPTION 'reply_rate_refused: start_out_of_range';
  END IF;
  IF v_ends <= v_starts OR v_ends <= v_now THEN RAISE EXCEPTION 'reply_rate_refused: end_before_start'; END IF;
  IF p_rate_minor = 0 AND v_ends > (date_trunc('month', v_now AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC' THEN
    RAISE EXCEPTION 'reply_rate_refused: free_ends_by_month_end';
  END IF;
  IF v_ends > v_starts + interval '3 months' THEN RAISE EXCEPTION 'reply_rate_refused: ends_within_3_months'; END IF;
  v_currency := private.business_billing_currency(p_business_id);
  IF v_currency IS NULL OR p_currency IS DISTINCT FROM v_currency THEN RAISE EXCEPTION 'reply_rate_refused: currency_mismatch'; END IF;
  v_country_price := private.business_reply_country_price(p_business_id, v_currency);
  IF v_country_price IS NULL THEN RAISE EXCEPTION 'reply_rate_refused: no_country_price'; END IF;
  IF p_rate_minor > v_country_price THEN RAISE EXCEPTION 'reply_rate_refused: above_country_price'; END IF;

  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'reply_rate_set', p_business_id::text,
    '{"currency":' || to_json(v_currency)::text || ',"ends_at":' || to_json(private.reply_rate_ts(v_ends))::text
    || ',"rate_minor":' || p_rate_minor::text || ',"reason":' || to_json(v_reason)::text
    || ',"starts_at":' || to_json(private.reply_rate_ts(v_starts))::text || '}');

  -- The price the shop pays now, before this change (for the audit row).
  SELECT * INTO v_old FROM public.business_reply_rate_overrides
   WHERE business_id = p_business_id AND removed_at IS NULL AND starts_at <= v_now AND ends_at > v_now AND currency_code = v_currency;
  IF FOUND AND v_old.rate_minor <= v_country_price THEN
    v_old_price := v_old.rate_minor; v_old_source := 'override';
  ELSE
    v_old_price := v_country_price; v_old_source := 'country';
  END IF;

  UPDATE public.business_reply_rate_overrides
     SET removed_at = v_now, removed_by = p_admin_id,
         removed_reason = CASE WHEN ends_at <= v_now THEN 'superseded (ended)' ELSE 'superseded' END
   WHERE business_id = p_business_id AND removed_at IS NULL;

  BEGIN
    INSERT INTO public.business_reply_rate_overrides
      (business_id, currency_code, rate_minor, reason, starts_at, ends_at, created_by, set_step_up_id)
    VALUES (p_business_id, v_currency, p_rate_minor, v_reason, v_starts, v_ends, p_admin_id, p_step_up_id)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'reply_rate_refused: try_again';
  END;

  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'reply_rate_set', 'business', p_business_id,
          jsonb_build_object('admin_id', p_admin_id, 'override_id', v_id, 'currency', v_currency,
                             'old_price_minor', v_old_price, 'old_source', v_old_source, 'new_price_minor', p_rate_minor,
                             'country_price_minor', v_country_price, 'reason', v_reason,
                             'starts_at', private.reply_rate_ts(v_starts), 'ends_at', private.reply_rate_ts(v_ends),
                             'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('override_id', v_id, 'currency', v_currency, 'rate_minor', p_rate_minor,
                            'starts_at', private.reply_rate_ts(v_starts), 'ends_at', private.reply_rate_ts(v_ends),
                            'country_price_minor', v_country_price);
END;
$$;

CREATE OR REPLACE FUNCTION private.remove_business_reply_rate(
  p_admin_id uuid, p_session_id text, p_override_id uuid, p_reason text, p_step_up_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_reason text := btrim(COALESCE(p_reason, ''), E' \t\n\r\f\013');
  v record;
  v_country_price integer;
BEGIN
  SELECT business_id INTO v FROM public.business_reply_rate_overrides WHERE id = p_override_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'reply_rate_refused: not_found'; END IF;
  PERFORM accounting_private.accounting_business_lock(v.business_id);
  SELECT * INTO v FROM public.business_reply_rate_overrides WHERE id = p_override_id FOR UPDATE;
  IF v.removed_at IS NOT NULL THEN RAISE EXCEPTION 'reply_rate_refused: already_removed'; END IF;
  IF length(v_reason) < 10 OR length(v_reason) > 500 THEN RAISE EXCEPTION 'reply_rate_refused: reason_required'; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'reply_rate_remove', p_override_id::text,
    '{"reason":' || to_json(v_reason)::text || '}');
  UPDATE public.business_reply_rate_overrides
     SET removed_at = v_now, removed_by = p_admin_id, removed_reason = v_reason, remove_step_up_id = p_step_up_id
   WHERE id = p_override_id;
  v_country_price := private.business_reply_country_price(v.business_id, v.currency_code);
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'reply_rate_remove', 'business', v.business_id,
          jsonb_build_object('admin_id', p_admin_id, 'override_id', p_override_id, 'currency', v.currency_code,
                             'old_price_minor', CASE WHEN v.starts_at <= v_now AND v.ends_at > v_now
                                                     THEN LEAST(v.rate_minor, COALESCE(v_country_price, v.rate_minor)) ELSE v_country_price END,
                             'old_source', CASE WHEN v.starts_at <= v_now AND v.ends_at > v_now AND v.rate_minor <= COALESCE(v_country_price, v.rate_minor)
                                                THEN 'override' ELSE 'country' END,
                             'new_price_minor', v_country_price, 'new_source', 'country',
                             'reason', v_reason, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('override_id', p_override_id, 'business_id', v.business_id, 'currency', v.currency_code,
                            'country_price_minor', v_country_price);
END;
$$;

-- O3: one email per real price change. Returns true (and stores the price) only when it differs from the last one sent.
CREATE OR REPLACE FUNCTION private.claim_reply_price_notice(p_business_id uuid, p_currency text, p_price_minor integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_prev record;
BEGIN
  SELECT * INTO v_prev FROM public.business_reply_price_notices
   WHERE business_id = p_business_id AND currency_code = p_currency FOR UPDATE;
  IF FOUND AND v_prev.last_notified_minor IS NOT DISTINCT FROM p_price_minor THEN RETURN false; END IF;
  INSERT INTO public.business_reply_price_notices (business_id, currency_code, last_notified_minor, notified_at)
  VALUES (p_business_id, p_currency, p_price_minor, now())
  ON CONFLICT (business_id, currency_code)
  DO UPDATE SET last_notified_minor = EXCLUDED.last_notified_minor, notified_at = EXCLUDED.notified_at;
  RETURN true;
END;
$$;

-- R-D4: one "can't reply right now" notice per customer per shop per UTC day.
CREATE OR REPLACE FUNCTION private.claim_reply_limit_notice(p_business_id uuid, p_phone text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_claimed boolean;
BEGIN
  INSERT INTO public.reply_limit_notice_claims (business_id, recipient_phone, notice_date)
  VALUES (p_business_id, regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g'), (clock_timestamp() AT TIME ZONE 'UTC')::date)
  ON CONFLICT DO NOTHING
  RETURNING true INTO v_claimed;
  RETURN COALESCE(v_claimed, false);
END;
$$;

-- R-C9: Meta's status pricing, first value wins. Never touches money; a wrong number changes nothing.
CREATE OR REPLACE FUNCTION private.record_message_pricing(p_attempt_id uuid, p_phone_number_id text, p_pricing jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE a record;
BEGIN
  IF p_pricing IS NULL OR jsonb_typeof(p_pricing) <> 'object' THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'malformed');
  END IF;
  SELECT id, phone_number_id INTO a FROM public.message_send_attempts WHERE id = p_attempt_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('recorded', false, 'reason', 'attempt_not_found'); END IF;
  IF a.phone_number_id IS DISTINCT FROM p_phone_number_id THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'phone_mismatch');
  END IF;
  UPDATE public.message_send_attempts SET
    meta_billable = COALESCE(meta_billable, CASE WHEN jsonb_typeof(p_pricing -> 'billable') = 'boolean' THEN (p_pricing ->> 'billable')::boolean END),
    meta_pricing_type = COALESCE(meta_pricing_type, CASE WHEN jsonb_typeof(p_pricing -> 'type') = 'string' THEN left(p_pricing ->> 'type', 64) END),
    meta_pricing_category = COALESCE(meta_pricing_category, CASE WHEN jsonb_typeof(p_pricing -> 'category') = 'string' THEN left(p_pricing ->> 'category', 64) END),
    meta_pricing_subtype = COALESCE(meta_pricing_subtype, CASE WHEN jsonb_typeof(p_pricing -> 'subtype') = 'string' THEN left(p_pricing ->> 'subtype', 64) END)
  WHERE id = p_attempt_id;
  RETURN jsonb_build_object('recorded', true);
END;
$$;

REVOKE ALL ON FUNCTION private.business_billing_currency(uuid), private.business_reply_country_price(uuid, text),
  private.reply_rate_ts(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.add_business_reply_topup(uuid, text, uuid, integer, text, uuid),
  private.set_business_reply_rate(uuid, text, uuid, text, integer, text, timestamptz, timestamptz, uuid),
  private.remove_business_reply_rate(uuid, text, uuid, text, uuid),
  private.claim_reply_price_notice(uuid, text, integer), private.claim_reply_limit_notice(uuid, text),
  private.record_message_pricing(uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.add_business_reply_topup(uuid, text, uuid, integer, text, uuid),
  private.set_business_reply_rate(uuid, text, uuid, text, integer, text, timestamptz, timestamptz, uuid),
  private.remove_business_reply_rate(uuid, text, uuid, text, uuid),
  private.claim_reply_price_notice(uuid, text, integer), private.claim_reply_limit_notice(uuid, text),
  private.record_message_pricing(uuid, text, jsonb)
  TO service_role;

-- Wrappers for the app (M518 / M573 pattern).
CREATE OR REPLACE FUNCTION public.svc_add_business_reply_topup(p_admin_id uuid, p_session_id text, p_business_id uuid,
  p_replies integer, p_reason text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.add_business_reply_topup(p_admin_id, p_session_id, p_business_id, p_replies, p_reason, p_step_up_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_set_business_reply_rate(p_admin_id uuid, p_session_id text, p_business_id uuid,
  p_currency text, p_rate_minor integer, p_reason text, p_starts_at timestamptz, p_ends_at timestamptz, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.set_business_reply_rate(p_admin_id, p_session_id, p_business_id, p_currency, p_rate_minor, p_reason, p_starts_at, p_ends_at, p_step_up_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_remove_business_reply_rate(p_admin_id uuid, p_session_id text, p_override_id uuid,
  p_reason text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.remove_business_reply_rate(p_admin_id, p_session_id, p_override_id, p_reason, p_step_up_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_claim_reply_price_notice(p_business_id uuid, p_currency text, p_price_minor integer)
 RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.claim_reply_price_notice(p_business_id, p_currency, p_price_minor) $function$;
CREATE OR REPLACE FUNCTION public.svc_claim_reply_limit_notice(p_business_id uuid, p_phone text)
 RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.claim_reply_limit_notice(p_business_id, p_phone) $function$;
CREATE OR REPLACE FUNCTION public.svc_record_message_pricing(p_attempt_id uuid, p_phone_number_id text, p_pricing jsonb)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.record_message_pricing(p_attempt_id, p_phone_number_id, p_pricing) $function$;

REVOKE ALL ON FUNCTION public.svc_add_business_reply_topup(uuid, text, uuid, integer, text, uuid),
  public.svc_set_business_reply_rate(uuid, text, uuid, text, integer, text, timestamptz, timestamptz, uuid),
  public.svc_remove_business_reply_rate(uuid, text, uuid, text, uuid),
  public.svc_claim_reply_price_notice(uuid, text, integer), public.svc_claim_reply_limit_notice(uuid, text),
  public.svc_record_message_pricing(uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_add_business_reply_topup(uuid, text, uuid, integer, text, uuid),
  public.svc_set_business_reply_rate(uuid, text, uuid, text, integer, text, timestamptz, timestamptz, uuid),
  public.svc_remove_business_reply_rate(uuid, text, uuid, text, uuid),
  public.svc_claim_reply_price_notice(uuid, text, integer), public.svc_claim_reply_limit_notice(uuid, text),
  public.svc_record_message_pricing(uuid, text, jsonb)
  TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- Verification
-- ════════════════════════════════════════════════════════════════════════════
DO $m598_verify$
DECLARE
  r record;
  v_owner oid;
  t text;
BEGIN
  SELECT proowner INTO v_owner FROM pg_proc WHERE oid = 'public.check_or_authorize_send(uuid)'::regprocedure;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef, p.proconfig, p.proowner FROM pg_proc p
            WHERE p.oid IN ('public.check_or_authorize_send(uuid)'::regprocedure,
                            'public.authorize_message_send(uuid,uuid,timestamptz)'::regprocedure,
                            'public.settle_message_cost(uuid,text)'::regprocedure,
                            'private.add_business_reply_topup(uuid,text,uuid,integer,text,uuid)'::regprocedure,
                            'private.set_business_reply_rate(uuid,text,uuid,text,integer,text,timestamptz,timestamptz,uuid)'::regprocedure,
                            'private.remove_business_reply_rate(uuid,text,uuid,text,uuid)'::regprocedure,
                            'private.claim_reply_price_notice(uuid,text,integer)'::regprocedure,
                            'private.claim_reply_limit_notice(uuid,text)'::regprocedure,
                            'private.record_message_pricing(uuid,text,jsonb)'::regprocedure) LOOP
    IF NOT r.prosecdef OR r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN
      RAISE EXCEPTION 'M598: % must be SECURITY DEFINER with search_path ''''', r.sig;
    END IF;
    IF has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M598: an app role can execute %', r.sig;
    END IF;
    IF NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M598: service_role cannot execute %', r.sig;
    END IF;
  END LOOP;
  -- The price-class overload: SECURITY DEFINER, no app role at all (only the wrapper and the fair-use block call it).
  IF NOT (SELECT prosecdef AND proconfig IS NOT DISTINCT FROM ARRAY['search_path=""'] FROM pg_proc
           WHERE oid = 'public.authorize_message_send(uuid,uuid,timestamptz,text)'::regprocedure) THEN
    RAISE EXCEPTION 'M598: authorize_message_send(4-arg) must be SECURITY DEFINER with search_path ''''';
  END IF;
  IF has_function_privilege('anon', 'public.authorize_message_send(uuid,uuid,timestamptz,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.authorize_message_send(uuid,uuid,timestamptz,text)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.authorize_message_send(uuid,uuid,timestamptz,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M598: an app role can execute authorize_message_send(4-arg)';
  END IF;
  -- One owner for the functions the attempt guard trusts.
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname IN ('authorize_message_send', 'record_message_pricing')
               AND pronamespace IN ('public'::regnamespace, 'private'::regnamespace) AND proowner <> v_owner) THEN
    RAISE EXCEPTION 'M598: authorize_message_send / record_message_pricing must have the owner of check_or_authorize_send';
  END IF;
  IF (SELECT prosrc FROM pg_proc WHERE oid = 'public.check_or_authorize_send(uuid)'::regprocedure) NOT LIKE '%M598 begin%'
     OR (SELECT prosrc FROM pg_proc WHERE oid = 'public.settle_message_cost(uuid,text)'::regprocedure) NOT LIKE '%M598: a released reply%'
     OR (SELECT prosrc FROM pg_proc WHERE oid = 'public.authorize_message_send(uuid,uuid,timestamptz,text)'::regprocedure) NOT LIKE '%M551: SMS units%' THEN
    RAISE EXCEPTION 'M598: a rewritten function is missing its marker';
  END IF;
  FOREACH t IN ARRAY ARRAY['business_reply_usage', 'business_reply_trial_usage', 'payment_step_reply_usage',
                           'business_reply_rate_overrides', 'business_reply_price_notices',
                           'reply_limit_notice_claims', 'reply_fair_use_alerts'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN
      RAISE EXCEPTION 'M598: RLS is off on %', t;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t) THEN
      RAISE EXCEPTION 'M598: % must have no policies', t;
    END IF;
    IF has_table_privilege('anon', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE')
       OR has_table_privilege('authenticated', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE')
       OR has_table_privilege('service_role', 'public.' || t, 'INSERT,UPDATE,DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'M598: an app role can write or read % beyond service_role SELECT', t;
    END IF;
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace
              AND p.proname IN ('message_attempt_fair_use_guard', 'reply_rate_override_guard', 'reply_fair_use_timestamp_ok',
                                'reply_fair_use_problem', 'reply_price_ceiling_problem', 'reply_fair_use_settings',
                                'reply_fair_use_authorize', 'reply_usage_give_back', 'business_billing_currency',
                                'business_reply_country_price', 'reply_rate_ts', 'reply_jsonb_whole',
                                'reply_fair_use_release_ready') LOOP
    IF has_function_privilege('service_role', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
       OR has_function_privilege('anon', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M598: helper % must have no app-role EXECUTE', r.sig;
    END IF;
  END LOOP;
END $m598_verify$;

COMMIT;
