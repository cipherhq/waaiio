-- M653: Q17 B dedicated messaging purpose for authenticated Verify replies.
-- Install while global Verify rollout is OFF; no feature activation.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $install$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM private.genuine_rollout_state_649 WHERE singleton) THEN
    RAISE EXCEPTION 'Verify rollout state unavailable';
  END IF;
  IF private.genuine_rollout_locked_649() THEN
    RAISE EXCEPTION 'M653 requires disabled Verify rollout';
  END IF;
END $install$;

ALTER TABLE public.message_send_attempts DROP CONSTRAINT IF EXISTS message_send_attempts_billing_purpose_check;
ALTER TABLE public.message_send_attempts ADD CONSTRAINT message_send_attempts_billing_purpose_check
  CHECK (billing_purpose IS NULL OR billing_purpose IN (
    'payment_receipt', 'paid_check', 'payment_step', 'refund', 'security', 'staff_chat', 'delivery_update', 'bill_sent', 'genuine_check'));

ALTER TABLE public.message_send_attempts
  ADD COLUMN IF NOT EXISTS genuine_dispatch_claim_653 uuid,
  ADD COLUMN IF NOT EXISTS genuine_dispatch_cancelled_at_653 timestamptz;
ALTER TABLE public.message_send_attempts DROP CONSTRAINT IF EXISTS message_send_attempts_genuine_dispatch_653;
ALTER TABLE public.message_send_attempts ADD CONSTRAINT message_send_attempts_genuine_dispatch_653 CHECK (
  (genuine_dispatch_claim_653 IS NOT NULL) = (billing_purpose IS NOT DISTINCT FROM 'genuine_check')
  AND (genuine_dispatch_cancelled_at_653 IS NULL OR
    (genuine_dispatch_claim_653 IS NOT NULL AND status IN ('pending_authorization','sending')
      AND meta_message_id IS NULL AND meta_accepted_at IS NULL AND financial_disposition IN ('pending_authorization','released')))
);

-- A purpose is set only by the trusted server, never by a merchant.
-- For Verify it also requires a known business, a service reply (no template)
-- and the global rollout ON at attempt admission. Business-specific availability
-- is enforced by Verify routing; unavailable and wrong-chat notices can be sent
-- to a guarded business that does not itself have the Verify capability.
CREATE OR REPLACE FUNCTION private.genuine_billing_admission_653() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NEW.attempt_scope IS DISTINCT FROM 'business' OR NEW.business_id IS NULL
    OR NEW.message_category IS DISTINCT FROM 'service' OR NEW.template_name IS NOT NULL
    OR NEW.status IS DISTINCT FROM 'pending_authorization' OR NEW.sent_at IS NOT NULL
    OR NEW.meta_message_id IS NOT NULL OR NEW.meta_accepted_at IS NOT NULL
    OR NEW.financial_disposition IS DISTINCT FROM 'pending_authorization'
    OR NEW.genuine_dispatch_claim_653 IS NULL OR NEW.genuine_dispatch_cancelled_at_653 IS NOT NULL THEN
    RAISE EXCEPTION 'Verify billing purpose requires a business service reply' USING ERRCODE='42501';
  END IF;
  IF NOT private.genuine_rollout_locked_649() THEN
    RAISE EXCEPTION 'Verify rollout disabled' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END; $$;
ALTER FUNCTION private.genuine_billing_admission_653() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_billing_admission_653() FROM PUBLIC,anon,authenticated,service_role;
DROP TRIGGER IF EXISTS trg_genuine_billing_admission_653 ON public.message_send_attempts;
CREATE TRIGGER trg_genuine_billing_admission_653 BEFORE INSERT ON public.message_send_attempts
  FOR EACH ROW WHEN (NEW.billing_purpose = 'genuine_check')
  EXECUTE FUNCTION private.genuine_billing_admission_653();

