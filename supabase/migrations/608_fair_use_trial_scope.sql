-- M608: fair-use warnings follow the current trial (follow-up to M602 / #1315; reviews B P2-A and A/B P3-A).
--
-- §1. A trial can be revived after it ended (extendFeatureTrial sets an expired or empty clock into the future),
--     so "once per trial" needs the start of the current trial. private.feature_trial_starts keeps it, written by
--     an AFTER trigger on businesses (coordinator/CTO 2026-12-09, option A; businesses itself is unchanged):
--       - sign-up with a trial clock: started_at = now();
--       - the clock moved from empty or past to the future (a revived trial): started_at = now();
--       - an extension of a live trial keeps its start. Existing shops are backfilled with created_at, which
--         gives exactly the M602 behaviour for a trial that was never revived.
-- §2. private.reply_warning_floor: the earliest warning stamp that still counts. For a shop in its trial, the start
--     of that trial; otherwise the end of a trial that has ended (so a stamp sent during a trial that ended
--     mid-month does not silence the Free or paid plan's warnings for the rest of that month); else none.
-- §3. reply_fair_use_authorize, business_reply_status and claim_reply_usage_warning (M602 bodies; changes marked
--     M608) read stamps from the floor on. The claim never keeps a lower stamp from before the floor. In the month a
--     trial is revived, the trial's never-counted total also includes that month's earlier never-counted replies
--     (exempt_count is per month; accepted by the coordinator).
-- Unchanged: the trial-reply counter (business_reply_trial_usage, M598): a revived trial keeps the replies already
-- used (Owner 2026-12-09, "No, keep the old count"). The release flag stays off. Prices, charges, payments, fees.
--
-- Lock order unchanged (attempt -> business_reply_usage -> ... as M602); the floor read takes no lock.
-- DB-002: every function created or restated is SECURITY DEFINER with search_path '' (or an INVOKER helper with no
-- app-role EXECUTE); the ACL is restated. DB-003: the new table is in the private schema, RLS on, no policy and no
-- grant to anon, authenticated or service_role. DB-001/DB-006: no extension call.
-- ROLLBACK: docs/ops/608-fair-use-trial-scope-rollback.sql.
BEGIN;

-- ════════════════════════════════════════════════════════════════════════════
-- §1. The start of each shop's current trial
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS private.feature_trial_starts (
  business_id uuid PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL
);
COMMENT ON TABLE private.feature_trial_starts IS
  'M608: when the shop''s current feature trial started (sign-up, or the time an ended trial was revived). Server only.';
ALTER TABLE private.feature_trial_starts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.feature_trial_starts FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.record_feature_trial_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.feature_trial_ends_at IS NOT NULL THEN
      INSERT INTO private.feature_trial_starts (business_id, started_at) VALUES (NEW.id, now())
      ON CONFLICT (business_id) DO NOTHING;
    END IF;
  -- A new trial: the clock moves from empty or past to the future. Extending a live trial keeps its start.
  ELSIF NEW.feature_trial_ends_at > now()
        AND (OLD.feature_trial_ends_at IS NULL OR OLD.feature_trial_ends_at <= now()) THEN
    INSERT INTO private.feature_trial_starts (business_id, started_at) VALUES (NEW.id, now())
    ON CONFLICT (business_id) DO UPDATE SET started_at = EXCLUDED.started_at;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.record_feature_trial_start() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_record_feature_trial_start ON public.businesses;
CREATE TRIGGER trg_record_feature_trial_start
  AFTER INSERT OR UPDATE OF feature_trial_ends_at ON public.businesses
  FOR EACH ROW EXECUTE FUNCTION private.record_feature_trial_start();

-- Existing shops: their trial started at sign-up (the M525 clock is set only then), as M602 assumed.
INSERT INTO private.feature_trial_starts (business_id, started_at)
SELECT id, created_at FROM public.businesses WHERE feature_trial_ends_at IS NOT NULL
ON CONFLICT (business_id) DO NOTHING;

-- ════════════════════════════════════════════════════════════════════════════
-- §2. The warning floor
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION private.reply_warning_floor(
  p_business_id uuid, p_trial boolean, p_trial_ends_at timestamptz, p_at timestamptz
) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT CASE
    WHEN p_trial THEN COALESCE(
      (SELECT t.started_at FROM private.feature_trial_starts t WHERE t.business_id = p_business_id),
      '-infinity'::timestamptz)
    WHEN p_trial_ends_at <= p_at THEN p_trial_ends_at
    ELSE '-infinity'::timestamptz
  END
$$;
REVOKE ALL ON FUNCTION private.reply_warning_floor(uuid, boolean, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §3. The M602 functions, reading stamps from the floor on
-- ════════════════════════════════════════════════════════════════════════════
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
        -- M602: each warning once per trial. M608: in this trial only, from its start (a trial can be revived
        -- after it ended, extendFeatureTrial), so a stamp from before it does not silence this trial's warnings.
        v_floor := private.reply_warning_floor(a.business_id, true, b.feature_trial_ends_at, p_decision_time);
        SELECT max(warned_80_at) FILTER (WHERE warned_80_at >= v_floor),
               max(warned_100_at) FILTER (WHERE warned_100_at >= v_floor),
               max(warned_no_credit_at) FILTER (WHERE warned_no_credit_at >= v_floor)
          INTO v_w80, v_w100, v_wnc
          FROM public.business_reply_usage WHERE business_id = a.business_id;
        -- M602: the same allowance and use the status reader shows (trial total + this month's top-up).
        v_allow := COALESCE(private.reply_jsonb_whole(s -> 'trial_free_replies'), 2147483647)::bigint + u.topup_count;
        v_used := v_trial_used::bigint + (u.included_count - u.trial_included_count);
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
        -- M608: a stamp from a trial that ended this month does not silence this month's warnings after it.
        v_floor := private.reply_warning_floor(a.business_id, false, b.feature_trial_ends_at, p_decision_time);
        v_w80 := CASE WHEN u.warned_80_at >= v_floor THEN u.warned_80_at END;
        v_w100 := CASE WHEN u.warned_100_at >= v_floor THEN u.warned_100_at END;
        v_wnc := CASE WHEN u.warned_no_credit_at >= v_floor THEN u.warned_no_credit_at END;
        v_allow := COALESCE(private.reply_jsonb_whole(s -> 'monthly_free_replies_by_tier' -> b.tier),
                            private.reply_jsonb_whole(s -> 'monthly_free_replies_by_tier' -> 'free'),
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
       AND u.grace_count < COALESCE(private.reply_jsonb_whole(s -> 'reply_grace_per_month'), 0) THEN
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

CREATE OR REPLACE FUNCTION private.business_reply_status(p_business_id uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  b record;
  u record;
  o record;
  v_snap jsonb;
  s jsonb;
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
  SELECT id, subscription_tier::text AS tier, feature_trial_ends_at INTO b FROM public.businesses WHERE id = p_business_id;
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
    v_allow := COALESCE(private.reply_jsonb_whole(s -> 'trial_free_replies'), 2147483647)::bigint + u.topup_count;
    v_used := v_trial_used::bigint + (u.included_count - u.trial_included_count);
  ELSE
    v_allow := COALESCE(private.reply_jsonb_whole(s -> 'monthly_free_replies_by_tier' -> b.tier),
                        private.reply_jsonb_whole(s -> 'monthly_free_replies_by_tier' -> 'free'),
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
  v_grace_cap := COALESCE(private.reply_jsonb_whole(s -> 'reply_grace_per_month'), 0);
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

CREATE OR REPLACE FUNCTION private.claim_reply_usage_warning(p_business_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_period timestamptz := date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  st jsonb;
  u record;
  v_level text;
BEGIN
  st := private.business_reply_status(p_business_id, v_now);
  IF st IS NULL OR (st ->> 'active') IS DISTINCT FROM 'true' OR st ->> 'level' = 'ok' THEN
    RETURN jsonb_build_object('claimed', false);
  END IF;

  INSERT INTO public.business_reply_usage (business_id, period_start) VALUES (p_business_id, v_period)
  ON CONFLICT (business_id, period_start) DO NOTHING;
  SELECT * INTO u FROM public.business_reply_usage
   WHERE business_id = p_business_id AND period_start = v_period FOR UPDATE;
  -- Read again under the row lock: a send that counted meanwhile is included.
  st := private.business_reply_status(p_business_id, v_now);
  v_level := st ->> 'level';

  -- The stamps already sent come from the status: this month's, or the whole trial's for a shop in its trial.
  IF v_level = 'no_credit' AND (st ->> 'warned_no_credit_at') IS NULL THEN
    UPDATE public.business_reply_usage
       -- M608: a lower stamp is kept only if the status counts it; one from before the floor is replaced.
       SET warned_no_credit_at = v_now, warned_100_at = COALESCE((st ->> 'warned_100_at')::timestamptz, v_now),
           warned_80_at = COALESCE((st ->> 'warned_80_at')::timestamptz, v_now), updated_at = now()
     WHERE business_id = p_business_id AND period_start = v_period;
  -- Never a lower level once a higher one was sent: an earlier lower claim given back after a failed email
  -- clears only its own stamp, so the higher stamp alone must stop it.
  ELSIF v_level IN ('100', 'no_credit') AND (st ->> 'warned_100_at') IS NULL AND (st ->> 'warned_no_credit_at') IS NULL THEN
    v_level := '100';
    UPDATE public.business_reply_usage
       SET warned_100_at = v_now, warned_80_at = COALESCE((st ->> 'warned_80_at')::timestamptz, v_now), updated_at = now()
     WHERE business_id = p_business_id AND period_start = v_period;
  ELSIF v_level IN ('80', '100', 'no_credit') AND (st ->> 'warned_80_at') IS NULL
        AND (st ->> 'warned_100_at') IS NULL AND (st ->> 'warned_no_credit_at') IS NULL THEN
    v_level := '80';
    UPDATE public.business_reply_usage SET warned_80_at = v_now, updated_at = now()
     WHERE business_id = p_business_id AND period_start = v_period;
  ELSE
    RETURN jsonb_build_object('claimed', false);
  END IF;

  RETURN jsonb_build_object('claimed', true, 'level', v_level, 'claimed_at', v_now, 'period_start', v_period, 'status', st);
END;
$$;

REVOKE ALL ON FUNCTION private.business_reply_status(uuid, timestamptz), private.claim_reply_usage_warning(uuid),
  private.release_reply_usage_warning(uuid, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.business_reply_status(uuid, timestamptz), private.claim_reply_usage_warning(uuid),
  private.release_reply_usage_warning(uuid, timestamptz, timestamptz)
  TO service_role;

COMMIT;
