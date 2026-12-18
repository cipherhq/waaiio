-- M639 / #1414: dedicated voice admission, budget and usage acceptance.
-- Existing ai_usage.voice_transcription_count remains the merchant quota.
-- Each Meta message can admit at most one provider call and one accepted transcript.
BEGIN;

CREATE TABLE IF NOT EXISTS public.voice_transcription_attempts (
  message_id text PRIMARY KEY CHECK (length(message_id) BETWEEN 1 AND 512),
  business_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  claim_token uuid NOT NULL,
  session_id uuid,
  session_version bigint,
  month_key text NOT NULL,
  budget_day date NOT NULL,
  reserved_cost_micro integer NOT NULL CHECK (reserved_cost_micro IN (0, 4500)),
  admission_reason text NOT NULL CHECK (admission_reason IN ('ok', 'pin', 'free', 'rate_limit', 'budget', 'busy', 'merchant_limit', 'unavailable')),
  state text NOT NULL CHECK (state IN ('reserved', 'dispatched', 'accepted', 'fallback', 'failed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  CHECK ((session_id IS NULL) = (session_version IS NULL))
);
CREATE INDEX IF NOT EXISTS voice_transcription_attempts_day_idx ON public.voice_transcription_attempts (budget_day);
CREATE INDEX IF NOT EXISTS voice_transcription_attempts_created_idx ON public.voice_transcription_attempts (created_at);
CREATE INDEX IF NOT EXISTS voice_transcription_attempts_month_idx ON public.voice_transcription_attempts (business_id, month_key);
ALTER TABLE public.voice_transcription_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.voice_transcription_attempts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.voice_transcription_attempts TO service_role;

-- Internal authority check. The transport record already owns the sender data;
-- the voice ledger stores no phone number, audio, or transcript.
CREATE OR REPLACE FUNCTION public.voice_dedicated_authority(
  p_message_id text, p_claim_token uuid, p_channel_id uuid, p_business_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_phone text;
  v_tier text;
  v_metadata jsonb;
  v_trial_ends_at timestamptz;
  v_session public.bot_sessions%ROWTYPE;
BEGIN
  PERFORM 1 FROM public.processed_webhook_events
  WHERE event_id = 'meta-' || p_message_id AND claim_token = p_claim_token
    AND gateway = 'meta_cloud' AND event_type = 'audio' AND status = 'processing'
  FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'stale'); END IF;

  SELECT sender_phone INTO v_phone FROM public.whatsapp_inbound_receipts
  WHERE channel_id = p_channel_id AND message_id = p_message_id
    AND provider_timestamp > clock_timestamp() - interval '30 days'
    AND provider_timestamp <= clock_timestamp();
  IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'stale'); END IF;

  PERFORM 1 FROM public.whatsapp_channels
  WHERE id = p_channel_id AND business_id = p_business_id AND is_active
    AND channel_type = 'dedicated' AND provider = 'meta_cloud'
  FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'stale'); END IF;

  SELECT subscription_tier::text, metadata, feature_trial_ends_at
  INTO v_tier, v_metadata, v_trial_ends_at
  FROM public.businesses
  WHERE id = p_business_id AND status = 'active' AND messaging_suspended IS NOT TRUE
  FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('reason', 'blocked'); END IF;

  IF EXISTS (SELECT 1 FROM public.customer_suspensions WHERE phone = v_phone)
      OR EXISTS (SELECT 1 FROM public.blocked_phones WHERE business_id = p_business_id AND phone IN (v_phone, '+' || v_phone))
      OR COALESCE(v_metadata->'blocked_phones' ? v_phone, false)
      OR COALESCE(v_metadata->'blocked_phones' ? ('+' || v_phone), false) THEN
    RETURN jsonb_build_object('reason', 'blocked');
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_settings WHERE key = 'maintenance_mode' AND value = 'true'::jsonb) THEN
    RETURN jsonb_build_object('reason', 'maintenance');
  END IF;

  SELECT * INTO v_session FROM public.bot_sessions
  WHERE business_id = p_business_id AND whatsapp_number = v_phone
    AND is_active AND expires_at > clock_timestamp()
  ORDER BY created_at DESC LIMIT 1 FOR SHARE;
  IF COALESCE(v_session.session_data->>'_inbound_channel_id', '') NOT IN ('', p_channel_id::text) THEN
    RETURN jsonb_build_object('reason', 'stale');
  END IF;
  IF v_session.current_step IN ('save_card_pin', 'verify_card_pin', 'replace_card_pin')
      OR COALESCE(v_session.session_data->>'_awaiting_card_pin' = 'true', false) THEN
    RETURN jsonb_build_object('reason', 'pin', 'phone', v_phone, 'session_id', v_session.id, 'session_version', v_session.version);
  END IF;
  IF v_tier NOT IN ('growth', 'business') OR v_tier IS NULL THEN
    v_tier := CASE WHEN v_trial_ends_at > clock_timestamp() THEN 'business' ELSE 'free' END;
  END IF;
  RETURN jsonb_build_object('reason', 'ok', 'phone', v_phone, 'tier', v_tier,
    'session_id', v_session.id, 'session_version', v_session.version, 'current_step', v_session.current_step);
