-- Customer-initiated secure pickup uses the original signed provider receipt once.
-- Merchant issue/verify/finalize RPCs and their security contracts are unchanged.
BEGIN;

ALTER TABLE public.whatsapp_inbound_receipts
  ADD COLUMN promo_pickup_claimed_at timestamptz,
  ADD COLUMN promo_pickup_verification_id uuid,
  ADD CONSTRAINT inbound_receipt_pickup_claim_675 CHECK (
    promo_pickup_verification_id IS NULL OR promo_pickup_claimed_at IS NOT NULL
  );

CREATE FUNCTION private.guard_pickup_receipt_insert_675() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF NEW.promo_pickup_claimed_at IS NOT NULL OR NEW.promo_pickup_verification_id IS NOT NULL THEN
    RAISE EXCEPTION 'pickup receipt marker requires scoped issuance' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.guard_pickup_receipt_insert_675() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER guard_pickup_receipt_insert_675 BEFORE INSERT ON public.whatsapp_inbound_receipts
FOR EACH ROW EXECUTE FUNCTION private.guard_pickup_receipt_insert_675();

CREATE FUNCTION public.issue_customer_promo_pickup(
  p_business_id uuid, p_redemption_id uuid, p_campaign_id uuid, p_claim_reference text,
  p_stored_phone text, p_sender_phone text, p_session_id uuid, p_session_version bigint,
  p_channel_id uuid, p_phone_number_id text, p_waba_id text, p_command text,
  p_message_id text, p_provider_timestamp timestamptz, p_claim_token uuid,
  p_binding_version bigint, p_token_hmac text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_business public.businesses%ROWTYPE;
  v_channel public.whatsapp_channels%ROWTYPE;
  v_session public.bot_sessions%ROWTYPE;
  v_receipt public.whatsapp_inbound_receipts%ROWTYPE;
  v_event public.processed_webhook_events%ROWTYPE;
  v_redemption public.promo_redemptions%ROWTYPE;
  v_verification public.promo_pickup_verifications%ROWTYPE;
  v_context jsonb;
  v_result jsonb;
  v_id uuid;
  v_now timestamptz;
  v_unavailable constant jsonb := '{"success":false,"reason":"unavailable"}'::jsonb;
BEGIN
  IF p_business_id IS NULL OR p_redemption_id IS NULL OR p_campaign_id IS NULL OR p_session_id IS NULL
    OR p_channel_id IS NULL OR p_claim_token IS NULL OR p_session_version IS NULL OR p_session_version < 0
    OR p_sender_phone IS NULL OR p_sender_phone !~ '^[1-9][0-9]{6,14}$'
    OR p_stored_phone IS NULL OR p_stored_phone !~ '^\+?[1-9][0-9]{6,14}$'
    OR pg_catalog.ltrim(p_stored_phone, '+') IS DISTINCT FROM p_sender_phone
    OR p_claim_reference IS NULL OR p_claim_reference !~ '^WAA-([0-9A-F]{6}|[0-9A-F]{4}(-[0-9A-F]{4}){3})$'
    OR pg_catalog.upper(pg_catalog.btrim(p_command)) IS DISTINCT FROM 'PICKUP ' || p_claim_reference
    OR p_phone_number_id IS NULL OR p_phone_number_id !~ '^[1-9][0-9]{0,63}$'
    OR p_waba_id IS NULL OR p_waba_id !~ '^[1-9][0-9]{0,63}$'
    OR p_message_id IS NULL OR pg_catalog.length(p_message_id) NOT BETWEEN 7 AND 512 OR p_message_id !~ '^wamid\..+'
    OR p_provider_timestamp IS NULL
    OR p_token_hmac IS NULL OR p_token_hmac !~ '^[a-f0-9]{64}$'
  THEN RETURN v_unavailable; END IF;

  -- Shared caller must serialize with the canonical M493 selector before any
  -- other locks. Dedicated callers have no shared binding version.
  IF p_binding_version IS NOT NULL THEN
    IF p_binding_version <= 0 THEN RETURN v_unavailable; END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_sender_phone || ':' || p_channel_id::text, 0));
  END IF;
  SELECT * INTO v_event FROM public.processed_webhook_events WHERE event_id='meta-' || p_message_id FOR SHARE;
  IF NOT FOUND OR v_event.gateway IS DISTINCT FROM 'meta_cloud' OR v_event.event_type IS DISTINCT FROM 'text'
    OR v_event.status IS DISTINCT FROM 'processing' OR v_event.attempts IS DISTINCT FROM 1
    OR v_event.claim_token IS DISTINCT FROM p_claim_token THEN RETURN v_unavailable; END IF;
  SELECT * INTO v_business FROM public.businesses WHERE id=p_business_id FOR SHARE;
  IF NOT FOUND OR v_business.status::text IS DISTINCT FROM 'active'
    OR v_business.messaging_suspended IS DISTINCT FROM false THEN RETURN v_unavailable; END IF;
  SELECT * INTO v_channel FROM public.whatsapp_channels WHERE id=p_channel_id FOR SHARE;
  IF NOT FOUND OR v_channel.provider IS DISTINCT FROM 'meta_cloud' OR v_channel.is_active IS DISTINCT FROM true
    OR v_channel.connection_status IS DISTINCT FROM 'active' OR v_channel.phone_number_id IS DISTINCT FROM p_phone_number_id
    OR v_channel.waba_id IS DISTINCT FROM p_waba_id THEN RETURN v_unavailable; END IF;
  IF p_binding_version IS NOT NULL THEN
    IF v_channel.channel_type IS DISTINCT FROM 'shared' OR v_business.wa_method IS DISTINCT FROM 'shared'
      OR v_business.assigned_channel_id IS DISTINCT FROM p_channel_id THEN RETURN v_unavailable; END IF;
    PERFORM 1 FROM public.bot_conversation_bindings WHERE whatsapp_number=p_sender_phone AND channel_id=p_channel_id
      AND business_id=p_business_id AND session_id=p_session_id AND version=p_binding_version FOR SHARE;
    IF NOT FOUND THEN RETURN v_unavailable; END IF;
  ELSE
    IF v_channel.channel_type IS DISTINCT FROM 'dedicated' OR v_channel.business_id IS DISTINCT FROM p_business_id
      OR coalesce(v_business.assigned_channel_id,v_business.whatsapp_channel_id) IS DISTINCT FROM p_channel_id THEN RETURN v_unavailable; END IF;
  END IF;
  SELECT * INTO v_session FROM public.bot_sessions WHERE id=p_session_id AND business_id=p_business_id
    AND whatsapp_number=p_sender_phone AND version=p_session_version AND is_active FOR SHARE;
  IF NOT FOUND OR v_session.session_data->>'_inbound_channel_id' IS DISTINCT FROM p_channel_id::text
    OR coalesce(v_session.session_data->>'biz_resolution','') NOT IN ('pre_resolved','dedicated_number')
    OR v_session.session_data ? '_pending_stop' OR v_session.session_data ? '_pending_stop_choice'
    THEN RETURN v_unavailable; END IF;
  -- A pending STOP choice takes priority even though M493's ordinary shop
  -- selector deliberately skips that special tenantless session.
  IF EXISTS(SELECT 1 FROM public.bot_sessions s WHERE s.whatsapp_number=p_sender_phone AND s.business_id IS NULL
    AND s.is_active AND s.expires_at > pg_catalog.clock_timestamp()
    AND s.session_data->>'_inbound_channel_id'=p_channel_id::text
    AND (s.session_data ? '_pending_stop' OR s.session_data ? '_pending_stop_choice')) THEN RETURN v_unavailable; END IF;
  SELECT * INTO v_receipt FROM public.whatsapp_inbound_receipts WHERE channel_id=p_channel_id AND message_id=p_message_id FOR UPDATE;
  IF NOT FOUND OR v_receipt.sender_phone IS DISTINCT FROM p_sender_phone
    OR v_receipt.provider_timestamp IS DISTINCT FROM p_provider_timestamp THEN RETURN v_unavailable; END IF;
  IF v_receipt.promo_pickup_claimed_at IS NOT NULL THEN RETURN '{"success":false,"reason":"replayed"}'::jsonb; END IF;

  PERFORM 1 FROM public.promo_campaigns WHERE id=p_campaign_id AND business_id=p_business_id FOR SHARE;
  IF NOT FOUND THEN RETURN v_unavailable; END IF;
  SELECT * INTO v_redemption FROM public.promo_redemptions WHERE id=p_redemption_id AND business_id=p_business_id FOR UPDATE;
  IF NOT FOUND OR v_redemption.campaign_id IS DISTINCT FROM p_campaign_id
    OR v_redemption.claim_reference IS DISTINCT FROM p_claim_reference OR v_redemption.phone_e164 IS DISTINCT FROM p_stored_phone
    OR v_redemption.outcome::text IS DISTINCT FROM 'winner' OR v_redemption.verification_mode::text IS DISTINCT FROM 'secure_pickup'
    OR v_redemption.fulfillment_status::text IN ('fulfilled','rejected','cancelled')
    OR v_redemption.verification_status::text NOT IN ('phone_verified','locked') THEN RETURN v_unavailable; END IF;
  -- Match M331's canonical redemption -> active verification lock order before
  -- measuring request freshness, including a wait on the previous attempt.
  PERFORM 1 FROM public.promo_pickup_verifications WHERE redemption_id=p_redemption_id AND used_at IS NULL FOR UPDATE;
  v_context := CASE WHEN p_binding_version IS NULL THEN public.get_bot_context(p_sender_phone,p_business_id)
    ELSE public.get_shared_conversation(p_sender_phone,p_channel_id) END;
  IF v_context->'session'->>'id' IS DISTINCT FROM p_session_id::text
    OR v_context->'session'->>'version' IS DISTINCT FROM p_session_version::text
    OR (p_binding_version IS NOT NULL AND (v_context->>'business_id' IS DISTINCT FROM p_business_id::text
      OR v_context->>'version' IS DISTINCT FROM p_binding_version::text)) THEN RETURN v_unavailable; END IF;
  v_now := pg_catalog.clock_timestamp();
  IF v_session.expires_at <= v_now OR v_receipt.provider_timestamp > v_now
    OR v_receipt.provider_timestamp <= v_now - interval '24 hours'
    OR v_event.first_received_at IS NULL OR v_event.last_attempted_at IS NULL
    OR v_event.first_received_at > v_now OR v_event.last_attempted_at > v_now
    OR v_event.last_attempted_at <= v_now - interval '90 seconds'
    OR EXISTS(SELECT 1 FROM public.bot_sessions s WHERE s.whatsapp_number=p_sender_phone AND s.business_id IS NULL
      AND s.is_active AND s.expires_at > v_now AND s.session_data->>'_inbound_channel_id'=p_channel_id::text
      AND (s.session_data ? '_pending_stop' OR s.session_data ? '_pending_stop_choice')) THEN RETURN v_unavailable; END IF;

  UPDATE public.whatsapp_inbound_receipts SET promo_pickup_claimed_at=v_now
    WHERE channel_id=p_channel_id AND message_id=p_message_id AND promo_pickup_claimed_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'pickup receipt claim lost'; END IF;
  v_result := public.issue_promo_pickup(p_business_id,p_redemption_id,p_token_hmac,v_now + interval '10 minutes');
  IF v_result->>'success' IS DISTINCT FROM 'true' THEN
    IF v_result->>'reason' IN ('cooldown','send_window_exhausted') THEN RETURN v_result; END IF;
    RAISE EXCEPTION 'unexpected pickup issuance result';
  END IF;
  v_id := (v_result->>'verification_id')::uuid;
  SELECT * INTO v_verification FROM public.promo_pickup_verifications WHERE id=v_id AND redemption_id=p_redemption_id
    AND business_id=p_business_id AND phone_e164=p_stored_phone AND token_hmac=p_token_hmac
    AND used_at IS NULL AND invalidated_at IS NULL AND delivery_status='pending';
  IF NOT FOUND OR v_result->>'phone_e164' IS DISTINCT FROM p_stored_phone
    OR v_verification.expires_at <= pg_catalog.clock_timestamp() THEN RAISE EXCEPTION 'pickup issuance proof mismatch'; END IF;
  UPDATE public.whatsapp_inbound_receipts SET promo_pickup_verification_id=v_id
    WHERE channel_id=p_channel_id AND message_id=p_message_id AND promo_pickup_claimed_at=v_now AND promo_pickup_verification_id IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'pickup receipt outcome lost'; END IF;
  RETURN pg_catalog.jsonb_build_object('success',true,'verification_id',v_id,'expires_at',v_verification.expires_at);
