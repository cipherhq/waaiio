-- M643 / #1414: shared voice admission uses the existing ledger and exact selected session.
-- Historical M639 remains unchanged. No unbound voice attempt can create usage or a marker.
BEGIN;
ALTER TABLE public.voice_transcription_attempts ADD COLUMN shared_binding_version bigint
  CHECK (shared_binding_version IS NULL OR (shared_binding_version > 0 AND session_id IS NOT NULL AND session_version IS NOT NULL));
CREATE TABLE private.voice_shared_643_used (used boolean PRIMARY KEY CHECK (used));
ALTER TABLE private.voice_shared_643_used ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.voice_shared_643_used FROM PUBLIC, anon, authenticated, service_role;

-- Reject drift in all three M639 entrypoints before restating their bodies.
DO $$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.reserve_voice_transcription(text,uuid,uuid,uuid,text,boolean)'::regprocedure) IS DISTINCT FROM 'd7177d74921f0e4341d2d4039196b0c8' THEN RAISE EXCEPTION 'M643 requires reviewed M639 reserve_voice_transcription'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.begin_voice_transcription(text,uuid)'::regprocedure) IS DISTINCT FROM '1f15d5241aa733c00ce0014350fd44b8' THEN RAISE EXCEPTION 'M643 requires reviewed M639 begin_voice_transcription'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.settle_voice_transcription(text,uuid,boolean)'::regprocedure) IS DISTINCT FROM '330609f5e33d4b2d924d99c964e7cab1' THEN RAISE EXCEPTION 'M643 requires reviewed M639 settle_voice_transcription'; END IF;
END $$;