-- The ordinary markSending path cannot mark a Verify reply. Keep the
-- identity, admission token, dispatch marker and exact cancellation immutable
-- except for the narrowly authorised owner transition.
CREATE OR REPLACE FUNCTION private.genuine_dispatch_guard_653() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF NEW.genuine_dispatch_claim_653 IS DISTINCT FROM OLD.genuine_dispatch_claim_653
    OR NEW.business_id IS DISTINCT FROM OLD.business_id
    OR NEW.attempt_scope IS DISTINCT FROM OLD.attempt_scope
    OR NEW.recipient_phone IS DISTINCT FROM OLD.recipient_phone
    OR NEW.message_category IS DISTINCT FROM OLD.message_category
    OR NEW.template_name IS DISTINCT FROM OLD.template_name THEN
    RAISE EXCEPTION 'Verify reply admission identity is immutable' USING ERRCODE='42501';
  END IF;
  IF NEW.sent_at IS DISTINCT FROM OLD.sent_at
    OR (NEW.status='sending' AND OLD.status<>'sending') THEN
    IF current_user <> 'postgres' OR OLD.status<>'pending_authorization'
      OR NEW.status<>'sending' OR OLD.sent_at IS NOT NULL OR NEW.sent_at IS NULL
      OR OLD.genuine_dispatch_cancelled_at_653 IS NOT NULL THEN
      RAISE EXCEPTION 'Verify reply requires dedicated dispatch authority' USING ERRCODE='42501';
    END IF;
  END IF;
  IF NEW.genuine_dispatch_cancelled_at_653 IS DISTINCT FROM OLD.genuine_dispatch_cancelled_at_653
    AND (current_user <> 'postgres' OR OLD.genuine_dispatch_cancelled_at_653 IS NOT NULL
      OR NEW.genuine_dispatch_cancelled_at_653 IS NULL) THEN
    RAISE EXCEPTION 'Verify reply cancellation is owner-only and immutable' USING ERRCODE='42501';
  END IF;
  IF OLD.genuine_dispatch_cancelled_at_653 IS NOT NULL
    AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.meta_message_id IS DISTINCT FROM OLD.meta_message_id
      OR NEW.meta_accepted_at IS DISTINCT FROM OLD.meta_accepted_at
      OR NEW.financial_disposition IS DISTINCT FROM OLD.financial_disposition) THEN
    RAISE EXCEPTION 'Cancelled Verify reply cannot dispatch or reserve' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END; $$;
ALTER FUNCTION private.genuine_dispatch_guard_653() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dispatch_guard_653() FROM PUBLIC,anon,authenticated,service_role;
DROP TRIGGER IF EXISTS trg_genuine_dispatch_guard_653 ON public.message_send_attempts;
CREATE TRIGGER trg_genuine_dispatch_guard_653 BEFORE UPDATE ON public.message_send_attempts
  FOR EACH ROW WHEN (OLD.billing_purpose='genuine_check')
  EXECUTE FUNCTION private.genuine_dispatch_guard_653();

