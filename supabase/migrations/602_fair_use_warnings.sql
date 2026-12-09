-- M602: fair-use replies PR-B (requirements r4.2; follows M598 / #1307). The release flag stays off.
--
-- §1. P2-2 (coordinator condition on #1307): before `counting_starts_at`, a business-scoped service reply on a
--     number Waaiio pays for is priced 0 (Owner rule of 16 Nov: service replies are free), not at today's
--     rates[country].service. It is not stamped or counted. This must ship in the same release as, or before,
--     the migration that turns private.reply_fair_use_release_ready() on.
-- §2. Config faults are no longer reported as 'reply_limit_no_credit' (review A P3-5). An over-limit refusal
--     whose cause is not about money (no credit, spend cap) returns 'reply_config_fault' with the real cause, and
--     an admin alert row 'config_fault' for the shop's country. The customer gets no "can't reply" notice for it.
-- §3. 80% / 100% / credit-empty warnings (R-L1, review A P3-8):
--     - reply_fair_use_authorize returns `warn_due` when a warning may be owed (a cheap hint only);
--     - private.business_reply_status: the shop's month as the card, banners and emails show it;
--     - private.claim_reply_usage_warning: an atomic claim (UPDATE ... WHERE warned_*_at IS NULL), at most once
--       per level per month; a higher level also stamps the lower ones, so a shop gets one email, not two;
--     - private.release_reply_usage_warning: gives a claim back when its email could not be sent.
-- §4. Review A P3-9: the helpers that parse timestamptz are STABLE, not IMMUTABLE.
-- §6. O3 / R-P2a (Owner-approved 2026-12-08): one email per real change to a shop's extra-reply price. A claim
--     stores the price told (business_reply_price_notices, M598); a failed email puts the old value back; a daily
--     job lists shops whose price changed (an override ending, a country price change). Shops never told a price
--     are recorded silently by that job. Nothing is emailed while the fair-use settings or the gate are off.
-- §5. Review A P3-10: a shop's extra-reply price row may be deleted only by the cascade of deleting the shop
--     (a pending shop removed in onboarding); any other DELETE is still refused.
--
-- Lock order unchanged: attempt -> business_reply_usage -> payment_step_reply_usage -> business_reply_trial_usage
-- -> messaging_spend_periods -> messaging_allowances. The claim locks only the usage row; the status reads the
-- rest without locks.
-- DB-002: every function created or restated is SECURITY DEFINER with search_path '' (or an INVOKER helper with
-- no app-role EXECUTE); the ACL is restated. DB-003: no new table. DB-001/DB-006: no extension call.
-- Unchanged: the release flag (false), own-number payer logic, every non-service price, the spend cap for priced
-- sends, M536 guards, payments, payouts, fees and refunds.
-- ROLLBACK: docs/ops/602-fair-use-warnings-rollback.sql.
BEGIN;

-- ════════════════════════════════════════════════════════════════════════════
-- §4. Timestamp-parsing helpers are STABLE (they depend on the session TimeZone)
-- ════════════════════════════════════════════════════════════════════════════
ALTER FUNCTION private.reply_fair_use_timestamp_ok(jsonb) STABLE;
ALTER FUNCTION private.reply_fair_use_problem(jsonb) STABLE;
ALTER FUNCTION private.reply_fair_use_settings(jsonb) STABLE;

-- ════════════════════════════════════════════════════════════════════════════
-- §5. Override rows: deletable only when the shop itself is being deleted
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION private.reply_rate_override_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- M602: the ON DELETE CASCADE from businesses runs after the shop row is gone; only that delete is allowed.
    IF NOT EXISTS (SELECT 1 FROM public.businesses WHERE id = OLD.business_id) THEN
      RETURN OLD;
    END IF;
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

-- ════════════════════════════════════════════════════════════════════════════
-- §2. A new alert kind for config faults
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.reply_fair_use_alerts DROP CONSTRAINT IF EXISTS reply_fair_use_alerts_kind_check;
ALTER TABLE public.reply_fair_use_alerts ADD CONSTRAINT reply_fair_use_alerts_kind_check
  CHECK (kind IN ('config_missing', 'config_malformed', 'missing_service_over_limit', 'config_fault'));

-- §6 (O3): each price change has its own identity (the email's idempotency key): the time it was first claimed,
-- unique per shop and currency (claims are serialised per shop). A change given back after a failed email keeps
-- it, so its retry does not repeat a late-answered send; a new change gets a new one.
ALTER TABLE public.business_reply_price_notices
  ADD COLUMN IF NOT EXISTS change_at timestamptz,
  ADD COLUMN IF NOT EXISTS change_minor integer;
COMMENT ON COLUMN public.business_reply_price_notices.change_at IS
  'M602: when the last price change claimed for email was first claimed; its identity (kept when the claim is given back).';
COMMENT ON COLUMN public.business_reply_price_notices.change_minor IS
  'M602: the price that change_at was claimed for.';

-- ════════════════════════════════════════════════════════════════════════════
-- §1-§3. The fair-use block (M598 body; changes marked M602)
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
        -- M602: each warning once per trial. The trial clock is set only at sign-up (M525), so every month row
        -- of a shop in its trial is a trial month: a warning stamped in any of them was sent in this trial.
        SELECT max(warned_80_at), max(warned_100_at), max(warned_no_credit_at) INTO v_w80, v_w100, v_wnc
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

-- ════════════════════════════════════════════════════════════════════════════
-- §3. The shop's month, the warning claim and its give-back
-- ════════════════════════════════════════════════════════════════════════════

-- What the billing card, banners and emails show (R-D1, R-D2, R-L1). Read-only, no locks.
-- active = false when fair use does not apply to the shop now: the gate is off, there are no valid settings,
-- counting has not started, or the shop pays Meta itself: it has its own number (M564 rule) and no reply was
-- counted for it on a number Waaiio pays for this month. The charge is per send (payer NULL), so a shop with its
-- own number that also replied through a Waaiio-paid number this month sees the card for those replies (T-PG9d).
-- level: ok | 80 | 100 | no_credit. no_credit = all free replies used, outside the soft month, with a price above 0
-- and less credit than one extra reply.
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
  v_w80 := u.warned_80_at;
  v_w100 := u.warned_100_at;
  v_wnc := u.warned_no_credit_at;
  v_exempt := u.exempt_count;
  IF v_trial THEN
    -- Owner 2026-12-08: a trial shop is warned once per trial and sees its never-counted total for the trial.
    -- The trial clock is set only at sign-up (M525), so every month row of a shop in its trial is a trial month.
    SELECT max(warned_80_at), max(warned_100_at), max(warned_no_credit_at), COALESCE(sum(exempt_count), 0)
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

-- R-L1: one warning per level per month. Claims the level the shop is at now, if not yet warned; a higher level
-- also stamps the lower ones (one email, not two). Returns {claimed, level, claimed_at, status}.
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
       SET warned_no_credit_at = v_now, warned_100_at = COALESCE(warned_100_at, v_now),
           warned_80_at = COALESCE(warned_80_at, v_now), updated_at = now()
     WHERE business_id = p_business_id AND period_start = v_period;
  -- Never a lower level once a higher one was sent: an earlier lower claim given back after a failed email
  -- clears only its own stamp, so the higher stamp alone must stop it.
  ELSIF v_level IN ('100', 'no_credit') AND (st ->> 'warned_100_at') IS NULL AND (st ->> 'warned_no_credit_at') IS NULL THEN
    v_level := '100';
    UPDATE public.business_reply_usage
       SET warned_100_at = v_now, warned_80_at = COALESCE(warned_80_at, v_now), updated_at = now()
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

-- The email for a claim could not be sent: give back exactly the stamps that claim wrote, so a later send retries.
CREATE OR REPLACE FUNCTION private.release_reply_usage_warning(
  p_business_id uuid, p_period_start timestamptz, p_claimed_at timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_n integer;
BEGIN
  UPDATE public.business_reply_usage
     SET warned_80_at = CASE WHEN warned_80_at = p_claimed_at THEN NULL ELSE warned_80_at END,
         warned_100_at = CASE WHEN warned_100_at = p_claimed_at THEN NULL ELSE warned_100_at END,
         warned_no_credit_at = CASE WHEN warned_no_credit_at = p_claimed_at THEN NULL ELSE warned_no_credit_at END,
         updated_at = now()
   WHERE business_id = p_business_id AND period_start = p_period_start
     AND p_claimed_at IN (warned_80_at, warned_100_at, warned_no_credit_at);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n > 0;
END;
$$;

REVOKE ALL ON FUNCTION private.business_reply_status(uuid, timestamptz), private.claim_reply_usage_warning(uuid),
  private.release_reply_usage_warning(uuid, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.business_reply_status(uuid, timestamptz), private.claim_reply_usage_warning(uuid),
  private.release_reply_usage_warning(uuid, timestamptz, timestamptz)
  TO service_role;

-- Wrappers for the app (M518 / M573 pattern).
CREATE OR REPLACE FUNCTION public.svc_business_reply_status(p_business_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.business_reply_status(p_business_id, clock_timestamp()) $function$;
CREATE OR REPLACE FUNCTION public.svc_claim_reply_usage_warning(p_business_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.claim_reply_usage_warning(p_business_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_release_reply_usage_warning(p_business_id uuid, p_period_start timestamptz, p_claimed_at timestamptz)
 RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.release_reply_usage_warning(p_business_id, p_period_start, p_claimed_at) $function$;

REVOKE ALL ON FUNCTION public.svc_business_reply_status(uuid), public.svc_claim_reply_usage_warning(uuid),
  public.svc_release_reply_usage_warning(uuid, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_business_reply_status(uuid), public.svc_claim_reply_usage_warning(uuid),
  public.svc_release_reply_usage_warning(uuid, timestamptz, timestamptz)
  TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §6. O3 / R-P2a: one email when the extra-reply price a shop pays changes
-- ════════════════════════════════════════════════════════════════════════════
-- The price to tell the shop about now: the lower of its live or upcoming override and the country price (R-P3),
-- with the date it starts, and for an override its end and the price after it. NULL when there is nothing to tell:
-- an unknown shop, a shop that pays Meta itself (Q9; the same per-send rule as business_reply_status: an own
-- number with no reply counted on a Waaiio-paid number this month), fair-use settings missing or invalid, the financial gate off,
-- or no currency or country price.
CREATE OR REPLACE FUNCTION private.reply_price_notice_target(p_business_id uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_snap jsonb;
  v_currency text;
  v_country integer;
  o record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.businesses WHERE id = p_business_id) THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM public.whatsapp_channels c
              WHERE c.business_id = p_business_id AND c.channel_type = 'dedicated' AND c.is_active IS TRUE
                AND c.connection_method = 'embedded_signup' AND btrim(COALESCE(c.meta_access_token, '')) <> '')
     AND NOT EXISTS (SELECT 1 FROM public.business_reply_usage r
              WHERE r.business_id = p_business_id
                AND r.period_start = date_trunc('month', p_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                AND r.included_count + r.exempt_count + r.over_limit_count + r.grace_count > 0) THEN
    RETURN NULL;
  END IF;
  SELECT config_snapshot INTO v_snap FROM public.platform_config_versions
   WHERE effective_from <= p_at ORDER BY effective_from DESC LIMIT 1;
  IF private.reply_fair_use_settings(v_snap -> 'reply_fair_use') IS NULL
     OR (v_snap -> 'messaging_financial_gate') IS DISTINCT FROM 'true'::jsonb THEN
    RETURN NULL;
  END IF;
  v_currency := private.business_billing_currency(p_business_id);
  IF v_currency IS NULL THEN RETURN NULL; END IF;
  v_country := private.business_reply_country_price(p_business_id, v_currency);
  IF v_country IS NULL THEN RETURN NULL; END IF;

  SELECT id, rate_minor, starts_at, ends_at INTO o FROM public.business_reply_rate_overrides
   WHERE business_id = p_business_id AND removed_at IS NULL AND ends_at > p_at AND currency_code = v_currency
   ORDER BY starts_at LIMIT 1;
  IF FOUND AND o.rate_minor <= v_country THEN
    RETURN jsonb_build_object('currency', v_currency, 'price_minor', o.rate_minor, 'starts_at', GREATEST(o.starts_at, p_at),
                              'ends_at', o.ends_at, 'next_price_minor', v_country);
  END IF;
  RETURN jsonb_build_object('currency', v_currency, 'price_minor', v_country, 'starts_at', p_at,
                            'ends_at', NULL, 'next_price_minor', NULL);
END;
$$;

-- Claims the email for a price change: stores the new price, so whatever triggered the check (set, remove, an end,
-- a country price change) the shop gets one email per real change. A shop never told any price is recorded
-- silently when p_seed_missing (the daily job), so turning the feature on does not email every shop.
CREATE OR REPLACE FUNCTION private.claim_reply_price_change(p_business_id uuid, p_seed_missing boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  t jsonb;
  v_prev record;
  v_price integer;
  v_change timestamptz;
BEGIN
  -- One claim per shop at a time; the row may not exist yet, so a row lock alone cannot serialise the first claim.
  PERFORM pg_advisory_xact_lock(hashtext('m602_reply_price_notice'), hashtext(p_business_id::text));
  t := private.reply_price_notice_target(p_business_id, v_now);
  IF t IS NULL THEN RETURN jsonb_build_object('due', false); END IF;
  v_price := (t ->> 'price_minor')::integer;

  SELECT * INTO v_prev FROM public.business_reply_price_notices
   WHERE business_id = p_business_id AND currency_code = t ->> 'currency' FOR UPDATE;
  IF NOT FOUND THEN
    IF p_seed_missing THEN
      INSERT INTO public.business_reply_price_notices (business_id, currency_code, last_notified_minor, notified_at)
      VALUES (p_business_id, t ->> 'currency', v_price, now());
      RETURN jsonb_build_object('due', false, 'seeded', true);
    END IF;
    INSERT INTO public.business_reply_price_notices (business_id, currency_code, last_notified_minor, notified_at, change_at, change_minor)
    VALUES (p_business_id, t ->> 'currency', v_price, now(), v_now, v_price);
    RETURN t || jsonb_build_object('due', true, 'previous_minor', NULL, 'change_id', v_now);
  END IF;
  IF v_prev.last_notified_minor IS NOT DISTINCT FROM v_price THEN RETURN jsonb_build_object('due', false); END IF;
  -- The same change claimed again after its email was given back keeps its identity; any other is new.
  v_change := CASE WHEN v_prev.change_at IS NOT NULL AND v_prev.change_minor IS NOT DISTINCT FROM v_price
                   THEN v_prev.change_at ELSE v_now END;
  UPDATE public.business_reply_price_notices
     SET last_notified_minor = v_price, notified_at = now(), change_at = v_change, change_minor = v_price
   WHERE business_id = p_business_id AND currency_code = t ->> 'currency';
  RETURN t || jsonb_build_object('due', true, 'previous_minor', v_prev.last_notified_minor, 'change_id', v_change);
END;
$$;

-- The email could not be sent: put back the price stored before the claim (NULL means "owed, never sent"), so the
-- daily job sends it again. Only while the stored price is still the one this claim wrote.
CREATE OR REPLACE FUNCTION private.release_reply_price_change(
  p_business_id uuid, p_currency text, p_price_minor integer, p_previous_minor integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_n integer;
BEGIN
  UPDATE public.business_reply_price_notices SET last_notified_minor = p_previous_minor, notified_at = now()
   WHERE business_id = p_business_id AND currency_code = p_currency AND last_notified_minor = p_price_minor;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n > 0;
END;
$$;

-- The daily job's list: shops whose price to tell differs from the one last stored (or never stored).
CREATE OR REPLACE FUNCTION private.reply_price_notices_due(p_limit integer) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT b.id FROM public.businesses b
   CROSS JOIN LATERAL (SELECT private.reply_price_notice_target(b.id, clock_timestamp()) AS t) x
   LEFT JOIN public.business_reply_price_notices n ON n.business_id = b.id AND n.currency_code = x.t ->> 'currency'
   WHERE x.t IS NOT NULL
     AND (n.business_id IS NULL OR n.last_notified_minor IS DISTINCT FROM (x.t ->> 'price_minor')::integer)
   ORDER BY b.id
   LIMIT GREATEST(LEAST(COALESCE(p_limit, 200), 1000), 1);
$$;

REVOKE ALL ON FUNCTION private.reply_price_notice_target(uuid, timestamptz), private.claim_reply_price_change(uuid, boolean),
  private.release_reply_price_change(uuid, text, integer, integer), private.reply_price_notices_due(integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.reply_price_notice_target(uuid, timestamptz), private.claim_reply_price_change(uuid, boolean),
  private.release_reply_price_change(uuid, text, integer, integer), private.reply_price_notices_due(integer)
  TO service_role;

CREATE OR REPLACE FUNCTION public.svc_claim_reply_price_change(p_business_id uuid, p_seed_missing boolean)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.claim_reply_price_change(p_business_id, p_seed_missing) $function$;
CREATE OR REPLACE FUNCTION public.svc_release_reply_price_change(p_business_id uuid, p_currency text, p_price_minor integer, p_previous_minor integer)
 RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.release_reply_price_change(p_business_id, p_currency, p_price_minor, p_previous_minor) $function$;
CREATE OR REPLACE FUNCTION public.svc_reply_price_notices_due(p_limit integer)
 RETURNS SETOF uuid LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.reply_price_notices_due(p_limit) $function$;

REVOKE ALL ON FUNCTION public.svc_claim_reply_price_change(uuid, boolean),
  public.svc_release_reply_price_change(uuid, text, integer, integer), public.svc_reply_price_notices_due(integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_claim_reply_price_change(uuid, boolean),
  public.svc_release_reply_price_change(uuid, text, integer, integer), public.svc_reply_price_notices_due(integer)
  TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- Verification
-- ════════════════════════════════════════════════════════════════════════════
DO $m602_verify$
DECLARE r record;
BEGIN
  IF private.reply_fair_use_release_ready() THEN
    RAISE EXCEPTION 'M602: the release flag must stay off; turning it on is a separate Owner-approved migration';
  END IF;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.oid IN ('private.business_reply_status(uuid,timestamptz)'::regprocedure,
                            'private.claim_reply_usage_warning(uuid)'::regprocedure,
                            'private.release_reply_usage_warning(uuid,timestamptz,timestamptz)'::regprocedure,
                            'private.reply_price_notice_target(uuid,timestamptz)'::regprocedure,
                            'private.claim_reply_price_change(uuid,boolean)'::regprocedure,
                            'private.release_reply_price_change(uuid,text,integer,integer)'::regprocedure,
                            'private.reply_price_notices_due(integer)'::regprocedure) LOOP
    IF NOT r.prosecdef OR r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN
      RAISE EXCEPTION 'M602: % must be SECURITY DEFINER with search_path ''''', r.sig;
    END IF;
    IF has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M602: % must be service_role only', r.sig;
    END IF;
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
            WHERE p.oid IN ('private.reply_fair_use_authorize(uuid,uuid,jsonb,timestamptz)'::regprocedure,
                            'private.reply_rate_override_guard()'::regprocedure) LOOP
    IF has_function_privilege('service_role', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
       OR has_function_privilege('anon', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M602: helper % must have no app-role EXECUTE', r.sig;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE oid IN ('private.reply_fair_use_timestamp_ok(jsonb)'::regprocedure,
               'private.reply_fair_use_problem(jsonb)'::regprocedure, 'private.reply_fair_use_settings(jsonb)'::regprocedure)
               AND provolatile <> 's') THEN
    RAISE EXCEPTION 'M602: the timestamp-parsing helpers must be STABLE';
  END IF;
END $m602_verify$;

COMMIT;
