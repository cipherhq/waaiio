-- Rollback of M602 (fair-use replies PR-B). Restores the exact M598 state. Revert the app first:
-- the app calls svc_business_reply_status / svc_claim_reply_usage_warning / svc_release_reply_usage_warning and the
-- svc_*reply_price_change / svc_reply_price_notices_due functions. Rows M602 wrote to business_reply_price_notices
-- stay (M598's table; the M598 claim reads them the same way).
-- Note: rolling back also brings back the M598 behaviour before counting_starts_at (today's service rate) —
-- only reachable after the release flag is on, which must never happen without M602 (coordinator condition).
BEGIN;

DROP FUNCTION IF EXISTS public.svc_business_reply_status(uuid);
DROP FUNCTION IF EXISTS public.svc_claim_reply_usage_warning(uuid);
DROP FUNCTION IF EXISTS public.svc_release_reply_usage_warning(uuid, timestamptz, timestamptz);
DROP FUNCTION IF EXISTS private.business_reply_status(uuid, timestamptz);
DROP FUNCTION IF EXISTS private.claim_reply_usage_warning(uuid);
DROP FUNCTION IF EXISTS private.release_reply_usage_warning(uuid, timestamptz, timestamptz);
DROP FUNCTION IF EXISTS public.svc_claim_reply_price_change(uuid, boolean);
DROP FUNCTION IF EXISTS public.svc_release_reply_price_change(uuid, text, integer, integer);
DROP FUNCTION IF EXISTS public.svc_reply_price_notices_due(integer);
DROP FUNCTION IF EXISTS private.claim_reply_price_change(uuid, boolean);
DROP FUNCTION IF EXISTS private.release_reply_price_change(uuid, text, integer, integer);
DROP FUNCTION IF EXISTS private.reply_price_notices_due(integer);
DROP FUNCTION IF EXISTS private.reply_price_notice_target(uuid, timestamptz);

ALTER FUNCTION private.reply_fair_use_timestamp_ok(jsonb) IMMUTABLE;
ALTER FUNCTION private.reply_fair_use_problem(jsonb) IMMUTABLE;
ALTER FUNCTION private.reply_fair_use_settings(jsonb) IMMUTABLE;

-- Review A P3-6: the config_fault alert rows are deleted (the M598 CHECK does not allow them).
DELETE FROM public.reply_fair_use_alerts WHERE kind = 'config_fault';
ALTER TABLE public.business_reply_price_notices DROP COLUMN IF EXISTS change_at, DROP COLUMN IF EXISTS change_minor;
ALTER TABLE public.reply_fair_use_alerts DROP CONSTRAINT IF EXISTS reply_fair_use_alerts_kind_check;
ALTER TABLE public.reply_fair_use_alerts ADD CONSTRAINT reply_fair_use_alerts_kind_check
  CHECK (kind IN ('config_missing', 'config_malformed', 'missing_service_over_limit'));

-- The M598 bodies, verbatim.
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

COMMIT;