-- Only the existing server claim plus M493/M567's exact current binding may authorize shared media.
CREATE FUNCTION private.voice_shared_authority_643(
  p_message_id text, p_claim_token uuid, p_channel_id uuid, p_business_id uuid,
  p_session_id uuid, p_session_version bigint, p_binding_version bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_phone text;
  v_tier text;
  v_metadata jsonb;
  v_trial_ends_at timestamptz;
  v_session public.bot_sessions%ROWTYPE;
  v_conversation jsonb;
BEGIN
  IF p_session_id IS NULL OR p_session_version IS NULL OR p_binding_version IS NULL OR p_binding_version <= 0 THEN
    RETURN jsonb_build_object('reason', 'stale');
  END IF;
  PERFORM 1 FROM public.processed_webhook_events
  WHERE event_id = 'meta-' || p_message_id AND claim_token = p_claim_token
    AND gateway = 'meta_cloud' AND event_type = 'audio' AND status = 'processing' FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'stale'); END IF;
  SELECT sender_phone INTO v_phone FROM public.whatsapp_inbound_receipts
  WHERE channel_id = p_channel_id AND message_id = p_message_id
    AND provider_timestamp > clock_timestamp() - interval '30 days'
    AND provider_timestamp <= clock_timestamp();
  IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'stale'); END IF;

  -- All shared reservation/begin/settlement/dispatch operations first hold M639's
  -- global ledger lock, then the M493 conversation lock (including first binding).
  PERFORM pg_advisory_xact_lock(hashtextextended(v_phone || ':' || p_channel_id::text, 0));
  PERFORM 1 FROM public.whatsapp_channels
  WHERE id = p_channel_id AND business_id IS NULL AND is_active
    AND channel_type = 'shared' AND provider = 'meta_cloud' AND connection_status = 'active' FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'stale'); END IF;
  SELECT subscription_tier::text, metadata, feature_trial_ends_at
  INTO v_tier, v_metadata, v_trial_ends_at FROM public.businesses
  WHERE id = p_business_id AND status = 'active' AND messaging_suspended IS NOT TRUE FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'blocked'); END IF;
  PERFORM 1 FROM public.bot_conversation_bindings
  WHERE whatsapp_number = v_phone AND channel_id = p_channel_id AND business_id = p_business_id
    AND session_id = p_session_id AND version = p_binding_version FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'stale'); END IF;
  SELECT * INTO v_session FROM public.bot_sessions
  WHERE id = p_session_id AND business_id = p_business_id AND whatsapp_number = v_phone
    AND is_active AND expires_at > clock_timestamp() AND version = p_session_version
    AND session_data->>'_inbound_channel_id' = p_channel_id::text FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'stale'); END IF;

  -- Reuse the existing 24-hour pre-connect continuation rule including picker precedence.
  v_conversation := public.get_shared_conversation(v_phone, p_channel_id);
  IF v_conversation->>'business_id' IS DISTINCT FROM p_business_id::text
    OR v_conversation->>'version' IS DISTINCT FROM p_binding_version::text
    OR v_conversation->'session'->>'id' IS DISTINCT FROM p_session_id::text
    OR v_conversation->'session'->>'version' IS DISTINCT FROM p_session_version::text THEN
    RETURN jsonb_build_object('reason', 'stale');
  END IF;
  -- M567 intentionally omits STOP pickers. Neither they nor a pending directory
  -- selection confer authority to disclose a recording to an earlier merchant.
  IF EXISTS (SELECT 1 FROM public.bot_sessions
    WHERE whatsapp_number IN (v_phone, '+' || v_phone) AND business_id IS NULL AND is_active
      AND expires_at > clock_timestamp()
      AND (
        (current_step IN ('select_business_suggestion','greeting','directory_search','directory_results')
         AND session_data->>'_inbound_channel_id' = p_channel_id::text
         AND session_data->>'_conversation_version' = p_binding_version::text)
        OR ((session_data ? '_pending_stop' OR session_data ? '_pending_stop_choice')
          AND COALESCE(
            CASE WHEN jsonb_typeof(session_data->'_pending_stop_channel_id') = 'string'
              THEN NULLIF(session_data->>'_pending_stop_channel_id','') END,
            CASE WHEN jsonb_typeof(session_data->'_pending_stop_choice'->'channelId') = 'string'
              THEN NULLIF(session_data->'_pending_stop_choice'->>'channelId','') END,
            CASE WHEN jsonb_typeof(session_data->'_inbound_channel_id') = 'string'
              THEN NULLIF(session_data->>'_inbound_channel_id','') END,
            p_channel_id::text) = p_channel_id::text)
      )) THEN RETURN jsonb_build_object('reason', 'selection_required'); END IF;
  IF EXISTS (SELECT 1 FROM public.customer_suspensions WHERE phone = v_phone)
      OR EXISTS (SELECT 1 FROM public.blocked_phones WHERE business_id = p_business_id AND phone IN (v_phone, '+' || v_phone))
      OR COALESCE(v_metadata->'blocked_phones' ? v_phone, false)
      OR COALESCE(v_metadata->'blocked_phones' ? ('+' || v_phone), false) THEN
    RETURN jsonb_build_object('reason', 'blocked');
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_settings WHERE key = 'maintenance_mode' AND value = 'true'::jsonb) THEN
    RETURN jsonb_build_object('reason', 'maintenance');
  END IF;

  -- Unlike the UI's bounded picker lookup, inspect all unanswered same-channel
  -- PIN questions. Expiry does not clear a question within its 24-hour window.
  IF v_session.current_step IN ('save_card_pin','verify_card_pin','replace_card_pin')
    OR COALESCE(v_session.session_data->>'_awaiting_card_pin' = 'true', false)
    OR EXISTS (SELECT 1 FROM public.bot_sessions s
      WHERE s.whatsapp_number IN (v_phone, '+' || v_phone) AND s.is_active AND s.business_id IS NOT NULL
        AND (s.current_step IN ('save_card_pin','verify_card_pin','replace_card_pin')
          OR s.session_data->'_awaiting_card_pin' = 'true'::jsonb)
        AND s.updated_at >= clock_timestamp() - interval '24 hours'
        AND (jsonb_typeof(s.session_data->'_inbound_channel_id') IS DISTINCT FROM 'string'
          OR NULLIF(s.session_data->>'_inbound_channel_id','') IS NULL
          OR s.session_data->>'_inbound_channel_id' = p_channel_id::text)
        AND s.session_data->'_pin_set_aside' IS DISTINCT FROM 'true'::jsonb)
    THEN
    RETURN jsonb_build_object('reason', 'pin', 'phone', v_phone, 'session_id', v_session.id, 'session_version', v_session.version);
  END IF;
  IF v_tier NOT IN ('growth','business') OR v_tier IS NULL THEN
    v_tier := CASE WHEN v_trial_ends_at > clock_timestamp() THEN 'business' ELSE 'free' END;
  END IF;
  RETURN jsonb_build_object('reason', 'ok', 'phone', v_phone, 'tier', v_tier,
    'session_id', v_session.id, 'session_version', v_session.version, 'current_step', v_session.current_step);