END;
$$;
REVOKE ALL ON FUNCTION public.issue_customer_promo_pickup(uuid,uuid,uuid,text,text,text,uuid,bigint,uuid,text,text,text,text,timestamptz,uuid,bigint,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.issue_customer_promo_pickup(uuid,uuid,uuid,text,text,text,uuid,bigint,uuid,text,text,text,text,timestamptz,uuid,bigint,text) TO service_role;

CREATE FUNCTION public.finalize_customer_promo_pickup(
  p_business_id uuid,p_redemption_id uuid,p_campaign_id uuid,p_claim_reference text,p_stored_phone text,
  p_sender_phone text,p_verification_id uuid,p_token_hmac text,p_channel_id uuid,p_phone_number_id text,
  p_waba_id text,p_message_id text,p_attempt_id uuid,p_wamid text,p_outcome text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_redemption public.promo_redemptions%ROWTYPE;
  v_verification public.promo_pickup_verifications%ROWTYPE;
  v_attempt public.message_send_attempts%ROWTYPE;
  v_result jsonb;
  v_unavailable constant jsonb := '{"success":false,"reason":"unavailable"}'::jsonb;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('sent','failed') OR p_business_id IS NULL OR p_redemption_id IS NULL
    OR p_campaign_id IS NULL OR p_verification_id IS NULL OR p_channel_id IS NULL OR p_message_id IS NULL
    OR p_stored_phone IS NULL OR p_sender_phone IS NULL OR pg_catalog.ltrim(p_stored_phone,'+') IS DISTINCT FROM p_sender_phone
    OR p_sender_phone !~ '^[1-9][0-9]{6,14}$' OR p_claim_reference IS NULL OR p_token_hmac IS NULL
    OR p_token_hmac !~ '^[a-f0-9]{64}$' OR p_phone_number_id IS NULL OR p_waba_id IS NULL
    OR (p_outcome='sent' AND (p_attempt_id IS NULL OR p_wamid IS NULL OR p_wamid !~ '^wamid\.[^[:space:]]+$'))
    OR (p_outcome='failed' AND p_wamid IS NOT NULL) THEN RETURN v_unavailable; END IF;
  -- Anchor the original account identity, but do not require current assignment
  -- to record a previously accepted, positively correlated provider result.
  PERFORM 1 FROM public.whatsapp_channels WHERE id=p_channel_id AND provider='meta_cloud'
    AND phone_number_id=p_phone_number_id AND waba_id=p_waba_id FOR SHARE;
  IF NOT FOUND THEN RETURN v_unavailable; END IF;
  PERFORM 1 FROM public.whatsapp_inbound_receipts WHERE channel_id=p_channel_id AND message_id=p_message_id
    AND sender_phone=p_sender_phone AND promo_pickup_claimed_at IS NOT NULL AND promo_pickup_verification_id=p_verification_id FOR SHARE;
  IF NOT FOUND THEN RETURN v_unavailable; END IF;
  PERFORM 1 FROM public.promo_campaigns WHERE id=p_campaign_id AND business_id=p_business_id FOR SHARE;
  IF NOT FOUND THEN RETURN v_unavailable; END IF;
  SELECT * INTO v_redemption FROM public.promo_redemptions WHERE id=p_redemption_id AND business_id=p_business_id FOR UPDATE;
  IF NOT FOUND OR v_redemption.campaign_id IS DISTINCT FROM p_campaign_id
    OR v_redemption.claim_reference IS DISTINCT FROM p_claim_reference OR v_redemption.phone_e164 IS DISTINCT FROM p_stored_phone
    OR v_redemption.outcome::text IS DISTINCT FROM 'winner' OR v_redemption.verification_mode::text IS DISTINCT FROM 'secure_pickup'
    OR v_redemption.fulfillment_status::text IN ('fulfilled','rejected','cancelled')
    OR v_redemption.verification_status::text NOT IN ('phone_verified','locked') THEN RETURN v_unavailable; END IF;
  SELECT * INTO v_verification FROM public.promo_pickup_verifications WHERE id=p_verification_id AND business_id=p_business_id
    AND redemption_id=p_redemption_id AND phone_e164=p_stored_phone AND token_hmac=p_token_hmac AND used_at IS NULL
    AND invalidated_at IS NULL AND delivery_status='pending' FOR UPDATE;
  IF NOT FOUND THEN RETURN v_unavailable; END IF;
  IF p_attempt_id IS NOT NULL THEN
    SELECT * INTO v_attempt FROM public.message_send_attempts WHERE id=p_attempt_id AND attempt_scope='business'
      AND business_id=p_business_id AND channel_id=p_channel_id AND phone_number_id=p_phone_number_id
      AND recipient_phone=p_sender_phone AND message_category='service' AND template_name IS NULL
      AND transaction_ref='promo_pickup:' || p_verification_id::text FOR SHARE;
    IF NOT FOUND THEN RETURN v_unavailable; END IF;
    IF p_outcome='sent' THEN
      IF v_attempt.status IS DISTINCT FROM 'accepted' OR v_attempt.meta_accepted_at IS NULL
        OR v_attempt.meta_message_id IS DISTINCT FROM p_wamid
        OR EXISTS(SELECT 1 FROM public.message_send_attempts WHERE meta_message_id=p_wamid AND id<>p_attempt_id)
        THEN RETURN v_unavailable; END IF;
    ELSE
      IF v_attempt.status IS DISTINCT FROM 'failed_send' OR v_attempt.meta_accepted_at IS NOT NULL
        OR v_attempt.meta_message_id IS NOT NULL THEN RETURN v_unavailable; END IF;
    END IF;
  ELSIF EXISTS(SELECT 1 FROM public.message_send_attempts WHERE business_id=p_business_id
    AND transaction_ref='promo_pickup:' || p_verification_id::text) THEN
    -- An existing unknown/unproved attempt cannot be called a definite no-send.
    RETURN v_unavailable;
  END IF;
  IF v_verification.expires_at <= pg_catalog.clock_timestamp() THEN RETURN v_unavailable; END IF;
  v_result := public.finalize_promo_pickup_delivery(p_verification_id,p_outcome,p_wamid);
  IF v_result->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'pickup finalization proof mismatch'; END IF;
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.finalize_customer_promo_pickup(uuid,uuid,uuid,text,text,text,uuid,text,uuid,text,text,text,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.finalize_customer_promo_pickup(uuid,uuid,uuid,text,text,text,uuid,text,uuid,text,text,text,uuid,text,text) TO service_role;

COMMIT;
