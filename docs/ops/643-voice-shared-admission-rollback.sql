-- M643 unused-only rollback. A shared attempt (including fallback) makes this irreversible
-- without a separately reviewed data recovery plan; prior dedicated records remain intact.
BEGIN;
SELECT pg_advisory_xact_lock(6391414::bigint);
LOCK TABLE private.voice_shared_643_used, public.voice_transcription_attempts IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM private.voice_shared_643_used)
    OR EXISTS (SELECT 1 FROM public.voice_transcription_attempts WHERE shared_binding_version IS NOT NULL) THEN
    RAISE EXCEPTION 'M643 rollback requires no historical shared voice use';
  END IF;
END $$;
DROP FUNCTION public.escalate_shared_voice(text,uuid,uuid,bigint,uuid,text,text,jsonb,text);
DROP FUNCTION public.check_shared_voice_dispatch(text,uuid,bigint,boolean);
DROP FUNCTION public.reserve_shared_voice_transcription(text,uuid,uuid,uuid,text,boolean,uuid,bigint,bigint);
CREATE OR REPLACE FUNCTION public.reserve_voice_transcription(
  p_message_id text, p_claim_token uuid, p_channel_id uuid, p_business_id uuid, p_phone text, p_provider_available boolean
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_auth jsonb;
  v_reason text;
  v_now timestamptz;
  v_day date;
  v_month text;
  v_used integer;
  v_pending integer;
  v_count_min integer;
  v_count_hour integer;
  v_budget bigint;
  v_concurrent integer;
  v_cost integer := 0;
BEGIN
  -- One short transaction-wide lock arbitrates the low-volume global budget,
  -- then the existing claim/channel/business/session/month row lock order.
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'This operation requires READ COMMITTED isolation' USING ERRCODE = '25001';
  END IF;
  PERFORM pg_advisory_xact_lock(6391414::bigint);
  v_now := clock_timestamp();
  v_day := (v_now AT TIME ZONE 'UTC')::date;
  v_month := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM');
  IF p_message_id IS NULL OR length(p_message_id) NOT BETWEEN 1 AND 512 OR p_claim_token IS NULL THEN
    RETURN jsonb_build_object('reason', 'stale');
  END IF;
  IF EXISTS (SELECT 1 FROM public.voice_transcription_attempts WHERE message_id = p_message_id) THEN
    RETURN jsonb_build_object('reason', 'duplicate');
  END IF;
  v_auth := public.voice_dedicated_authority(p_message_id, p_claim_token, p_channel_id, p_business_id);
  v_reason := v_auth->>'reason';
  IF v_reason NOT IN ('ok', 'pin') THEN RETURN jsonb_build_object('reason', v_reason); END IF;
  IF v_auth->>'phone' IS DISTINCT FROM p_phone THEN RETURN jsonb_build_object('reason', 'stale'); END IF;

  -- Remove old replay markers only beyond the same inbound freshness window.
  DELETE FROM public.voice_transcription_attempts WHERE created_at < v_now - interval '30 days';

  IF v_reason = 'ok' THEN
    IF v_auth->>'tier' = 'free' THEN
      v_reason := 'free';
    ELSIF p_provider_available IS NOT TRUE THEN
      v_reason := 'unavailable';
    ELSE
      SELECT count(*) FILTER (WHERE a.created_at > v_now - interval '1 minute'), count(*)
      INTO v_count_min, v_count_hour
      FROM public.voice_transcription_attempts a
      JOIN public.whatsapp_inbound_receipts r ON r.channel_id = a.channel_id AND r.message_id = a.message_id
      WHERE r.sender_phone = p_phone AND a.created_at > v_now - interval '1 hour' AND a.reserved_cost_micro > 0;
      SELECT COALESCE(sum(reserved_cost_micro), 0) INTO v_budget
      FROM public.voice_transcription_attempts WHERE budget_day = v_day;
      SELECT count(*) INTO v_concurrent FROM public.voice_transcription_attempts
      WHERE state IN ('reserved', 'dispatched') AND reserved_cost_micro > 0 AND expires_at > v_now;
      IF v_count_min >= 3 OR v_count_hour >= 20 THEN v_reason := 'rate_limit';
      ELSIF v_budget + 4500 > 10000000 THEN v_reason := 'budget';
      ELSIF v_concurrent >= 10 THEN v_reason := 'busy';
      ELSIF v_auth->>'tier' = 'growth' THEN
        INSERT INTO public.ai_usage (business_id, month_key) VALUES (p_business_id, v_month)
        ON CONFLICT (business_id, month_key) DO NOTHING;
        SELECT COALESCE(voice_transcription_count,0) INTO v_used FROM public.ai_usage
        WHERE business_id = p_business_id AND month_key = v_month FOR UPDATE;
        SELECT count(*) INTO v_pending FROM public.voice_transcription_attempts
        WHERE business_id = p_business_id AND month_key = v_month AND reserved_cost_micro > 0
          AND state IN ('reserved', 'dispatched') AND expires_at > v_now;
        IF v_used + v_pending >= 50 THEN v_reason := 'merchant_limit'; END IF;
      END IF;
      IF v_reason = 'ok' THEN v_cost := 4500; END IF;
    END IF;
  END IF;

  INSERT INTO public.voice_transcription_attempts (
    message_id, business_id, channel_id, claim_token, session_id, session_version,
    month_key, budget_day, reserved_cost_micro, admission_reason, state, created_at, expires_at
  ) VALUES (
    p_message_id, p_business_id, p_channel_id, p_claim_token,
    (v_auth->>'session_id')::uuid, (v_auth->>'session_version')::bigint,
    v_month, v_day, v_cost, v_reason, 'reserved', v_now, v_now + interval '45 seconds'
  );
  RETURN jsonb_build_object('reason', v_reason, 'session_id', v_auth->>'session_id',
    'session_version', v_auth->>'session_version', 'current_step', v_auth->>'current_step');
END $$;
CREATE OR REPLACE FUNCTION public.begin_voice_transcription(p_message_id text, p_claim_token uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_attempt public.voice_transcription_attempts%ROWTYPE;
  v_auth jsonb;
  v_used integer;
  v_pending integer;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'This operation requires READ COMMITTED isolation' USING ERRCODE = '25001';
  END IF;
  PERFORM pg_advisory_xact_lock(6391414::bigint);
  SELECT * INTO v_attempt FROM public.voice_transcription_attempts WHERE message_id = p_message_id FOR UPDATE;
  IF NOT FOUND OR v_attempt.claim_token IS DISTINCT FROM p_claim_token OR v_attempt.state <> 'reserved'
      OR v_attempt.reserved_cost_micro = 0 OR v_attempt.expires_at <= clock_timestamp() THEN RETURN false; END IF;
  v_auth := public.voice_dedicated_authority(p_message_id, p_claim_token, v_attempt.channel_id, v_attempt.business_id);
  IF v_auth->>'reason' <> 'ok' OR v_auth->>'tier' = 'free'
      OR (v_auth->>'session_id')::uuid IS DISTINCT FROM v_attempt.session_id
      OR (v_auth->>'session_version')::bigint IS DISTINCT FROM v_attempt.session_version THEN
    UPDATE public.voice_transcription_attempts SET state = 'failed' WHERE message_id = p_message_id;
    RETURN false;
  END IF;
  IF v_auth->>'tier' = 'growth' THEN
    INSERT INTO public.ai_usage (business_id, month_key) VALUES (v_attempt.business_id, v_attempt.month_key)
    ON CONFLICT (business_id, month_key) DO NOTHING;
    SELECT COALESCE(voice_transcription_count,0) INTO v_used FROM public.ai_usage
    WHERE business_id = v_attempt.business_id AND month_key = v_attempt.month_key FOR UPDATE;
    SELECT count(*) INTO v_pending FROM public.voice_transcription_attempts
    WHERE business_id = v_attempt.business_id AND month_key = v_attempt.month_key AND reserved_cost_micro > 0
      AND state IN ('reserved', 'dispatched') AND expires_at > clock_timestamp();
    IF v_used + v_pending > 50 THEN
      UPDATE public.voice_transcription_attempts SET state = 'failed' WHERE message_id = p_message_id;
      RETURN false;
    END IF;
  END IF;
  UPDATE public.voice_transcription_attempts SET state = 'dispatched' WHERE message_id = p_message_id;
  RETURN true;
END $$;
CREATE OR REPLACE FUNCTION public.settle_voice_transcription(p_message_id text, p_claim_token uuid, p_accepted boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_attempt public.voice_transcription_attempts%ROWTYPE;
  v_auth jsonb;
  v_used integer;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'This operation requires READ COMMITTED isolation' USING ERRCODE = '25001';
  END IF;
  PERFORM pg_advisory_xact_lock(6391414::bigint);
  SELECT * INTO v_attempt FROM public.voice_transcription_attempts WHERE message_id = p_message_id FOR UPDATE;
  IF NOT FOUND OR v_attempt.claim_token IS DISTINCT FROM p_claim_token OR v_attempt.expires_at <= clock_timestamp()
      OR v_attempt.state NOT IN ('reserved', 'dispatched') THEN RETURN 'duplicate'; END IF;
  v_auth := public.voice_dedicated_authority(p_message_id, p_claim_token, v_attempt.channel_id, v_attempt.business_id);
  IF v_auth->>'reason' NOT IN ('ok', 'pin')
      OR (v_auth->>'reason' = 'pin' AND v_attempt.admission_reason <> 'pin')
      OR (v_auth->>'session_id')::uuid IS DISTINCT FROM v_attempt.session_id
      OR (v_auth->>'session_version')::bigint IS DISTINCT FROM v_attempt.session_version THEN
    UPDATE public.voice_transcription_attempts SET state = 'failed' WHERE message_id = p_message_id;
    RETURN 'stale';
  END IF;
  IF p_accepted IS TRUE THEN
    IF v_attempt.state <> 'dispatched' OR v_auth->>'reason' <> 'ok' OR v_auth->>'tier' = 'free' THEN
      UPDATE public.voice_transcription_attempts SET state = 'failed' WHERE message_id = p_message_id;
      RETURN 'stale';
    END IF;
    INSERT INTO public.ai_usage (business_id, month_key) VALUES (v_attempt.business_id, v_attempt.month_key)
    ON CONFLICT (business_id, month_key) DO NOTHING;
    SELECT COALESCE(voice_transcription_count,0) INTO v_used FROM public.ai_usage
    WHERE business_id = v_attempt.business_id AND month_key = v_attempt.month_key FOR UPDATE;
    IF v_auth->>'tier' = 'growth' AND v_used >= 50 THEN
      UPDATE public.voice_transcription_attempts SET state = 'fallback' WHERE message_id = p_message_id;
      RETURN 'fallback';
    END IF;
    UPDATE public.ai_usage SET voice_transcription_count = v_used + 1, updated_at = clock_timestamp()
    WHERE business_id = v_attempt.business_id AND month_key = v_attempt.month_key;
    UPDATE public.voice_transcription_attempts SET state = 'accepted' WHERE message_id = p_message_id;
    RETURN 'accepted';
  END IF;
  UPDATE public.voice_transcription_attempts SET state = 'fallback' WHERE message_id = p_message_id;
  RETURN 'fallback';
END $$;
DROP FUNCTION private.reserve_voice_common_643(text,uuid,uuid,uuid,text,boolean,uuid,bigint,bigint);
DROP FUNCTION private.voice_shared_authority_643(text,uuid,uuid,uuid,uuid,bigint,bigint);
ALTER TABLE public.voice_transcription_attempts DROP COLUMN shared_binding_version;
DROP TABLE private.voice_shared_643_used;
COMMIT;