-- Linearize dispatch against the global rollout BEFORE the attempt row lock.
-- A committed positive result belongs exclusively to this invocation. It is
-- never returned on replay, including recovered or cancelled attempts.
CREATE OR REPLACE FUNCTION private.genuine_dispatch_653(
  p_attempt_id uuid,p_business_id uuid,p_claim uuid,p_reserved boolean
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF p_attempt_id IS NULL OR p_business_id IS NULL OR p_claim IS NULL OR p_reserved IS NULL
    OR NOT private.genuine_rollout_locked_649() THEN
    RETURN false;
  END IF;
  UPDATE public.message_send_attempts
    SET status='sending',sent_at=clock_timestamp()
    WHERE id=p_attempt_id AND business_id=p_business_id AND genuine_dispatch_claim_653=p_claim
      AND billing_purpose='genuine_check' AND attempt_scope='business' AND message_category='service'
      AND template_name IS NULL AND status='pending_authorization' AND sent_at IS NULL
      AND meta_message_id IS NULL AND meta_accepted_at IS NULL AND genuine_dispatch_cancelled_at_653 IS NULL
      AND NOT needs_reconciliation
      AND ((p_reserved AND financial_disposition='reserved')
        OR (NOT p_reserved AND financial_disposition='pending_authorization'));
  RETURN FOUND;
END; $$;
ALTER FUNCTION private.genuine_dispatch_653(uuid,uuid,uuid,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dispatch_653(uuid,uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_dispatch_653(uuid,uuid,uuid,boolean) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_genuine_dispatch_653(
  p_attempt_id uuid,p_business_id uuid,p_claim uuid,p_reserved boolean
) RETURNS boolean
LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_dispatch_653(p_attempt_id,p_business_id,p_claim,p_reserved)
$$;
ALTER FUNCTION public.svc_genuine_dispatch_653(uuid,uuid,uuid,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_dispatch_653(uuid,uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_dispatch_653(uuid,uuid,uuid,boolean) TO service_role;

-- Called only when this exact sender did not emit because no positive marker
-- was received. A lost dispatch ACK can be compensated by the same immutable
-- claim; other attempts/claims and any provider evidence are refused. Do not
-- manufacture a failed_send status: no provider request was made. The separate
-- cancellation stamp also prevents any later dispatch or financial reservation.
CREATE OR REPLACE FUNCTION private.genuine_cancel_dispatch_653(
  p_attempt_id uuid,p_business_id uuid,p_claim uuid
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a record; settlement jsonb;
BEGIN
  PERFORM private.genuine_rollout_locked_649();
  SELECT * INTO a FROM public.message_send_attempts
    WHERE id=p_attempt_id AND business_id=p_business_id AND genuine_dispatch_claim_653=p_claim
      AND billing_purpose='genuine_check' AND attempt_scope='business' AND message_category='service'
      AND template_name IS NULL FOR UPDATE;
  IF NOT FOUND OR a.status NOT IN ('pending_authorization','sending')
    OR a.meta_message_id IS NOT NULL OR a.meta_accepted_at IS NOT NULL
    OR a.financial_disposition='charged' THEN
    RETURN false;
  END IF;
  IF a.genuine_dispatch_cancelled_at_653 IS NOT NULL THEN
    RETURN a.financial_disposition IN ('pending_authorization','released');
  END IF;
  IF a.financial_disposition='reserved' THEN
    settlement := public.settle_message_cost(p_attempt_id,'released');
    IF settlement->>'settled' IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'Verify reply unused reservation release failed';
    END IF;
  END IF;
  UPDATE public.message_send_attempts SET genuine_dispatch_cancelled_at_653=clock_timestamp()
    WHERE id=p_attempt_id;
  RETURN true;
END; $$;
ALTER FUNCTION private.genuine_cancel_dispatch_653(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_cancel_dispatch_653(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_cancel_dispatch_653(uuid,uuid,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_genuine_cancel_dispatch_653(
  p_attempt_id uuid,p_business_id uuid,p_claim uuid
) RETURNS boolean
LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_cancel_dispatch_653(p_attempt_id,p_business_id,p_claim)
$$;
ALTER FUNCTION public.svc_genuine_cancel_dispatch_653(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_cancel_dispatch_653(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_cancel_dispatch_653(uuid,uuid,uuid) TO service_role;

-- A read-only readiness hint for authenticated server routing before any
-- Verify session change. No business data, and every mutation/send still has
-- its separate transactional rollout fence.
CREATE OR REPLACE FUNCTION private.genuine_bot_ready_653() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT COALESCE((SELECT enabled FROM private.genuine_rollout_state_649 WHERE singleton), false)
$$;
ALTER FUNCTION private.genuine_bot_ready_653() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_bot_ready_653() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_bot_ready_653() TO service_role;

CREATE OR REPLACE FUNCTION public.svc_genuine_bot_ready_653() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_bot_ready_653()
$$;
ALTER FUNCTION public.svc_genuine_bot_ready_653() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_bot_ready_653() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_bot_ready_653() TO service_role;

-- Exact M608 authorization body, with just the Verify purpose added to the
-- exempt list. It leaves the existing payment, refund, ordinary reply, warning,
-- trial and settlement paths intact.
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
COMMIT;