END $$;
REVOKE ALL ON FUNCTION private.voice_shared_authority_643(text,uuid,uuid,uuid,uuid,bigint,bigint)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.reserve_voice_common_643(
  p_message_id text, p_claim_token uuid, p_channel_id uuid, p_business_id uuid, p_phone text, p_provider_available boolean,
  p_session_id uuid, p_session_version bigint, p_binding_version bigint
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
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
  IF p_binding_version IS NULL THEN
    v_auth := public.voice_dedicated_authority(p_message_id, p_claim_token, p_channel_id, p_business_id);
  ELSE
    v_auth := private.voice_shared_authority_643(p_message_id, p_claim_token, p_channel_id, p_business_id,
      p_session_id, p_session_version, p_binding_version);
  END IF;
  v_reason := v_auth->>'reason';
  IF v_reason NOT IN ('ok', 'pin') THEN RETURN jsonb_build_object('reason', v_reason); END IF;
  IF v_auth->>'phone' IS DISTINCT FROM p_phone THEN RETURN jsonb_build_object('reason', 'stale'); END IF;

  IF p_binding_version IS NOT NULL THEN
    INSERT INTO private.voice_shared_643_used(used) VALUES(true) ON CONFLICT DO NOTHING;
  END IF;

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
    month_key, budget_day, reserved_cost_micro, admission_reason, state, created_at, expires_at, shared_binding_version
  ) VALUES (
    p_message_id, p_business_id, p_channel_id, p_claim_token,
    (v_auth->>'session_id')::uuid, (v_auth->>'session_version')::bigint,
    v_month, v_day, v_cost, v_reason, 'reserved', v_now, v_now + interval '45 seconds', p_binding_version
  );
  RETURN jsonb_build_object('reason', v_reason, 'session_id', v_auth->>'session_id',
    'session_version', v_auth->>'session_version', 'current_step', v_auth->>'current_step');