END $$;
REVOKE ALL ON FUNCTION public.voice_dedicated_authority(text,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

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
REVOKE ALL ON FUNCTION public.reserve_voice_transcription(text,uuid,uuid,uuid,text,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reserve_voice_transcription(text,uuid,uuid,uuid,text,boolean) TO service_role;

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
REVOKE ALL ON FUNCTION public.begin_voice_transcription(text,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.begin_voice_transcription(text,uuid) TO service_role;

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
REVOKE ALL ON FUNCTION public.settle_voice_transcription(text,uuid,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.settle_voice_transcription(text,uuid,boolean) TO service_role;

-- Durable cleanup work survives storage or process failure. Audio attachments
-- expire after two years of conversation inactivity; only dedicated inbound
-- orphan objects are collected early (their paths are created by the handler).
CREATE TABLE IF NOT EXISTS public.voice_audio_cleanup (
  path text PRIMARY KEY,
  business_id uuid NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.voice_audio_cleanup ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS chat_messages_voice_media_idx ON public.chat_messages (media_url) WHERE media_type = 'audio' AND media_url IS NOT NULL;
REVOKE ALL ON public.voice_audio_cleanup FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.voice_audio_cleanup TO service_role;

CREATE OR REPLACE FUNCTION public.claim_voice_audio_cleanup(p_limit integer DEFAULT 200)
RETURNS TABLE(path text, business_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_limit integer := LEAST(200, GREATEST(1, COALESCE(p_limit, 200)));
  v_now timestamptz := clock_timestamp();
  v_uuid_pattern text := '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
BEGIN
  PERFORM pg_advisory_xact_lock(6391415::bigint);
  DELETE FROM public.voice_transcription_attempts WHERE created_at < v_now - interval '30 days';
  -- No new conversation resets audio that had already expired at the time of
  -- this retention decision. Clear the expired link and queue object removal
  -- together; retry Storage independently without losing the cleanup work.
  WITH expired AS (
    SELECT DISTINCT m.media_url AS candidate, m.business_id AS shop
    FROM public.chat_messages m
    WHERE m.media_type = 'audio' AND m.created_at < v_now - interval '2 years'
      AND m.media_url ~ ('^' || m.business_id::text || '/chat-audio/(voice-inbound-)?' || v_uuid_pattern || '\.(ogg|webm|m4a|mp3|aac|amr)$')
      AND NOT EXISTS (
        SELECT 1 FROM public.chat_messages ref
        WHERE ref.media_url = m.media_url AND (
          ref.business_id <> m.business_id OR ref.media_type IS DISTINCT FROM 'audio'
          OR EXISTS (SELECT 1 FROM public.chat_messages recent
            WHERE recent.business_id = ref.business_id AND recent.customer_phone = ref.customer_phone
              AND recent.created_at >= v_now - interval '2 years')
          OR EXISTS (SELECT 1 FROM public.chat_conversations c
            WHERE c.business_id = ref.business_id AND c.customer_phone = ref.customer_phone
              AND c.last_message_at >= v_now - interval '2 years')
        )
      )
    ORDER BY candidate LIMIT v_limit
  ), queued AS (
    INSERT INTO public.voice_audio_cleanup AS work(path, business_id)
    SELECT candidate, shop FROM expired
    ON CONFLICT ON CONSTRAINT voice_audio_cleanup_pkey DO NOTHING
    RETURNING work.path, work.business_id
  )
  UPDATE public.chat_messages m SET media_url = NULL, media_type = NULL
  FROM queued q WHERE m.business_id = q.business_id AND m.media_url = q.path AND m.media_type = 'audio';

  INSERT INTO public.voice_audio_cleanup(path, business_id)
  SELECT o.name, split_part(o.name,'/',1)::uuid
  FROM storage.objects o
  WHERE o.bucket_id = 'private-uploads'
    AND o.name ~ ('^' || v_uuid_pattern || '/chat-audio/voice-inbound-' || v_uuid_pattern || '\.(ogg|webm|m4a|mp3|aac|amr)$')
    AND greatest(o.created_at, o.updated_at) < v_now - interval '1 hour'
    AND NOT EXISTS (SELECT 1 FROM public.chat_messages m WHERE m.media_url = o.name)
    AND NOT EXISTS (SELECT 1 FROM public.voice_audio_cleanup q WHERE q.path = o.name)
  ORDER BY o.created_at LIMIT v_limit
  ON CONFLICT ON CONSTRAINT voice_audio_cleanup_pkey DO NOTHING;

  RETURN QUERY SELECT q.path, q.business_id FROM public.voice_audio_cleanup q ORDER BY q.queued_at, q.path LIMIT v_limit;
END $$;
REVOKE ALL ON FUNCTION public.claim_voice_audio_cleanup(integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_voice_audio_cleanup(integer) TO service_role;

CREATE OR REPLACE FUNCTION public.complete_voice_audio_cleanup(p_paths text[])
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_deleted integer;
BEGIN
  DELETE FROM public.voice_audio_cleanup WHERE path = ANY(p_paths);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;
REVOKE ALL ON FUNCTION public.complete_voice_audio_cleanup(text[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.complete_voice_audio_cleanup(text[]) TO service_role;

DO $$
DECLARE f regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.reserve_voice_transcription(text,uuid,uuid,uuid,text,boolean)'::regprocedure,
    'public.begin_voice_transcription(text,uuid)'::regprocedure,
    'public.settle_voice_transcription(text,uuid,boolean)'::regprocedure,
    'public.claim_voice_audio_cleanup(integer)'::regprocedure,
    'public.complete_voice_audio_cleanup(text[])'::regprocedure
  ] LOOP
    IF NOT has_function_privilege('service_role', f, 'EXECUTE') OR has_function_privilege('anon', f, 'EXECUTE')
        OR has_function_privilege('authenticated', f, 'EXECUTE') THEN RAISE EXCEPTION 'M639 invalid RPC grants'; END IF;
  END LOOP;
  IF has_table_privilege('anon','public.voice_transcription_attempts','SELECT')
      OR has_table_privilege('authenticated','public.voice_transcription_attempts','SELECT')
      OR has_table_privilege('service_role','public.voice_transcription_attempts','INSERT') THEN
    RAISE EXCEPTION 'M639 invalid attempt grants';
  END IF;
END $$;
COMMIT;
