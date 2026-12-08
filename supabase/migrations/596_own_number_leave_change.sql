-- M596: own number, leave and change (own-number plan r5 sections 6.1-6.4, 6.6, 6.8; Owner amendment 1; slice S7).
--
-- A shop that connected its own WhatsApp number can leave it (back to Waaiio's shared number) or change to a new
-- one, each with the emailed code of M568. The left number is "retired": it stops being active and gets a record
-- in own_number_retirements (M565). For 30 days it may still finish receipts (M593) and its transfers are held
-- (M595); for 30 days no other shop may connect it. At the end of the 30 days its key is erased.
--
-- §1. private helpers, no app role (SECURITY INVOKER, search_path ''):
--       own_number_shared_target  the shared number a shop goes back to, chosen as at sign-up (M507)
--       own_number_retire         the one retire step every exit uses
--       own_number_way_out        support only: the database owner moves a shop back to shared (r5 6.6)
-- §2. service_role functions (SECURITY DEFINER, search_path ''; nothing for anon or authenticated):
--       own_number_leave          the owner, with the code, goes back to the shared number
--       own_number_start_change   stores a change attempt (24 hours) before Meta registration
--       own_number_change         the owner, with the code and the inbound proof (M569), changes number
--       own_number_start_again    stores an 'again' attempt for a shop that left (private.own_number_again_refusal)
--       own_number_connect_again  the owner of a shop that left, with the code, connects an own number again
--       own_number_retired_number for the webhook: a left number that may still answer or record STOP
--       own_number_keys_to_erase / own_number_erase_key   daily job: keys whose 30 days ended
--       own_number_counters_clean daily job: limit counters nobody touched for 31 days
--
-- Retiring keeps the row's type, method, shop, Meta phone id and key (M593 needs them, and M564 then bills the
-- receipt to the merchant), sets is_active false and clears the phone digits so the unique phone index lets the
-- same digits come back later as a NEW row (never the retired one). It ends the shop's bot sessions on that
-- number, its follow-ups and conversation bindings, its open connect attempts, and the shop's scheduled or
-- running broadcasts, in the same transaction.
--
-- promote_channel_candidate is called, never restated (M565). Lock order everywhere: shop, attempt, number
-- (advisory, the M565 keys), channel, mode row. Refusals raise 'own_number:<code>' and undo everything,
-- including the use of the code. No change to any existing function, table, column, policy or grant.
-- Depends on M565, M568, M569, M593. Nothing calls these until the app part ships, and the mode is off, so
-- applying it changes nothing for any shop.
--
-- Way out (database owner only, two people):
--   SELECT private.own_number_way_out('<shop id>', '<operator>', '<approver>', '<reason>');          -- leave
--   SELECT private.own_number_way_out('<shop id>', '<operator>', '<approver>', '<reason>', true);    -- theft
-- ROLLBACK: docs/ops/596-own-number-leave-change-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- §1
-- Shared, active, no owner, in the shop's country (GH falls back to NG), lowest id: the M507 rule. No seat limit.
CREATE FUNCTION private.own_number_shared_target(p_country text) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  SELECT w.id FROM public.whatsapp_channels w
   WHERE w.channel_type = 'shared' AND w.is_active AND w.connection_status = 'active' AND w.business_id IS NULL
     AND w.country_code::text = ANY (CASE WHEN p_country = 'GH' THEN ARRAY['GH', 'NG'] ELSE ARRAY[p_country] END)
   ORDER BY pg_catalog.array_position(CASE WHEN p_country = 'GH' THEN ARRAY['GH', 'NG'] ELSE ARRAY[p_country] END, w.country_code::text), w.id
   LIMIT 1
   FOR SHARE;
$$;