END $$;
REVOKE ALL ON FUNCTION private.reserve_voice_common_643(text,uuid,uuid,uuid,text,boolean,uuid,bigint,bigint)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.reserve_voice_transcription(
  p_message_id text, p_claim_token uuid, p_channel_id uuid, p_business_id uuid, p_phone text, p_provider_available boolean
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  RETURN private.reserve_voice_common_643(p_message_id,p_claim_token,p_channel_id,p_business_id,p_phone,p_provider_available,NULL,NULL,NULL);
END $$;

CREATE FUNCTION public.reserve_shared_voice_transcription(
  p_message_id text, p_claim_token uuid, p_channel_id uuid, p_business_id uuid, p_phone text, p_provider_available boolean,
  p_session_id uuid, p_session_version bigint, p_binding_version bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_binding_version IS NULL OR p_binding_version <= 0 OR p_session_id IS NULL OR p_session_version IS NULL THEN
    RETURN jsonb_build_object('reason', 'stale');
  END IF;
  RETURN private.reserve_voice_common_643(p_message_id,p_claim_token,p_channel_id,p_business_id,p_phone,p_provider_available,
    p_session_id,p_session_version,p_binding_version);
END $$;
REVOKE ALL ON FUNCTION public.reserve_shared_voice_transcription(text,uuid,uuid,uuid,text,boolean,uuid,bigint,bigint)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reserve_shared_voice_transcription(text,uuid,uuid,uuid,text,boolean,uuid,bigint,bigint) TO service_role;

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
  IF v_attempt.shared_binding_version IS NULL THEN
    v_auth := public.voice_dedicated_authority(p_message_id, p_claim_token, v_attempt.channel_id, v_attempt.business_id);
  ELSE
    v_auth := private.voice_shared_authority_643(p_message_id, p_claim_token, v_attempt.channel_id, v_attempt.business_id,
      v_attempt.session_id, v_attempt.session_version, v_attempt.shared_binding_version);
  END IF;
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
  IF v_attempt.shared_binding_version IS NULL THEN
    v_auth := public.voice_dedicated_authority(p_message_id, p_claim_token, v_attempt.channel_id, v_attempt.business_id);
  ELSE
    v_auth := private.voice_shared_authority_643(p_message_id, p_claim_token, v_attempt.channel_id, v_attempt.business_id,
      v_attempt.session_id, v_attempt.session_version, v_attempt.shared_binding_version);
  END IF;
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

-- The app checks before dispatch and after its own successful session CAS.
-- Binding identity never advances within a voice delivery; session version may
-- advance only to an already-persisted version owned by that same session.
CREATE FUNCTION public.check_shared_voice_dispatch(
  p_message_id text, p_claim_token uuid, p_session_version bigint, p_before_download boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_attempt public.voice_transcription_attempts%ROWTYPE;
  v_auth jsonb;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'This operation requires READ COMMITTED isolation' USING ERRCODE = '25001';
  END IF;
  PERFORM pg_advisory_xact_lock(6391414::bigint);
  SELECT * INTO v_attempt FROM public.voice_transcription_attempts WHERE message_id = p_message_id FOR SHARE;
  IF NOT FOUND OR v_attempt.claim_token IS DISTINCT FROM p_claim_token
    OR v_attempt.shared_binding_version IS NULL OR p_before_download IS NULL
    OR (p_before_download AND (v_attempt.state <> 'reserved' OR p_session_version IS DISTINCT FROM v_attempt.session_version))
    OR (NOT p_before_download AND v_attempt.state NOT IN ('accepted','fallback'))
    OR v_attempt.expires_at <= clock_timestamp()
    OR p_session_version IS NULL OR p_session_version < v_attempt.session_version THEN RETURN false; END IF;
  v_auth := private.voice_shared_authority_643(p_message_id,p_claim_token,v_attempt.channel_id,v_attempt.business_id,
    v_attempt.session_id,p_session_version,v_attempt.shared_binding_version);
  IF v_auth->>'reason' = 'ok' AND v_auth->>'tier' = 'free' THEN
    IF v_attempt.state = 'accepted' OR (p_before_download AND v_auth->>'current_step' NOT IN ('chat_start','chat_handoff')) THEN
      RETURN false;
    END IF;
  END IF;
  RETURN COALESCE(v_auth->>'reason' = 'ok'
    OR (NOT p_before_download AND v_auth->>'reason' = 'pin' AND v_attempt.admission_reason = 'pin'), false);
END $$;
REVOKE ALL ON FUNCTION public.check_shared_voice_dispatch(text,uuid,bigint,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.check_shared_voice_dispatch(text,uuid,bigint,boolean) TO service_role;

-- A shared spoken human-chat request must not use M302 after losing the
-- selection during localization. Hold the same binding and session fences in
-- this transaction and invoke the unchanged M302 mutation only after revalidation.
CREATE FUNCTION public.escalate_shared_voice(
  p_message_id text, p_claim_token uuid, p_session_id uuid, p_session_version bigint,
  p_business_id uuid, p_customer_phone text, p_customer_name text, p_session_data jsonb, p_current_step text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_attempt public.voice_transcription_attempts%ROWTYPE;
  v_session public.bot_sessions%ROWTYPE;
  v_result jsonb;
BEGIN
  IF NOT public.check_shared_voice_dispatch(p_message_id,p_claim_token,p_session_version,false) THEN
    RETURN jsonb_build_object('success',false,'reason','stale_voice');
  END IF;
  SELECT * INTO v_attempt FROM public.voice_transcription_attempts WHERE message_id = p_message_id FOR SHARE;
  IF NOT FOUND OR v_attempt.state <> 'accepted' OR v_attempt.session_id IS DISTINCT FROM p_session_id
    OR v_attempt.business_id IS DISTINCT FROM p_business_id OR p_session_data->>'_inbound_channel_id' IS DISTINCT FROM v_attempt.channel_id::text THEN
    RETURN jsonb_build_object('success',false,'reason','stale_voice');
  END IF;
  SELECT * INTO v_session FROM public.bot_sessions WHERE id = p_session_id FOR UPDATE;
  IF NOT FOUND OR v_session.version IS DISTINCT FROM p_session_version
    OR v_session.current_step IS DISTINCT FROM p_current_step OR v_session.whatsapp_number IS DISTINCT FROM p_customer_phone THEN
    RETURN jsonb_build_object('success',false,'reason','stale_voice');
  END IF;
  v_result := public.atomic_escalate_to_human(p_session_id,p_business_id,p_customer_phone,p_customer_name,p_session_data,p_current_step);
  IF v_result->>'success' = 'true' THEN
    RETURN v_result || jsonb_build_object('session_version',(SELECT version FROM public.bot_sessions WHERE id = p_session_id));
  END IF;
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.escalate_shared_voice(text,uuid,uuid,bigint,uuid,text,text,jsonb,text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.escalate_shared_voice(text,uuid,uuid,bigint,uuid,text,text,jsonb,text) TO service_role;

DO $$
DECLARE f regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.reserve_voice_transcription(text,uuid,uuid,uuid,text,boolean)'::regprocedure,
    'public.begin_voice_transcription(text,uuid)'::regprocedure,
    'public.settle_voice_transcription(text,uuid,boolean)'::regprocedure,
    'public.reserve_shared_voice_transcription(text,uuid,uuid,uuid,text,boolean,uuid,bigint,bigint)'::regprocedure,
    'public.check_shared_voice_dispatch(text,uuid,bigint,boolean)'::regprocedure,
    'public.escalate_shared_voice(text,uuid,uuid,bigint,uuid,text,text,jsonb,text)'::regprocedure
  ] LOOP
    IF NOT has_function_privilege('service_role', f,'EXECUTE') OR has_function_privilege('anon',f,'EXECUTE')
      OR has_function_privilege('authenticated',f,'EXECUTE')
      OR NOT (SELECT prosecdef AND proconfig = ARRAY['search_path=""'] FROM pg_proc WHERE oid = f) THEN
      RAISE EXCEPTION 'M643 invalid RPC attributes';
    END IF;
  END LOOP;
  IF has_table_privilege('service_role','private.voice_shared_643_used','SELECT')
    OR has_table_privilege('service_role','private.voice_shared_643_used','INSERT')
    OR has_function_privilege('service_role','private.voice_shared_authority_643(text,uuid,uuid,uuid,uuid,bigint,bigint)','EXECUTE')
    OR has_function_privilege('service_role','private.reserve_voice_common_643(text,uuid,uuid,uuid,text,boolean,uuid,bigint,bigint)','EXECUTE') THEN
    RAISE EXCEPTION 'M643 private authority grants';
  END IF;
END $$;
COMMIT;
