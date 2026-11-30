-- Staging's promote_channel_candidate (staging ledger 491_shared_recovery_candidate_fence, commit d8cfc6fd1),
-- for tests only. Production has the M391 body. The test compares both with the release lock digests.
ALTER TABLE public.whatsapp_channel_candidates ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
CREATE OR REPLACE FUNCTION public.promote_channel_candidate(
  p_candidate_id UUID,
  p_business_id  UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_biz                    RECORD;
  v_cand                   RECORD;
  v_old_channel_id         UUID := NULL;
  v_old_channel_type       TEXT := NULL;
  v_old_channel_business   UUID := NULL;
  v_old_channel_active     BOOLEAN := NULL;
  v_old_channel_phone      TEXT := NULL;
  v_old_channel_source     TEXT := NULL;
  v_new_channel_id         UUID;
  v_same_phone             BOOLEAN := false;
  v_action                 TEXT;
  v_phone_conflict         JSONB;
BEGIN
  -- 1. Lock business FOR UPDATE
  SELECT id, assigned_channel_id, whatsapp_channel_id, wa_method
  INTO v_biz
  FROM public.businesses
  WHERE id = p_business_id
  FOR UPDATE;

  IF v_biz.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'business_not_found');
  END IF;

  -- 2. Lock candidate FOR UPDATE
  SELECT *
  INTO v_cand
  FROM public.whatsapp_channel_candidates
  WHERE id = p_candidate_id
    AND business_id = p_business_id
  FOR UPDATE;

  IF v_cand.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'candidate_not_found');
  END IF;

  IF v_cand.cancelled_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'candidate_cancelled');
  END IF;

  IF v_cand.status <> 'ready' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'candidate_not_ready',
      'status', v_cand.status);
  END IF;

  -- 3. CAS check: NULL-safe comparison
  IF v_biz.assigned_channel_id IS DISTINCT FROM v_cand.expected_assigned_channel_id THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'cas_conflict',
      'field', 'assigned_channel_id');
  END IF;
  IF v_biz.whatsapp_channel_id IS DISTINCT FROM v_cand.expected_whatsapp_channel_id THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'cas_conflict',
      'field', 'whatsapp_channel_id');
  END IF;
  IF v_biz.wa_method IS DISTINCT FROM v_cand.expected_wa_method THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'cas_conflict',
      'field', 'wa_method');
  END IF;

  -- 4. If replacing an existing dedicated channel, lock and validate
  IF v_cand.replacing_dedicated_channel_id IS NOT NULL THEN
    SELECT id, channel_type, business_id, is_active, phone_number, connection_method
    INTO v_old_channel_id, v_old_channel_type, v_old_channel_business,
         v_old_channel_active, v_old_channel_phone, v_old_channel_source
    FROM public.whatsapp_channels
    WHERE id = v_cand.replacing_dedicated_channel_id
    FOR UPDATE;

    IF v_old_channel_id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'old_channel_not_found');
    END IF;
    IF v_old_channel_type <> 'dedicated' THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'old_channel_not_dedicated');
    END IF;
    IF v_old_channel_business <> p_business_id THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'old_channel_wrong_business');
    END IF;
    IF NOT v_old_channel_active THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'old_channel_not_active');
    END IF;

    -- Same-phone check
    IF v_old_channel_phone IS NOT NULL
       AND v_cand.phone_number_normalized IS NOT NULL
       AND regexp_replace(v_old_channel_phone, '[^0-9]', '', 'g') = v_cand.phone_number_normalized THEN
      v_same_phone := true;
    END IF;
  END IF;

  -- 5. Verify candidate phone is not owned by another active channel/business
  IF v_cand.phone_number_normalized IS NOT NULL AND NOT v_same_phone THEN
    v_phone_conflict := public.check_phone_conflict(
      v_cand.phone_number_normalized, p_business_id, v_cand.connection_source
    );
    IF (v_phone_conflict ->> 'conflict')::boolean THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'phone_conflict',
        'detail', v_phone_conflict ->> 'reason');
    END IF;
  END IF;

  -- 6. Perform the swap
  IF v_same_phone AND v_old_channel_id IS NOT NULL THEN
    -- K1: final DB-authoritative source check for same-phone reconnect
    IF v_old_channel_source IS DISTINCT FROM v_cand.connection_source THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'source_conflict');
    END IF;
    -- Same phone + same source reconnect: update existing live row in-place
    UPDATE public.whatsapp_channels SET
      phone_number_id    = v_cand.phone_number_id,
      waba_id            = v_cand.waba_id,
      meta_access_token  = v_cand.meta_access_token,
      meta_token_expires_at = v_cand.meta_token_expires_at,
      display_name       = COALESCE(v_cand.display_name, display_name),
      connection_method  = v_cand.connection_source,
      connection_status  = 'active',
      is_active          = true,
      updated_at         = NOW()
    WHERE id = v_old_channel_id;

    v_new_channel_id := v_old_channel_id;
    v_action := 'same_phone_update';

  ELSIF v_old_channel_id IS NOT NULL THEN
    -- Different phone: deactivate old, insert new
    UPDATE public.whatsapp_channels SET
      is_active          = false,
      connection_status  = 'disconnected',
      metadata           = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
        'replaced_by_candidate', v_cand.id::text,
        'replaced_at', NOW()::text
      ),
      updated_at         = NOW()
    WHERE id = v_old_channel_id;

    INSERT INTO public.whatsapp_channels (
      business_id, provider, channel_type, phone_number, phone_number_id,
      waba_id, meta_access_token, meta_token_expires_at, display_name,
      country_code, connection_method, connection_status, is_active
    ) VALUES (
      p_business_id, v_cand.provider, 'dedicated', v_cand.phone_number,
      v_cand.phone_number_id, v_cand.waba_id, v_cand.meta_access_token,
      v_cand.meta_token_expires_at, v_cand.display_name,
      v_cand.country_code, v_cand.connection_source, 'active', true
    )
    RETURNING id INTO v_new_channel_id;

    v_action := 'replace';

  ELSE
    -- First connection from shared
    INSERT INTO public.whatsapp_channels (
      business_id, provider, channel_type, phone_number, phone_number_id,
      waba_id, meta_access_token, meta_token_expires_at, display_name,
      country_code, connection_method, connection_status, is_active
    ) VALUES (
      p_business_id, v_cand.provider, 'dedicated', v_cand.phone_number,
      v_cand.phone_number_id, v_cand.waba_id, v_cand.meta_access_token,
      v_cand.meta_token_expires_at, v_cand.display_name,
      v_cand.country_code, v_cand.connection_source, 'active', true
    )
    RETURNING id INTO v_new_channel_id;

    v_action := 'first_connect';
  END IF;

  -- 7. Update business pointers
  UPDATE public.businesses SET
    assigned_channel_id  = v_new_channel_id,
    whatsapp_channel_id  = v_new_channel_id,
    wa_method            = v_cand.business_wa_method,
    updated_at           = NOW()
  WHERE id = p_business_id;

  -- 8. Persist encrypted registration PIN
  IF v_cand.encrypted_registration_pin IS NOT NULL THEN
    INSERT INTO public.whatsapp_channel_secrets (
      channel_id, encrypted_registration_pin, updated_at
    ) VALUES (
      v_new_channel_id, v_cand.encrypted_registration_pin, NOW()
    )
    ON CONFLICT (channel_id) DO UPDATE SET
      encrypted_registration_pin = EXCLUDED.encrypted_registration_pin,
      updated_at = NOW();
  END IF;

  -- 9. Delete promoted candidate
  DELETE FROM public.whatsapp_channel_candidates WHERE id = p_candidate_id;

  RETURN jsonb_build_object(
    'ok', true,
    'channel_id', v_new_channel_id,
    'action', v_action,
    'replaced_channel_id', v_old_channel_id
  );
END;
$$;
REVOKE ALL ON FUNCTION public.promote_channel_candidate(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.promote_channel_candidate(UUID, UUID) TO service_role;
