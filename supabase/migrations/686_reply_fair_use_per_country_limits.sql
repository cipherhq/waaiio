-- M686: per-country fair-use reply limits (requirements r25 S11, F3).
--
-- Today `reply_fair_use` holds ONE global set of limits (M598): monthly_free_replies_by_tier,
-- trial_free_replies, reply_grace_per_month. M653 (reply_fair_use_authorize) and M608
-- (business_reply_status) read them the same way for every country. The Nigeria pricing model
-- needs NG limits (Free 60 / Pro 700 / Premium 2,000, trial 150) WITHOUT imposing a limit on
-- any other country ("other countries have no limit until one is set" — r25 F3).
--
-- This migration makes the limits per-country, reusing the existing `reply_fair_use` commercial
-- key (no new key, no allowlist change, no table/grant/RLS change):
--   * `reply_fair_use_problem` additionally accepts an optional `by_country` object; each country
--     (`^[A-Z]{2}$`) may override monthly_free_replies_by_tier / trial_free_replies /
--     reply_grace_per_month. (payment_step_exempt_daily_cap is NOT per-country — enforcement reads
--     it only from the global settings, so by_country rejects it; see below.) A per-tier value of `null` means
--     "no limit" explicitly (r25 S11), so the Owner can set the global tiers to null (no limit
--     anywhere) and set only `by_country.NG`.
--   * `reply_fair_use_for_country(s, cc)` shallow-merges by_country[cc] over the global settings.
--   * `reply_fair_use_authorize` (carried from M653) and `business_reply_status` (carried from
--     M608) resolve the three limit reads through the country-merged settings. soft_until,
--     counting_starts_at and meta_cost_usd_rates stay global (activation-wide, not per-country).
--     payment_step_exempt_daily_cap stays global here too (NG keeps today's 30 — r25 F4; a later
--     phase may resolve it per-country, which would need the business country loaded earlier).
--
-- CHANGES NOTHING UNTIL ACTIVATION: `reply_fair_use` is still absent/unsaved in production, so
-- every business resolves to the existing global behaviour (no `by_country` → global settings).
-- No NG value is set here; the Owner's activation save (gated, not in this PR) sets `by_country.NG`.
--
-- Attributes preserved: reply_fair_use_problem STABLE INVOKER; reply_fair_use_authorize VOLATILE
-- INVOKER; business_reply_status STABLE SECURITY DEFINER; all SET search_path = ''. CREATE OR
-- REPLACE keeps each function's ACL. New helpers are private, REVOKE ALL from app roles (matching
-- reply_jsonb_whole). No SECURITY DEFINER signature/grant/search_path change, no extension
-- dependency, no step-up action list → DB-001/DB-002/DB-006 not affected.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── 1. Per-country shallow merge: global settings with by_country[cc] overlaid ──
-- NULL in → NULL out (no settings). cc NULL or no matching entry → global settings unchanged.
-- Only the limit keys ever appear inside by_country[cc] (reply_fair_use_problem enforces that),
-- so the `||` overlay never touches soft_until / counting_starts_at / meta_cost_usd_rates.
CREATE OR REPLACE FUNCTION private.reply_fair_use_for_country(s jsonb, cc text) RETURNS jsonb
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT CASE
    WHEN s IS NULL THEN NULL
    WHEN cc IS NULL THEN s
    WHEN jsonb_typeof(s -> 'by_country' -> cc) = 'object' THEN s || (s -> 'by_country' -> cc)
    ELSE s
  END
$$;