-- Retires this shop's own number. The caller holds the shop lock. p_keep_attempt: an attempt that must stay open
-- (the change being made). Theft ends the receipt window and erases the key at once; the 30-day block stays.
CREATE FUNCTION private.own_number_retire(
  p_channel_id uuid, p_business_id uuid, p_reason text, p_actor text, p_theft boolean DEFAULT false, p_keep_attempt uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  c record;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_digits text;
  v_sessions integer;
  v_followups integer;
  v_bindings integer;
  v_attempts integer;
  v_broadcasts integer;
  v_recipients bigint;
BEGIN
  SELECT id, phone_number, phone_number_id INTO c FROM public.whatsapp_channels
   WHERE id = p_channel_id AND business_id = p_business_id AND channel_type = 'dedicated'
     AND connection_method = 'embedded_signup' AND is_active
     FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.own_number_retirements r WHERE r.channel_id = p_channel_id) THEN
    RAISE EXCEPTION 'own_number:not_connected';
  END IF;
  v_digits := pg_catalog.regexp_replace(coalesce(c.phone_number, ''), '[^0-9]', '', 'g');
  IF v_digits = '' OR pg_catalog.btrim(coalesce(c.phone_number_id, '')) = '' THEN
    RAISE EXCEPTION 'own_number:support_only';
  END IF;

  INSERT INTO public.own_number_retirements
    (channel_id, business_id, reason, retired_at, usable_until, quarantined_until, digits, phone_number_id, key_erased_at)
  VALUES (p_channel_id, p_business_id, p_reason, v_now, CASE WHEN p_theft THEN v_now ELSE v_now + interval '30 days' END,
          v_now + interval '30 days', v_digits, c.phone_number_id, CASE WHEN p_theft THEN v_now END);
  UPDATE public.whatsapp_channels
     SET is_active = false, connection_status = 'disconnected', phone_number = NULL, updated_at = pg_catalog.now(),
         meta_access_token = CASE WHEN p_theft THEN NULL ELSE meta_access_token END
   WHERE id = p_channel_id;

  -- r5 6.8: what was tied to that number ends now.
  UPDATE public.bot_sessions SET is_active = false, version = version + 1, updated_at = pg_catalog.now()
   WHERE business_id = p_business_id AND is_active AND session_data ->> '_inbound_channel_id' = p_channel_id::text;
  GET DIAGNOSTICS v_sessions = ROW_COUNT;
  UPDATE public.transaction_followups SET state = 'done', claim_token = NULL, claim_until = NULL, updated_at = pg_catalog.now()
   WHERE channel_id = p_channel_id AND business_id = p_business_id AND state <> 'done';
  GET DIAGNOSTICS v_followups = ROW_COUNT;
  DELETE FROM public.bot_conversation_bindings WHERE channel_id = p_channel_id;
  GET DIAGNOSTICS v_bindings = ROW_COUNT;
  -- Open attempts of this shop stop; the key is erased, the PIN stays only if Meta has it (M565 rule).
  UPDATE public.whatsapp_channel_candidates SET
      status = 'failed', failure_reason = 'own_number_left', meta_access_token = NULL, updated_at = pg_catalog.now(),
      encrypted_registration_pin = CASE WHEN provider_state ->> 'registered' = 'true' THEN encrypted_registration_pin END
   WHERE business_id = p_business_id AND status IN ('pending', 'validating', 'ready') AND id IS DISTINCT FROM p_keep_attempt;
  GET DIAGNOSTICS v_attempts = ROW_COUNT;
  -- Broadcasts would otherwise go out on the next number. Recipients not yet sent are counted for the owner.
  SELECT pg_catalog.count(*), coalesce(sum(CASE WHEN status = 'scheduled' THEN recipient_count
           ELSE GREATEST(coalesce(pg_catalog.cardinality(phones), 0) - coalesce(sent_count, 0) - coalesce(failed_count, 0), 0) END), 0)
    INTO v_broadcasts, v_recipients
    FROM (SELECT status, recipient_count, phones, sent_count, failed_count FROM public.business_broadcasts
           WHERE business_id = p_business_id AND status IN ('scheduled', 'sending') FOR UPDATE) x;
  UPDATE public.business_broadcasts SET status = 'cancelled', error_message = 'Stopped: the shop left its WhatsApp number'
   WHERE business_id = p_business_id AND status IN ('scheduled', 'sending');

  INSERT INTO public.own_number_audit (action, business_id, channel_id, actor, details)
    VALUES ('retire', p_business_id, p_channel_id, p_actor, pg_catalog.jsonb_build_object(
      'reason', p_reason, 'sessions', v_sessions, 'followups', v_followups, 'bindings', v_bindings, 'attempts', v_attempts,
      'broadcasts', v_broadcasts, 'recipients', v_recipients));
  RETURN pg_catalog.jsonb_build_object('sessions', v_sessions, 'followups', v_followups, 'bindings', v_bindings,
    'attempts', v_attempts, 'broadcasts', v_broadcasts, 'recipients', v_recipients);
END;
$$;

-- Support only (r5 6.6): no code, two named people, the database owner. Never refused for payments or transfers.
CREATE FUNCTION private.own_number_way_out(
  p_business_id uuid, p_operator text, p_approver text, p_reason text, p_theft boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  b record;
  v_channel uuid;
  v_shared uuid;
  v_counts jsonb;
BEGIN
  IF pg_catalog.btrim(coalesce(p_operator, '')) = '' OR pg_catalog.btrim(coalesce(p_approver, '')) = ''
     OR pg_catalog.btrim(coalesce(p_reason, '')) = ''
     OR pg_catalog.lower(pg_catalog.btrim(p_operator)) = pg_catalog.lower(pg_catalog.btrim(p_approver)) THEN
    RAISE EXCEPTION 'own_number:operator_approver_and_reason_required';
  END IF;
  SELECT country_code::text AS country_code INTO b FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'own_number:not_connected'; END IF;
  SELECT c.id INTO v_channel FROM public.whatsapp_channels c
   WHERE c.business_id = p_business_id AND c.channel_type = 'dedicated' AND c.connection_method = 'embedded_signup' AND c.is_active
     AND NOT EXISTS (SELECT 1 FROM public.own_number_retirements r WHERE r.channel_id = c.id)
   ORDER BY c.id LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'own_number:not_connected'; END IF;
  v_shared := private.own_number_shared_target(b.country_code);
  IF v_shared IS NULL THEN RAISE EXCEPTION 'own_number:no_shared_number'; END IF;
  v_counts := private.own_number_retire(v_channel, p_business_id,
    CASE WHEN p_theft THEN 'own_number_theft' ELSE 'own_number_way_out' END, p_operator, p_theft);
  UPDATE public.businesses SET wa_method = 'shared', assigned_channel_id = v_shared, whatsapp_channel_id = NULL, updated_at = pg_catalog.now()
   WHERE id = p_business_id;
  INSERT INTO public.own_number_audit (action, business_id, channel_id, actor, details)
    VALUES ('way_out', p_business_id, v_channel, p_operator, pg_catalog.jsonb_build_object(
      'approver', p_approver, 'reason', p_reason, 'theft', p_theft, 'to_channel_id', v_shared));
  RETURN v_counts || pg_catalog.jsonb_build_object('ok', true, 'channel_id', v_channel, 'shared_channel_id', v_shared);
END;
$$;

-- §2
-- The owner leaves the number with the emailed code. Works with the switch off, and for a shop that is not active
-- or whose messaging is paused (amendment 13).
CREATE FUNCTION public.own_number_leave(
  p_business_id uuid, p_owner_id uuid, p_session_id uuid, p_channel_id uuid, p_step_up_id uuid
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  b record;
  v_shared uuid;
  v_counts jsonb;
BEGIN
  SELECT owner_id, country_code::text AS country_code, wa_method, assigned_channel_id, whatsapp_channel_id INTO b
    FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  IF NOT FOUND OR b.owner_id IS DISTINCT FROM p_owner_id THEN
    RAISE EXCEPTION 'own_number:not_owner';
  END IF;
  PERFORM 1 FROM public.whatsapp_channels WHERE id = p_channel_id AND business_id = p_business_id FOR UPDATE;
  -- The code checks the owner, session, address, the number and that it is this shop's one own number.
  PERFORM private.own_number_step_up_consume(p_step_up_id, p_owner_id, p_session_id, p_business_id, 'leave', p_channel_id);
  IF b.wa_method IS DISTINCT FROM 'transfer' OR b.assigned_channel_id IS DISTINCT FROM p_channel_id
     OR b.whatsapp_channel_id IS DISTINCT FROM p_channel_id THEN
    RAISE EXCEPTION 'own_number:support_only';
  END IF;
  v_shared := private.own_number_shared_target(b.country_code);
  IF v_shared IS NULL THEN
    RAISE EXCEPTION 'own_number:no_shared_number';
  END IF;
  v_counts := private.own_number_retire(p_channel_id, p_business_id, 'own_number_leave', p_owner_id::text);
  -- As sign-up leaves a shop: the shared number assigned, no dedicated pointer.
  UPDATE public.businesses SET wa_method = 'shared', assigned_channel_id = v_shared, whatsapp_channel_id = NULL, updated_at = pg_catalog.now()
   WHERE id = p_business_id;
  INSERT INTO public.own_number_audit (action, business_id, channel_id, actor, details)
    VALUES ('leave', p_business_id, p_channel_id, p_owner_id::text, pg_catalog.jsonb_build_object('to_channel_id', v_shared));
  RETURN v_counts || pg_catalog.jsonb_build_object('ok', true, 'channel_id', p_channel_id, 'shared_channel_id', v_shared);
END;
$$;

-- As own_number_start_attempt (M565), for a change: the shop has one own number now and keeps it until the change
-- is made. p_meta_access_token and p_registration_pin arrive already encrypted by the app.
CREATE FUNCTION public.own_number_start_change(
  p_business_id uuid, p_owner_id uuid, p_phone_number text, p_phone_number_id text, p_waba_id text,
  p_meta_access_token text, p_meta_token_expires_at timestamptz, p_registration_pin text, p_display_name text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  b record;
  v_digits text := pg_catalog.regexp_replace(coalesce(p_phone_number, ''), '[^0-9]', '', 'g');
  v_own uuid;
  v_count bigint;
  v_reason text;
  v_expired uuid[];
  v_id uuid;
BEGIN
  SELECT owner_id, status::text AS status, messaging_suspended, assigned_channel_id, whatsapp_channel_id, wa_method, country_code INTO b
    FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  SELECT pg_catalog.count(*), pg_catalog.min(c.id::text)::uuid INTO v_count, v_own FROM public.whatsapp_channels c
   WHERE c.business_id = p_business_id AND c.channel_type = 'dedicated' AND c.is_active;
  v_reason := CASE
    WHEN b.owner_id IS NULL OR b.owner_id IS DISTINCT FROM p_owner_id THEN 'not_owner'
    WHEN b.status IS DISTINCT FROM 'active' THEN 'shop_not_active'
    WHEN b.messaging_suspended IS DISTINCT FROM false THEN 'shop_suspended'
    WHEN v_count = 0 THEN 'not_connected'
    WHEN v_count <> 1 OR NOT EXISTS (SELECT 1 FROM public.whatsapp_channels c WHERE c.id = v_own AND c.connection_method = 'embedded_signup')
      OR EXISTS (SELECT 1 FROM public.own_number_retirements r WHERE r.channel_id = v_own)
      OR b.wa_method IS DISTINCT FROM 'transfer' OR b.assigned_channel_id IS DISTINCT FROM v_own
      OR b.whatsapp_channel_id IS DISTINCT FROM v_own THEN 'support_only'
    WHEN NOT private.own_number_mode_allows(p_business_id) THEN 'mode_off'
    WHEN v_digits !~ '^[1-9][0-9]{7,14}$'
      OR pg_catalog.btrim(coalesce(p_phone_number_id, '')) = '' OR pg_catalog.length(p_phone_number_id) > 64
      OR pg_catalog.btrim(coalesce(p_waba_id, '')) = '' OR pg_catalog.length(p_waba_id) > 64
      OR pg_catalog.btrim(coalesce(p_meta_access_token, '')) = ''
      OR pg_catalog.btrim(coalesce(p_registration_pin, '')) = '' THEN 'invalid_number'
  END;
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'own_number:%', v_reason;
  END IF;

  SELECT pg_catalog.array_agg(x.id) INTO v_expired FROM (
    SELECT c.id FROM public.whatsapp_channel_candidates c
      JOIN public.own_number_attempts a ON a.attempt_id = c.id
     WHERE (c.business_id = p_business_id OR c.phone_number_normalized = v_digits)
       AND c.status IN ('pending', 'validating', 'ready') AND a.expires_at <= pg_catalog.clock_timestamp()
       FOR UPDATE OF c SKIP LOCKED) x;
  UPDATE public.whatsapp_channel_candidates SET
      status = 'failed', failure_reason = 'expired', meta_access_token = NULL, updated_at = pg_catalog.now(),
      encrypted_registration_pin = CASE WHEN provider_state ->> 'registered' = 'true' THEN encrypted_registration_pin END
    WHERE id = ANY (v_expired);

  BEGIN
    INSERT INTO public.whatsapp_channel_candidates (
      business_id, connection_source, business_wa_method, provider, phone_number, phone_number_normalized,
      phone_number_id, waba_id, meta_access_token, meta_token_expires_at, display_name, country_code, status,
      expected_assigned_channel_id, expected_whatsapp_channel_id, expected_wa_method, encrypted_registration_pin
    ) VALUES (
      p_business_id, 'embedded_signup', 'transfer', 'meta_cloud', v_digits, v_digits,
      p_phone_number_id, p_waba_id, p_meta_access_token, p_meta_token_expires_at, pg_catalog.left(p_display_name, 128),
      b.country_code, 'pending', b.assigned_channel_id, b.whatsapp_channel_id, b.wa_method, p_registration_pin
    ) RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'own_number:attempt_in_progress';
  END;
  v_reason := private.own_number_number_refusal(p_business_id, v_digits, p_phone_number_id);
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'own_number:%', v_reason;
  END IF;
  INSERT INTO public.own_number_attempts (attempt_id, initiated_by, kind, expires_at)
    VALUES (v_id, p_owner_id, 'change', pg_catalog.clock_timestamp() + interval '24 hours');
  -- The Meta phone id the change started with, so a later edit of the attempt is seen (S8 private note 4).
  INSERT INTO public.own_number_audit (action, business_id, channel_id, actor, details)
    VALUES ('change_started', p_business_id, v_own, p_owner_id::text,
            pg_catalog.jsonb_build_object('attempt_id', v_id, 'phone_number_id', p_phone_number_id, 'waba_id', p_waba_id));
  RETURN v_id;
END;
$$;

-- The owner changes to the proved new number with the code. The old number is retired and the new one promoted in
-- one transaction; if promote refuses, nothing is retired (r5 PRIVATE V6). Pointers never pass through shared.
CREATE FUNCTION public.own_number_change(
  p_attempt_id uuid, p_business_id uuid, p_owner_id uuid, p_session_id uuid, p_step_up_id uuid
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  b record;
  a record;
  v_old uuid;
  v_started jsonb;
  v_reason text;
  v_result jsonb;
  v_key bigint;
BEGIN
  SELECT owner_id, wa_method, assigned_channel_id, whatsapp_channel_id INTO b FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  IF NOT FOUND OR b.owner_id IS DISTINCT FROM p_owner_id THEN
    RAISE EXCEPTION 'own_number:not_owner';
  END IF;
  SELECT c.status, c.connection_source, c.business_wa_method, c.provider, c.phone_number, c.phone_number_normalized,
         c.phone_number_id, c.waba_id, c.meta_access_token, s.initiated_by, s.kind, s.expires_at, s.inbound_seen_at
    INTO a
    FROM public.whatsapp_channel_candidates c
    JOIN public.own_number_attempts s ON s.attempt_id = c.id
   WHERE c.id = p_attempt_id AND c.business_id = p_business_id
     FOR UPDATE OF c;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'own_number:attempt_not_found';
  END IF;
  FOR v_key IN
    SELECT DISTINCT pg_catalog.hashtextextended(k, 565) FROM unnest(ARRAY[
      'own_number:digits:' || coalesce(a.phone_number_normalized, ''),
      'own_number:phone_id:' || coalesce(a.phone_number_id, '')]) k ORDER BY 1
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(v_key);
  END LOOP;
  SELECT c.id INTO v_old FROM public.whatsapp_channels c
   WHERE c.id = b.whatsapp_channel_id AND c.business_id = p_business_id AND c.channel_type = 'dedicated'
     AND c.connection_method = 'embedded_signup' AND c.is_active
     FOR UPDATE;
  PERFORM 1 FROM public.own_number_connect_mode WHERE id FOR SHARE;
  SELECT details INTO v_started FROM public.own_number_audit
   WHERE business_id = p_business_id AND action = 'change_started' AND details ->> 'attempt_id' = p_attempt_id::text
   ORDER BY created_at DESC LIMIT 1;

  v_reason := CASE
    WHEN a.initiated_by IS DISTINCT FROM p_owner_id THEN 'not_owner'
    WHEN a.kind IS DISTINCT FROM 'change' THEN 'attempt_invalid'
    WHEN a.status IS DISTINCT FROM 'ready' OR a.inbound_seen_at IS NULL THEN 'attempt_not_ready'
    WHEN NOT private.number_change_open(p_attempt_id) THEN 'attempt_expired'
    WHEN a.connection_source IS DISTINCT FROM 'embedded_signup' OR a.business_wa_method IS DISTINCT FROM 'transfer'
      OR a.provider IS DISTINCT FROM 'meta_cloud'
      OR coalesce(a.phone_number_normalized, '') !~ '^[1-9][0-9]{7,14}$'
      OR a.phone_number IS DISTINCT FROM a.phone_number_normalized
      OR pg_catalog.btrim(coalesce(a.phone_number_id, '')) = '' OR pg_catalog.btrim(coalesce(a.waba_id, '')) = ''
      OR pg_catalog.btrim(coalesce(a.meta_access_token, '')) = ''
      OR v_started IS NULL OR v_started ->> 'phone_number_id' IS DISTINCT FROM a.phone_number_id
      OR v_started ->> 'waba_id' IS DISTINCT FROM a.waba_id THEN 'attempt_invalid'
    WHEN v_old IS NULL OR b.wa_method IS DISTINCT FROM 'transfer' OR b.assigned_channel_id IS DISTINCT FROM v_old THEN 'support_only'
  END;
  IF v_reason IS NULL THEN
    v_reason := private.own_number_number_refusal(p_business_id, a.phone_number_normalized, a.phone_number_id);
  END IF;
  IF v_reason IS NULL AND NOT private.own_number_mode_allows(p_business_id) THEN
    v_reason := 'mode_off';
  END IF;
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'own_number:%', v_reason;
  END IF;
  -- Checks the shop is active and not paused, the address, the session, and that this is the ready change.
  PERFORM private.own_number_step_up_consume(p_step_up_id, p_owner_id, p_session_id, p_business_id, 'change', p_attempt_id);

  PERFORM private.own_number_retire(v_old, p_business_id, 'own_number_change', p_owner_id::text, false, p_attempt_id);
  UPDATE public.whatsapp_channel_candidates
     SET expected_assigned_channel_id = b.assigned_channel_id, expected_whatsapp_channel_id = b.whatsapp_channel_id,
         expected_wa_method = b.wa_method, replacing_dedicated_channel_id = NULL, updated_at = pg_catalog.now()
   WHERE id = p_attempt_id;
  v_result := public.promote_channel_candidate(p_attempt_id, p_business_id);
  IF (v_result -> 'ok') IS DISTINCT FROM 'true'::jsonb OR v_result ->> 'channel_id' IS NULL THEN
    RAISE EXCEPTION 'own_number:promote_refused:%', coalesce(v_result ->> 'reason', 'unknown');
  END IF;
  -- Promote can wait on the unique phone index, so both clocks are read again.
  IF a.expires_at <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'own_number:attempt_expired';
  END IF;
  IF NOT private.own_number_mode_allows(p_business_id) THEN
    RAISE EXCEPTION 'own_number:mode_off';
  END IF;

  -- M568: a number counts as connected from its 'connect' record.
  INSERT INTO public.own_number_audit (action, business_id, channel_id, actor, details)
    VALUES ('connect', p_business_id, (v_result ->> 'channel_id')::uuid, p_owner_id::text,
            pg_catalog.jsonb_build_object('case', 'change', 'attempt_id', p_attempt_id, 'from_channel_id', v_old));
  RETURN pg_catalog.jsonb_build_object('ok', true, 'case', 'change', 'channel_id', v_result ->> 'channel_id', 'old_channel_id', v_old);
END;
$$;

-- §2b Connect again (Owner decision 2026-12-08: a shop that left connects again by itself, as the first time,
-- with the emailed code of M568). NULL = this owner may connect this shop again. The checks of a first connect
-- (M565 own_number_shop_refusal) apply, except that the shop must have left before, and not for theft.
CREATE FUNCTION private.own_number_again_refusal(p_business_id uuid, p_owner_id uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  b record;
  v_left text;
BEGIN
  SELECT owner_id, status::text AS status, messaging_suspended, wa_method, assigned_channel_id, whatsapp_channel_id
    INTO b FROM public.businesses WHERE id = p_business_id;
  IF NOT FOUND OR b.owner_id IS DISTINCT FROM p_owner_id THEN RETURN 'not_owner'; END IF;
  IF b.status IS DISTINCT FROM 'active' THEN RETURN 'shop_not_active'; END IF;
  IF b.messaging_suspended IS DISTINCT FROM false THEN RETURN 'shop_suspended'; END IF;
  IF EXISTS (SELECT 1 FROM public.whatsapp_channels c
              WHERE c.business_id = p_business_id AND c.channel_type = 'dedicated'
                AND c.connection_method = 'embedded_signup' AND c.is_active
                AND NOT EXISTS (SELECT 1 FROM public.own_number_retirements r WHERE r.channel_id = c.id)) THEN
    RETURN 'already_connected';
  END IF;
  IF b.wa_method IS DISTINCT FROM 'shared'
     OR (b.whatsapp_channel_id IS NOT NULL AND b.whatsapp_channel_id IS DISTINCT FROM b.assigned_channel_id)
     OR NOT EXISTS (SELECT 1 FROM public.whatsapp_channels c
                     WHERE c.id = b.assigned_channel_id AND c.channel_type = 'shared') THEN
    RETURN 'support_required';
  END IF;
  -- Every own row the shop has must be retired; one that is not needs support, as for a first connect.
  IF EXISTS (SELECT 1 FROM public.whatsapp_channels c
              LEFT JOIN public.own_number_retirements r ON r.channel_id = c.id
              WHERE c.business_id = p_business_id AND c.channel_type = 'dedicated'
                AND (c.is_active OR r.channel_id IS NULL)) THEN
    RETURN 'support_required';
  END IF;
  SELECT r.reason INTO v_left FROM public.own_number_retirements r
   WHERE r.business_id = p_business_id ORDER BY r.retired_at DESC, r.channel_id LIMIT 1;
  IF NOT FOUND THEN RETURN 'not_left'; END IF;            -- a first connect, not this
  IF v_left = 'own_number_theft' THEN RETURN 'support_only'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.own_number_notice_addresses n WHERE n.owner_id = p_owner_id) THEN
    RETURN 'notice_email_required';
  END IF;
  RETURN NULL;
END;
$$;

-- As own_number_start_attempt (M565), for a shop that left: an 'again' attempt, 15 minutes, as the first time.
-- p_meta_access_token and p_registration_pin arrive already encrypted by the app.
CREATE FUNCTION public.own_number_start_again(
  p_business_id uuid, p_owner_id uuid, p_phone_number text, p_phone_number_id text, p_waba_id text,
  p_meta_access_token text, p_meta_token_expires_at timestamptz, p_registration_pin text, p_display_name text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  b record;
  v_digits text := pg_catalog.regexp_replace(coalesce(p_phone_number, ''), '[^0-9]', '', 'g');
  v_reason text;
  v_expired uuid[];
  v_id uuid;
BEGIN
  SELECT assigned_channel_id, whatsapp_channel_id, wa_method, country_code INTO b
    FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  v_reason := private.own_number_again_refusal(p_business_id, p_owner_id);
  IF v_reason IS NULL AND NOT private.own_number_mode_allows(p_business_id) THEN
    v_reason := 'mode_off';
  END IF;
  IF v_reason IS NULL AND (v_digits !~ '^[1-9][0-9]{7,14}$'
     OR pg_catalog.btrim(coalesce(p_phone_number_id, '')) = '' OR pg_catalog.length(p_phone_number_id) > 64
     OR pg_catalog.btrim(coalesce(p_waba_id, '')) = '' OR pg_catalog.length(p_waba_id) > 64
     OR pg_catalog.btrim(coalesce(p_meta_access_token, '')) = ''
     OR pg_catalog.btrim(coalesce(p_registration_pin, '')) = '') THEN
    v_reason := 'invalid_number';
  END IF;
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'own_number:%', v_reason;
  END IF;

  SELECT pg_catalog.array_agg(x.id) INTO v_expired FROM (
    SELECT c.id FROM public.whatsapp_channel_candidates c
      JOIN public.own_number_attempts a ON a.attempt_id = c.id
     WHERE (c.business_id = p_business_id OR c.phone_number_normalized = v_digits)
       AND c.status IN ('pending', 'validating', 'ready') AND a.expires_at <= pg_catalog.clock_timestamp()
       FOR UPDATE OF c SKIP LOCKED) x;
  UPDATE public.whatsapp_channel_candidates SET
      status = 'failed', failure_reason = 'expired', meta_access_token = NULL, updated_at = pg_catalog.now(),
      encrypted_registration_pin = CASE WHEN provider_state ->> 'registered' = 'true' THEN encrypted_registration_pin END
    WHERE id = ANY (v_expired);

  BEGIN
    INSERT INTO public.whatsapp_channel_candidates (
      business_id, connection_source, business_wa_method, provider, phone_number, phone_number_normalized,
      phone_number_id, waba_id, meta_access_token, meta_token_expires_at, display_name, country_code, status,
      expected_assigned_channel_id, expected_whatsapp_channel_id, expected_wa_method, encrypted_registration_pin
    ) VALUES (
      p_business_id, 'embedded_signup', 'transfer', 'meta_cloud', v_digits, v_digits,
      p_phone_number_id, p_waba_id, p_meta_access_token, p_meta_token_expires_at, pg_catalog.left(p_display_name, 128),
      b.country_code, 'pending', b.assigned_channel_id, b.whatsapp_channel_id, b.wa_method, p_registration_pin
    ) RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'own_number:attempt_in_progress';
  END;
  -- The shop's own left number is not blocked for it (M565): it may come back to it inside its 30 days.
  v_reason := private.own_number_number_refusal(p_business_id, v_digits, p_phone_number_id);
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'own_number:%', v_reason;
  END IF;
  INSERT INTO public.own_number_attempts (attempt_id, initiated_by, kind, expires_at)
    VALUES (v_id, p_owner_id, 'again', pg_catalog.clock_timestamp() + interval '15 minutes');
  RETURN v_id;
END;
$$;

-- As own_number_connect (M565), for an 'again' attempt, with the code (M568 action 'connect_again', target = the
-- attempt). A left number still inside its 30 days keeps its own row, retirement and receipt pass: the new number
-- is a new row, even for the same digits, so the two are never confused.
CREATE FUNCTION public.own_number_connect_again(
  p_attempt_id uuid, p_business_id uuid, p_owner_id uuid, p_session_id uuid, p_step_up_id uuid
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  b record;
  a record;
  v_reason text;
  v_result jsonb;
  v_key bigint;
BEGIN
  -- Shop, then attempt, then number, then channel, then mode row.
  SELECT assigned_channel_id INTO b FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  SELECT c.status, c.connection_source, c.business_wa_method, c.provider, c.phone_number, c.phone_number_normalized,
         c.phone_number_id, c.waba_id, c.meta_access_token, c.replacing_dedicated_channel_id,
         s.initiated_by, s.kind, s.expires_at
    INTO a
    FROM public.whatsapp_channel_candidates c
    JOIN public.own_number_attempts s ON s.attempt_id = c.id
   WHERE c.id = p_attempt_id AND c.business_id = p_business_id
     FOR UPDATE OF c;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'own_number:attempt_not_found';
  END IF;
  FOR v_key IN
    SELECT DISTINCT pg_catalog.hashtextextended(k, 565) FROM unnest(ARRAY[
      'own_number:digits:' || coalesce(a.phone_number_normalized, ''),
      'own_number:phone_id:' || coalesce(a.phone_number_id, '')]) k ORDER BY 1
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(v_key);
  END LOOP;
  PERFORM 1 FROM public.whatsapp_channels WHERE id = b.assigned_channel_id FOR SHARE;
  PERFORM 1 FROM public.own_number_connect_mode WHERE id FOR SHARE;

  v_reason := CASE
    WHEN a.initiated_by IS DISTINCT FROM p_owner_id THEN 'not_owner'
    WHEN a.kind IS DISTINCT FROM 'again' THEN 'attempt_invalid'
    WHEN a.status IS DISTINCT FROM 'ready' THEN 'attempt_not_ready'
    WHEN a.expires_at <= pg_catalog.clock_timestamp() THEN 'attempt_expired'
    WHEN a.connection_source IS DISTINCT FROM 'embedded_signup' OR a.business_wa_method IS DISTINCT FROM 'transfer'
      OR a.provider IS DISTINCT FROM 'meta_cloud' OR a.replacing_dedicated_channel_id IS NOT NULL
      OR coalesce(a.phone_number_normalized, '') !~ '^[1-9][0-9]{7,14}$'
      OR a.phone_number IS DISTINCT FROM a.phone_number_normalized
      OR pg_catalog.btrim(coalesce(a.phone_number_id, '')) = '' OR pg_catalog.btrim(coalesce(a.waba_id, '')) = ''
      OR pg_catalog.btrim(coalesce(a.meta_access_token, '')) = '' THEN 'attempt_invalid'
    ELSE private.own_number_again_refusal(p_business_id, p_owner_id)
  END;
  IF v_reason IS NULL THEN
    v_reason := private.own_number_number_refusal(p_business_id, a.phone_number_normalized, a.phone_number_id);
  END IF;
  IF v_reason IS NULL AND NOT private.own_number_mode_allows(p_business_id) THEN
    v_reason := 'mode_off';
  END IF;
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'own_number:%', v_reason;
  END IF;
  -- Checks the session, the address and that this is the shop's ready 'again' attempt; then uses the code.
  PERFORM private.own_number_step_up_consume(p_step_up_id, p_owner_id, p_session_id, p_business_id, 'connect_again', p_attempt_id);

  v_result := public.promote_channel_candidate(p_attempt_id, p_business_id);
  IF (v_result -> 'ok') IS DISTINCT FROM 'true'::jsonb OR v_result ->> 'channel_id' IS NULL THEN
    RAISE EXCEPTION 'own_number:promote_refused:%', coalesce(v_result ->> 'reason', 'unknown');
  END IF;
  -- Promote can wait on the unique phone index, so both clocks are read again. Raising undoes it all.
  IF a.expires_at <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'own_number:attempt_expired';
  END IF;
  IF NOT private.own_number_mode_allows(p_business_id) THEN
    RAISE EXCEPTION 'own_number:mode_off';
  END IF;

  INSERT INTO public.own_number_audit (action, business_id, channel_id, actor, details)
    VALUES ('connect', p_business_id, (v_result ->> 'channel_id')::uuid, p_owner_id::text,
            pg_catalog.jsonb_build_object('case', 'again', 'attempt_id', p_attempt_id, 'from_channel_id', b.assigned_channel_id));
  RETURN pg_catalog.jsonb_build_object('ok', true, 'case', 'again', 'channel_id', v_result ->> 'channel_id');
END;
$$;

-- For the webhook, after its signature check, for a Meta phone id no active row uses: the newest retirement of it
-- still inside its 30-day block whose shop exists. 'window' is the M593 answer: 'open' may reply, 'closed' may not.
-- STOP and START are recorded either way. NULL: not a left number (or the block is over): nothing happens.
CREATE FUNCTION public.own_number_retired_number(p_phone_number_id text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  r record;
BEGIN
  IF pg_catalog.btrim(coalesce(p_phone_number_id, '')) = ''
     OR EXISTS (SELECT 1 FROM public.whatsapp_channels c WHERE c.phone_number_id = p_phone_number_id AND c.is_active) THEN
    RETURN NULL;
  END IF;
  SELECT x.channel_id, x.business_id INTO r FROM public.own_number_retirements x
    JOIN public.businesses b ON b.id = x.business_id
   WHERE x.phone_number_id = p_phone_number_id AND x.quarantined_until > pg_catalog.clock_timestamp()
   ORDER BY x.retired_at DESC, x.channel_id LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN pg_catalog.jsonb_build_object('channel_id', r.channel_id, 'business_id', r.business_id,
    'window', private.own_number_pass(r.channel_id, r.business_id));
END;
$$;

-- Keys whose 30 days ended, oldest first. waba_in_use: something else still needs Waaiio's app on that Meta account
-- (an active number, a left number still in its window, or an open attempt), so it must not be unlinked.
-- The keys are the encrypted ones that service_role can already read in whatsapp_channels.
CREATE FUNCTION public.own_number_keys_to_erase(p_limit integer)
RETURNS TABLE (channel_id uuid, business_id uuid, waba_id text, meta_access_token text, waba_in_use boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  SELECT r.channel_id, r.business_id, c.waba_id::text, c.meta_access_token::text,
         c.waba_id IS NOT NULL AND (
           EXISTS (SELECT 1 FROM public.whatsapp_channels o
                     LEFT JOIN public.own_number_retirements ro ON ro.channel_id = o.id
                    WHERE o.waba_id = c.waba_id AND o.id <> c.id
                      AND (o.is_active OR (ro.channel_id IS NOT NULL AND ro.key_erased_at IS NULL
                                           AND ro.usable_until > pg_catalog.clock_timestamp())))
           OR EXISTS (SELECT 1 FROM public.whatsapp_channel_candidates k
                       WHERE k.waba_id = c.waba_id AND k.status IN ('pending', 'validating', 'ready')))
    FROM public.own_number_retirements r
    LEFT JOIN public.whatsapp_channels c ON c.id = r.channel_id
   WHERE r.key_erased_at IS NULL AND r.usable_until <= pg_catalog.clock_timestamp()
   ORDER BY r.usable_until, r.channel_id
   LIMIT LEAST(GREATEST(coalesce(p_limit, 1), 1), 100);
$$;

-- Erases the key of a left number whose 30 days ended. Only the key that was read is cleared (a row given a new
-- key meanwhile is left alone and tried again), only on an inactive row. True when the erase is recorded.
CREATE FUNCTION public.own_number_erase_key(p_channel_id uuid, p_stored_key text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  r record;
BEGIN
  SELECT business_id, usable_until, key_erased_at INTO r FROM public.own_number_retirements WHERE channel_id = p_channel_id FOR UPDATE;
  IF NOT FOUND OR r.key_erased_at IS NOT NULL OR r.usable_until > pg_catalog.clock_timestamp() THEN
    RETURN false;
  END IF;
  UPDATE public.whatsapp_channels SET meta_access_token = NULL, updated_at = pg_catalog.now()
   WHERE id = p_channel_id AND NOT is_active AND meta_access_token IS NOT DISTINCT FROM p_stored_key AND meta_access_token IS NOT NULL;
  IF NOT FOUND AND EXISTS (SELECT 1 FROM public.whatsapp_channels WHERE id = p_channel_id AND meta_access_token IS NOT NULL) THEN
    RETURN false;
  END IF;
  UPDATE public.own_number_retirements SET key_erased_at = pg_catalog.clock_timestamp() WHERE channel_id = p_channel_id;
  INSERT INTO public.own_number_audit (action, business_id, channel_id, actor) VALUES ('key_erased', r.business_id, p_channel_id, 'daily_job');
  RETURN true;
END;
$$;

-- Every limit window is at most 31 days, so a counter untouched that long counts nothing (amendment 33).
CREATE FUNCTION public.own_number_counters_clean() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM public.own_number_counters WHERE updated_at < pg_catalog.clock_timestamp() - interval '31 days';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION
  private.own_number_shared_target(text),
  private.own_number_retire(uuid, uuid, text, text, boolean, uuid),
  private.own_number_way_out(uuid, text, text, text, boolean),
  public.own_number_leave(uuid, uuid, uuid, uuid, uuid),
  public.own_number_start_change(uuid, uuid, text, text, text, text, timestamptz, text, text),
  public.own_number_change(uuid, uuid, uuid, uuid, uuid),
  private.own_number_again_refusal(uuid, uuid),
  public.own_number_start_again(uuid, uuid, text, text, text, text, timestamptz, text, text),
  public.own_number_connect_again(uuid, uuid, uuid, uuid, uuid),
  public.own_number_retired_number(text),
  public.own_number_keys_to_erase(integer),
  public.own_number_erase_key(uuid, text),
  public.own_number_counters_clean()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.own_number_leave(uuid, uuid, uuid, uuid, uuid),
  public.own_number_start_change(uuid, uuid, text, text, text, text, timestamptz, text, text),
  public.own_number_change(uuid, uuid, uuid, uuid, uuid),
  public.own_number_start_again(uuid, uuid, text, text, text, text, timestamptz, text, text),
  public.own_number_connect_again(uuid, uuid, uuid, uuid, uuid),
  public.own_number_retired_number(text),
  public.own_number_keys_to_erase(integer),
  public.own_number_erase_key(uuid, text),
  public.own_number_counters_clean()
  TO service_role;

-- ── Verification ──
DO $$
DECLARE
  r record;
  v_role text;
  v_functions integer := 0;
BEGIN
  FOR r IN SELECT p.oid, p.proname, p.prosecdef, p.proconfig, n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE (n.nspname, p.proname) IN (
              ('private', 'own_number_shared_target'), ('private', 'own_number_retire'), ('private', 'own_number_way_out'),
              ('public', 'own_number_leave'), ('public', 'own_number_start_change'), ('public', 'own_number_change'),
              ('private', 'own_number_again_refusal'), ('public', 'own_number_start_again'), ('public', 'own_number_connect_again'),
              ('public', 'own_number_retired_number'), ('public', 'own_number_keys_to_erase'), ('public', 'own_number_erase_key'),
              ('public', 'own_number_counters_clean')) LOOP
    v_functions := v_functions + 1;
    IF r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] OR r.prosecdef IS DISTINCT FROM (r.nspname = 'public') THEN
      RAISE EXCEPTION 'M596: % has the wrong search_path or security', r.proname;
    END IF;
    IF has_function_privilege('anon', r.oid, 'EXECUTE') OR has_function_privilege('authenticated', r.oid, 'EXECUTE')
       OR has_function_privilege('service_role', r.oid, 'EXECUTE') IS DISTINCT FROM (r.nspname = 'public') THEN
      RAISE EXCEPTION 'M596: EXECUTE on % is wrong', r.proname;
    END IF;
  END LOOP;
  IF v_functions <> 13 THEN RAISE EXCEPTION 'M596: expected 13 functions, found %', v_functions; END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
              WHERE p.oid = 'private.own_number_way_out(uuid, text, text, text, boolean)'::regprocedure
                AND a.grantee <> p.proowner) THEN
    RAISE EXCEPTION 'M596: the way out may be run by the database owner only';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_table_privilege(v_role, 'public.own_number_retirements', 'SELECT, INSERT, UPDATE, DELETE') THEN
      RAISE EXCEPTION 'M596: % has a right on own_number_retirements', v_role;
    END IF;
  END LOOP;
END $$;

COMMIT;