-- ── 2. Validate the limit-bearing keys of an object (shared by the top level and each by_country
--       entry). p_required: the top level requires monthly_free_replies_by_tier and the three
--       scalar keys to be present; a by_country entry may set any subset. Monthly tier values and
--       scalar values may be a whole number 0..1000000 OR null ("no limit" — r25 S11). ──
CREATE OR REPLACE FUNCTION private.reply_fair_use_limits_problem(p jsonb, p_required boolean) RETURNS text
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; v jsonb; n numeric; sk text;
BEGIN
  IF p_required OR p ? 'monthly_free_replies_by_tier' THEN
    IF jsonb_typeof(p -> 'monthly_free_replies_by_tier') IS DISTINCT FROM 'object'
       OR (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(p -> 'monthly_free_replies_by_tier') x)
          IS DISTINCT FROM ARRAY['business', 'free', 'growth'] THEN
      RETURN 'monthly_free_replies_by_tier must have exactly free, growth and business';
    END IF;
    FOR k, v IN SELECT * FROM jsonb_each(p -> 'monthly_free_replies_by_tier') LOOP
      IF jsonb_typeof(v) = 'null' THEN CONTINUE; END IF;
      IF v IS NULL OR jsonb_typeof(v) <> 'number' THEN RETURN format('%s must be a whole number from 0 to 1000000 or null', k); END IF;
      n := (v #>> '{}')::numeric;
      IF n < 0 OR n <> floor(n) OR n > 1000000 THEN RETURN format('%s must be a whole number from 0 to 1000000 or null', k); END IF;
    END LOOP;
  END IF;
  FOREACH sk IN ARRAY ARRAY['trial_free_replies', 'reply_grace_per_month', 'payment_step_exempt_daily_cap'] LOOP
    IF p_required AND NOT p ? sk THEN RETURN format('%s must be a whole number from 0 to 1000000', sk); END IF;
    IF p ? sk THEN
      v := p -> sk;
      IF jsonb_typeof(v) <> 'null' THEN
        IF jsonb_typeof(v) <> 'number' THEN RETURN format('%s must be a whole number from 0 to 1000000', sk); END IF;
        n := (v #>> '{}')::numeric;
        IF n < 0 OR n <> floor(n) OR n > 1000000 THEN RETURN format('%s must be a whole number from 0 to 1000000', sk); END IF;
      END IF;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

-- ── 3. reply_fair_use_problem: carried from M598, extended with the optional `by_country` key
--       and null-as-"no limit" (via reply_fair_use_limits_problem). Every existing error message
--       is preserved. ──
CREATE OR REPLACE FUNCTION private.reply_fair_use_problem(p jsonb) RETURNS text
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; v jsonb; c text; cv jsonb; prob text;
BEGIN
  IF p IS NULL THEN RETURN 'missing'; END IF;
  IF jsonb_typeof(p) <> 'object' THEN RETURN 'reply_fair_use must be an object'; END IF;
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF k NOT IN ('monthly_free_replies_by_tier', 'trial_free_replies', 'reply_grace_per_month',
                 'payment_step_exempt_daily_cap', 'soft_until', 'counting_starts_at', 'meta_cost_usd_rates',
                 'by_country') THEN
      RETURN format('unknown key "%s"', k);
    END IF;
  END LOOP;
  -- Global limits: monthly tiers and the three scalars are required (values may be null = no limit).
  prob := private.reply_fair_use_limits_problem(p, true);
  IF prob IS NOT NULL THEN RETURN prob; END IF;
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
  -- Per-country overrides (r25 S11): each country sets any subset of the limit keys.
  IF p ? 'by_country' THEN
    IF jsonb_typeof(p -> 'by_country') <> 'object' THEN RETURN 'by_country must be an object'; END IF;
    FOR c, cv IN SELECT * FROM jsonb_each(p -> 'by_country') LOOP
      IF c !~ '^[A-Z]{2}$' THEN RETURN format('by_country: invalid country "%s"', c); END IF;
      IF jsonb_typeof(cv) <> 'object' THEN RETURN format('by_country[%s] must be an object', c); END IF;
      FOR k IN SELECT jsonb_object_keys(cv) LOOP
        IF k NOT IN ('monthly_free_replies_by_tier', 'trial_free_replies', 'reply_grace_per_month') THEN
          RETURN format('by_country[%s]: unknown key "%s"', c, k);
        END IF;
      END LOOP;
      prob := private.reply_fair_use_limits_problem(cv, false);
      IF prob IS NOT NULL THEN RETURN format('by_country[%s]: %s', c, prob); END IF;
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.reply_fair_use_for_country(jsonb, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.reply_fair_use_limits_problem(jsonb, boolean) FROM PUBLIC, anon, authenticated, service_role;

-- ── 4. reply_fair_use_authorize: carried verbatim from M653, resolving the three limit reads
--       (trial_free_replies, monthly_free_replies_by_tier, reply_grace_per_month) through the
--       country-merged settings. soft_until / counting_starts_at / payment_step cap stay global. ──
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
  v_cs jsonb;  -- M686: settings resolved for the business country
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
  v_used bigint;
  v_phone text;
  v_r jsonb;
  v_grace jsonb;
  v_warn boolean := false;
  -- The warnings already sent: this month's, or for a Free shop in its trial the whole trial's (Owner 2026-12-08).
  -- M608: only stamps from the warning floor on count (private.reply_warning_floor).
  v_floor timestamptz;
  v_w80 timestamptz;
  v_w100 timestamptz;
  v_wnc timestamptz;
BEGIN
  s := private.reply_fair_use_settings(v_raw);
  IF s IS NOT NULL AND jsonb_typeof(s -> 'counting_starts_at') = 'string'
     AND (s ->> 'counting_starts_at')::timestamptz > p_decision_time THEN
    -- M602 (P2-2): counting has not started. The reply is free (Owner 16 Nov), not stamped and not counted.
    v_r := public.authorize_message_send(p_attempt_id, p_config_id, p_decision_time, 'included');
    RETURN v_r || jsonb_build_object('reply_allowance', NULL, 'fair_use_started', false);
  END IF;

  SELECT business_id, recipient_phone, billing_purpose, flow_active INTO a
    FROM public.message_send_attempts WHERE id = p_attempt_id;
  -- One key per customer whatever the format: +234..., 234... and 234 ... are the same person.
  v_phone := regexp_replace(COALESCE(a.recipient_phone, ''), '[^0-9]', '', 'g');

  INSERT INTO public.business_reply_usage (business_id, period_start) VALUES (a.business_id, v_period)
  ON CONFLICT (business_id, period_start) DO NOTHING;
  SELECT * INTO u FROM public.business_reply_usage
   WHERE business_id = a.business_id AND period_start = v_period FOR UPDATE;
  v_w80 := u.warned_80_at;
  v_w100 := u.warned_100_at;
  v_wnc := u.warned_no_credit_at;

  IF s IS NULL THEN
    -- Fail safe (T-PG3h): counted as included, never charged or refused, and the admin view flags it.
    INSERT INTO public.reply_fair_use_alerts (period_start, kind)
    VALUES (v_period, CASE WHEN v_raw IS NULL THEN 'config_missing' ELSE 'config_malformed' END)
    ON CONFLICT DO NOTHING;
  END IF;

  IF a.billing_purpose IN ('payment_receipt', 'paid_check', 'refund', 'security', 'delivery_update', 'bill_sent', 'genuine_check') THEN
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
      v_cs := private.reply_fair_use_for_country(s, b.country_code::text);
      IF b.tier = 'free' AND b.feature_trial_ends_at > p_decision_time THEN
        -- Q1b: a Free shop in its trial gets one total for the whole trial, across months.
        INSERT INTO public.business_reply_trial_usage (business_id) VALUES (a.business_id) ON CONFLICT DO NOTHING;
        SELECT trial_replies_used INTO v_trial_used FROM public.business_reply_trial_usage
         WHERE business_id = a.business_id FOR UPDATE;
        -- M602: each warning once per trial. M608: in this trial only, from its start (a trial can be revived
        -- after it ended, extendFeatureTrial), so a stamp from before it does not silence this trial's warnings.
        v_floor := private.reply_warning_floor(a.business_id, true, b.feature_trial_ends_at, p_decision_time);
        SELECT max(warned_80_at) FILTER (WHERE warned_80_at >= v_floor),
               max(warned_100_at) FILTER (WHERE warned_100_at >= v_floor),
               max(warned_no_credit_at) FILTER (WHERE warned_no_credit_at >= v_floor)
          INTO v_w80, v_w100, v_wnc
          FROM public.business_reply_usage WHERE business_id = a.business_id;
        -- M602: the same allowance and use the status reader shows (trial total + this month's top-up).
        v_allow := COALESCE(private.reply_jsonb_whole(v_cs -> 'trial_free_replies'), 2147483647)::bigint + u.topup_count;
        v_used := v_trial_used::bigint + (u.included_count - u.trial_included_count);
        -- A number that is not whole cannot happen in valid settings; if it did, the reply is included.
        IF v_trial_used < COALESCE(private.reply_jsonb_whole(v_cs -> 'trial_free_replies'), 2147483647) THEN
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
        -- M608: a stamp from a trial that ended this month does not silence this month's warnings after it.
        v_floor := private.reply_warning_floor(a.business_id, false, b.feature_trial_ends_at, p_decision_time);
        v_w80 := CASE WHEN u.warned_80_at >= v_floor THEN u.warned_80_at END;
        v_w100 := CASE WHEN u.warned_100_at >= v_floor THEN u.warned_100_at END;
        v_wnc := CASE WHEN u.warned_no_credit_at >= v_floor THEN u.warned_no_credit_at END;
        v_allow := COALESCE(private.reply_jsonb_whole(v_cs -> 'monthly_free_replies_by_tier' -> b.tier),
                            private.reply_jsonb_whole(v_cs -> 'monthly_free_replies_by_tier' -> 'free'),
                            2147483647)::bigint + u.topup_count;
        v_used := u.included_count;
        v_class := CASE WHEN u.included_count < v_allow THEN 'included' ELSE 'over_limit' END;
      END IF;
    END IF;
  END IF;

  -- R-L4a: the soft month counts and warns but never charges or refuses for fair use.
  -- M602: an omitted soft_until is no soft month (false, never NULL: NOT NULL would skip grace and the refusal reason).
  v_soft := COALESCE(s IS NOT NULL AND jsonb_typeof(s -> 'soft_until') = 'string' AND (s ->> 'soft_until')::timestamptz > p_decision_time, false);
  v_price_class := CASE WHEN v_soft AND v_class = 'over_limit' THEN 'included' ELSE v_class END;

  v_r := public.authorize_message_send(p_attempt_id, p_config_id, p_decision_time, v_price_class);

  IF (v_r ->> 'authorized') IS DISTINCT FROM 'true' AND v_class = 'over_limit' AND NOT v_soft THEN
    IF v_r ->> 'reason' = 'insufficient_allowance_balance'
       AND (a.flow_active IS TRUE OR a.billing_purpose = 'staff_chat')
       AND u.grace_count < COALESCE(private.reply_jsonb_whole(v_cs -> 'reply_grace_per_month'), 0) THEN
      v_grace := public.authorize_message_send(p_attempt_id, p_config_id, p_decision_time, 'grace');
      IF (v_grace ->> 'authorized') = 'true' THEN
        v_class := 'grace';
        v_r := v_grace;
      END IF;
    END IF;
    IF (v_r ->> 'authorized') IS DISTINCT FROM 'true' THEN
      IF v_r ->> 'reason' IN ('insufficient_allowance_balance', 'spend_cap_exceeded') THEN
        RETURN jsonb_build_object('authorized', false, 'reason', 'reply_limit_no_credit',
          'cause', v_r ->> 'reason', 'reply_allowance', NULL,
          -- M602: the credit-empty warning may be owed.
          'warn_due', v_wnc IS NULL);
      END IF;
      -- M602 (review A P3-5): a config fault is not "no credit". Its own reason, and an admin alert.
      INSERT INTO public.reply_fair_use_alerts (period_start, kind, country_code)
      VALUES (v_period, 'config_fault', COALESCE(b.country_code::text, '')) ON CONFLICT DO NOTHING;
      RETURN jsonb_build_object('authorized', false, 'reason', 'reply_config_fault',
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

  -- M602: a hint that a warning may be owed; the claim function decides. Only counted (non-exempt) replies with
  -- settings warn: included at 80% / 100% of the allowance, past the allowance, or on grace (credit empty).
  IF s IS NOT NULL AND v_class <> 'exempt' THEN
    v_warn := CASE
      -- Never a lower level once a higher one was sent (its stamps can be given back on their own).
      WHEN v_class = 'grace' THEN v_wnc IS NULL
      WHEN v_class = 'over_limit' THEN v_w100 IS NULL AND v_wnc IS NULL
      ELSE (v_used + 1) * 5 >= v_allow * 4 AND v_w100 IS NULL AND v_wnc IS NULL
           AND (v_w80 IS NULL OR v_used + 1 >= v_allow)
    END;
  END IF;

  RETURN v_r || jsonb_build_object('reply_allowance', v_class, 'fair_use_soft', v_soft, 'warn_due', COALESCE(v_warn, false));
END;
$$;
REVOKE ALL ON FUNCTION private.reply_fair_use_authorize(uuid, uuid, jsonb, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- ── 5. business_reply_status: carried verbatim from M608, same per-country limit resolution so
--       the dashboard/admin allowance matches what authorize enforces. ──
CREATE OR REPLACE FUNCTION private.business_reply_status(p_business_id uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  b record;
  u record;
  o record;
  v_snap jsonb;
  s jsonb;
  v_cs jsonb;  -- M686: settings resolved for the business country
  v_period timestamptz := date_trunc('month', p_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_next timestamptz := (date_trunc('month', p_at AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC';
  v_pays_meta boolean;
  v_trial boolean;
  v_trial_used integer := 0;
  v_allow bigint;
  v_used bigint;
  v_currency text;
  v_country_price integer;
  v_price integer := 0;
  v_source text := 'none';
  v_credit bigint := 0;
  v_soft boolean;
  v_grace_cap integer;
  v_level text;
  v_w80 timestamptz;
  v_w100 timestamptz;
  v_wnc timestamptz;
  v_exempt bigint;
  v_floor timestamptz;
BEGIN
  SELECT id, subscription_tier::text AS tier, feature_trial_ends_at, country_code INTO b FROM public.businesses WHERE id = p_business_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  v_pays_meta := EXISTS (
    SELECT 1 FROM public.whatsapp_channels c
     WHERE c.business_id = p_business_id AND c.channel_type = 'dedicated' AND c.is_active IS TRUE
       AND c.connection_method = 'embedded_signup' AND btrim(COALESCE(c.meta_access_token, '')) <> '')
    AND NOT EXISTS (
    SELECT 1 FROM public.business_reply_usage r
     WHERE r.business_id = p_business_id AND r.period_start = v_period
       -- Replies actually counted; a granted top-up (topup_count) is not a reply.
       AND r.included_count + r.exempt_count + r.over_limit_count + r.grace_count > 0);
  SELECT config_snapshot INTO v_snap FROM public.platform_config_versions
   WHERE effective_from <= p_at ORDER BY effective_from DESC LIMIT 1;
  s := private.reply_fair_use_settings(v_snap -> 'reply_fair_use');
  v_cs := private.reply_fair_use_for_country(s, b.country_code::text);

  IF v_pays_meta OR s IS NULL OR (v_snap -> 'messaging_financial_gate') IS DISTINCT FROM 'true'::jsonb
     OR (jsonb_typeof(s -> 'counting_starts_at') = 'string' AND (s ->> 'counting_starts_at')::timestamptz > p_at) THEN
    RETURN jsonb_build_object('active', false, 'pays_meta_itself', v_pays_meta);
  END IF;

  SELECT * INTO u FROM public.business_reply_usage WHERE business_id = p_business_id AND period_start = v_period;
  IF NOT FOUND THEN
    SELECT 0 AS included_count, 0 AS exempt_count, 0 AS over_limit_count, 0 AS grace_count, 0 AS topup_count,
           0 AS trial_included_count, NULL::timestamptz AS warned_80_at, NULL::timestamptz AS warned_100_at,
           NULL::timestamptz AS warned_no_credit_at INTO u;
  END IF;

  v_trial := COALESCE(b.tier = 'free' AND b.feature_trial_ends_at > p_at, false);
  -- M608: only stamps from the warning floor on count: the start of the current trial for a shop in its trial (a
  -- trial can be revived after it ended), else the end of a trial that already ended (a trial ending mid-month).
  v_floor := private.reply_warning_floor(p_business_id, v_trial, b.feature_trial_ends_at, p_at);
  v_w80 := CASE WHEN u.warned_80_at >= v_floor THEN u.warned_80_at END;
  v_w100 := CASE WHEN u.warned_100_at >= v_floor THEN u.warned_100_at END;
  v_wnc := CASE WHEN u.warned_no_credit_at >= v_floor THEN u.warned_no_credit_at END;
  v_exempt := u.exempt_count;
  IF v_trial THEN
    -- Owner 2026-12-08: a trial shop is warned once per trial and sees its never-counted total for the trial.
    -- M608: this trial's stamps, and the never-counted replies of the months from its start (exempt_count is per
    -- month, so the month a trial is revived also counts that month's earlier replies; accepted, coordinator).
    SELECT max(warned_80_at) FILTER (WHERE warned_80_at >= v_floor),
           max(warned_100_at) FILTER (WHERE warned_100_at >= v_floor),
           max(warned_no_credit_at) FILTER (WHERE warned_no_credit_at >= v_floor),
           COALESCE(sum(exempt_count) FILTER (WHERE period_start >= date_trunc('month', v_floor AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0)
      INTO v_w80, v_w100, v_wnc, v_exempt
      FROM public.business_reply_usage WHERE business_id = p_business_id AND period_start <= v_period;
    SELECT COALESCE((SELECT trial_replies_used FROM public.business_reply_trial_usage WHERE business_id = p_business_id), 0)
      INTO v_trial_used;
    v_allow := COALESCE(private.reply_jsonb_whole(v_cs -> 'trial_free_replies'), 2147483647)::bigint + u.topup_count;
    v_used := v_trial_used::bigint + (u.included_count - u.trial_included_count);
  ELSE
    v_allow := COALESCE(private.reply_jsonb_whole(v_cs -> 'monthly_free_replies_by_tier' -> b.tier),
                        private.reply_jsonb_whole(v_cs -> 'monthly_free_replies_by_tier' -> 'free'),
                        2147483647)::bigint + u.topup_count;
    v_used := u.included_count;
  END IF;

  -- The extra-reply price as authorize prices it (R-P3): the lower of the active override and the country price.
  v_currency := private.business_billing_currency(p_business_id);
  IF v_currency IS NOT NULL THEN
    v_country_price := private.business_reply_country_price(p_business_id, v_currency);
    IF v_country_price IS NOT NULL THEN
      v_price := v_country_price;
      v_source := 'country';
      SELECT id, rate_minor INTO o FROM public.business_reply_rate_overrides
       WHERE business_id = p_business_id AND removed_at IS NULL AND starts_at <= p_at AND ends_at > p_at
         AND currency_code = v_currency;
      IF FOUND AND o.rate_minor <= v_country_price THEN
        v_price := o.rate_minor;
        v_source := 'override';
      END IF;
    END IF;
    SELECT COALESCE(sum(remaining_minor), 0) INTO v_credit FROM public.messaging_allowances
     WHERE business_id = p_business_id AND currency_code = v_currency AND remaining_minor > 0
       AND (expires_at IS NULL OR expires_at > p_at);
  END IF;

  v_soft := COALESCE(jsonb_typeof(s -> 'soft_until') = 'string' AND (s ->> 'soft_until')::timestamptz > p_at, false);
  v_grace_cap := COALESCE(private.reply_jsonb_whole(v_cs -> 'reply_grace_per_month'), 0);
  v_level := CASE
    WHEN v_used >= v_allow AND NOT v_soft AND v_price > 0 AND v_credit < v_price THEN 'no_credit'
    WHEN v_used >= v_allow THEN '100'
    WHEN v_used * 5 >= v_allow * 4 THEN '80'
    ELSE 'ok' END;

  RETURN jsonb_build_object(
    'active', true, 'pays_meta_itself', false,
    'period_start', v_period, 'resets_at', v_next,
    'plan', b.tier, 'trial', v_trial,
    'used', v_used, 'included', v_allow, 'topup', u.topup_count,
    'exempt_count', v_exempt, 'over_limit_count', u.over_limit_count,
    'grace_count', u.grace_count, 'grace_cap', v_grace_cap, 'grace_left', GREATEST(v_grace_cap - u.grace_count, 0),
    'currency', v_currency, 'price_minor', v_price, 'price_source', v_source, 'credit_minor', v_credit,
    'soft', v_soft, 'soft_until', s -> 'soft_until',
    'level', v_level,
    'warned_80_at', v_w80, 'warned_100_at', v_w100, 'warned_no_credit_at', v_wnc);
END;
$$;

COMMIT;
