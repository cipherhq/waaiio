-- M565: own-number connect and refresh, database part (own-number plan r5, slice S1b "M2 objects").
--
-- A merchant may connect their own WhatsApp number through their own Meta account. This migration adds
-- the records and the two functions that do it. Nothing calls them yet, and the mode is 'off', so
-- applying it changes nothing for any shop.
--
-- §1. Tables. RLS on, no policy, every right revoked (service_role included) and only the listed ones
--     granted back. Shop ids are plain uuids: deleting a shop or channel must not delete these records.
--       own_number_connect_mode      one row: off (default) | one_shop (shop, end time, at most 2 hours) | everyone
--       own_number_attempts          side row of a M391 attempt: who started it, its case, when it expires
--       own_number_retirements       number block and receipt window of a retired own number (no app grant)
--       own_number_audit             what happened (no app grant; written by functions only)
--       own_number_health            working state of a connected number; a row is absent until first judged
--       own_number_notice_addresses  the email own-number notices go to, only after the owner proved it to
--                                    Waaiio (a code entered or a link opened that Waaiio sent to exactly
--                                    that email; Supabase's "confirmed" mark is not proof). No row = the
--                                    owner cannot connect. Owner decisions, 2026-11-30
--       own_number_notice_proofs     each proof, once, by its reference id; no code, no email
--       own_number_counters          rolling-window limits
-- §2. private helpers, and one function only the database owner can run: set the mode.
-- §3. service_role functions (SECURITY DEFINER, search_path ''; nothing for anon or authenticated):
--       own_number_precheck       may this owner start connecting this shop (before any Meta call)
--       own_number_start_attempt  stores the attempt and its side row before Meta registration
--       own_number_connect        the last step: locks, re-checks everything, calls promote_channel_candidate
--       own_number_refresh        new Meta key for the same connected number; not stopped by the mode
--       own_number_take           rolling-window limit
--       own_number_notice_prove / _sync / _old_told   notice address: proof, and 7-day change
--
-- promote_channel_candidate is called, never restated: its body differs between production (M391) and
-- staging. It returns ok:false without raising, so own_number_connect raises and everything rolls back.
-- Refusals raise 'own_number:<code>'. Lock order everywhere: shop, attempt, number, channel, mode row.
-- No change to whatsapp_channels, whatsapp_channel_candidates, businesses, payments, fees or messaging
-- charges. Does not need M430 or M496. Connecting again, changing and leaving a number are refused here;
-- they come with their own migration.
--
-- Apply at a quiet time: the foreign keys briefly take SHARE ROW EXCLUSIVE on auth.users and
-- whatsapp_channel_candidates, so sign-ins that write wait for that moment.
--
-- Set the mode (database owner only, writes audit):
--   SELECT private.own_number_set_mode('off', '<operator>', '<reason>');
--   SELECT private.own_number_set_mode('one_shop', '<operator>', '<reason>', '<shop id>', clock_timestamp() + interval '2 hours');
-- ROLLBACK: docs/ops/565-own-number-objects-rollback.sql, as a reviewed migration. Read its header first.
BEGIN;

-- §1 Tables
CREATE TABLE public.own_number_connect_mode (
  id          boolean     PRIMARY KEY DEFAULT true CHECK (id),
  mode        text        NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'one_shop', 'everyone')),
  business_id uuid,
  ends_at     timestamptz,
  updated_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by  text        NOT NULL,
  CONSTRAINT own_number_connect_mode_shape CHECK (
    (mode = 'one_shop') = (business_id IS NOT NULL) AND (mode = 'one_shop') = (ends_at IS NOT NULL)),
  CONSTRAINT own_number_connect_mode_window CHECK (ends_at <= updated_at + interval '2 hours')
);
INSERT INTO public.own_number_connect_mode (mode, updated_by) VALUES ('off', 'M565');

CREATE TABLE public.own_number_attempts (
  attempt_id      uuid        PRIMARY KEY REFERENCES public.whatsapp_channel_candidates(id) ON DELETE CASCADE,
  initiated_by    uuid        NOT NULL,
  kind            text        NOT NULL CHECK (kind IN ('first', 'again', 'change')),
  expires_at      timestamptz NOT NULL,
  inbound_seen_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE public.own_number_retirements (
  channel_id        uuid        PRIMARY KEY,
  business_id       uuid,
  reason            text        NOT NULL CHECK (reason IN (
    'own_number_leave', 'own_number_change', 'own_number_way_out', 'own_number_theft')),
  retired_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  usable_until      timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '30 days'),
  quarantined_until timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '30 days'),
  digits            text        NOT NULL CHECK (digits ~ '^[0-9]+$'),
  phone_number_id   text        NOT NULL,
  key_erased_at     timestamptz
);
CREATE INDEX own_number_retirements_business ON public.own_number_retirements (business_id);

CREATE TABLE public.own_number_audit (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  action      text        NOT NULL,
  business_id uuid,
  channel_id  uuid,
  actor       text        NOT NULL,
  details     jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX own_number_audit_business ON public.own_number_audit (business_id, action, created_at DESC);

CREATE TABLE public.own_number_health (
  channel_id  uuid        PRIMARY KEY,
  business_id uuid        NOT NULL,
  status      text        NOT NULL CHECK (status IN ('ok', 'blocked')),
  reason_code text,
  since       timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE public.own_number_notice_proofs (
  proof_id  uuid        PRIMARY KEY,
  owner_id  uuid        NOT NULL,
  method    text        NOT NULL CHECK (method IN ('code', 'link')),
  proved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE public.own_number_notice_addresses (
  owner_id         uuid        PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email            text        NOT NULL CHECK (btrim(email) <> '' AND lower(btrim(email)) NOT LIKE '%@phone.waaiio.com'),
  proof_id         uuid        NOT NULL REFERENCES public.own_number_notice_proofs(proof_id),
  pending_email    text,
  pending_proof_id uuid        REFERENCES public.own_number_notice_proofs(proof_id),
  old_told_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT own_number_notice_pending_proved CHECK ((pending_email IS NULL) = (pending_proof_id IS NULL)),
  CONSTRAINT own_number_notice_told_needs_pending CHECK (old_told_at IS NULL OR pending_email IS NOT NULL)
);

CREATE TABLE public.own_number_counters (
  key        text          PRIMARY KEY CHECK (char_length(key) BETWEEN 1 AND 200),
  hits       timestamptz[] NOT NULL DEFAULT '{}',
  updated_at timestamptz   NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE public.own_number_connect_mode     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.own_number_attempts         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.own_number_retirements      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.own_number_audit            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.own_number_health           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.own_number_notice_proofs    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.own_number_notice_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.own_number_counters         ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.own_number_connect_mode, public.own_number_attempts, public.own_number_retirements,
  public.own_number_audit, public.own_number_health, public.own_number_notice_proofs,
  public.own_number_notice_addresses, public.own_number_counters
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.own_number_connect_mode, public.own_number_attempts, public.own_number_notice_addresses TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.own_number_health TO service_role;

-- §2 Helpers (called from §3 only)
-- A missing row, an unknown mode or a one_shop window that has ended is off. The clock is read now,
-- not at transaction start.
CREATE FUNCTION private.own_number_mode_allows(p_business_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  SELECT coalesce((
    SELECT CASE m.mode
             WHEN 'everyone' THEN true
             WHEN 'one_shop' THEN m.business_id = p_business_id AND pg_catalog.clock_timestamp() < m.ends_at
             ELSE false
           END
      FROM public.own_number_connect_mode m WHERE m.id), false);
$$;

-- The account email, unless it is empty or the placeholder that phone-code sign-in puts on an account
-- without one (same rule as lib/auth/signin-pause-notice.ts). Not proof of anything by itself.
CREATE FUNCTION private.own_number_usable_email(p_owner_id uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_email text;
BEGIN
  SELECT pg_catalog.btrim(u.email) INTO v_email FROM auth.users u WHERE u.id = p_owner_id;
  IF coalesce(v_email, '') = '' OR pg_catalog.lower(v_email) LIKE '%@phone.waaiio.com' THEN
    RETURN NULL;
  END IF;
  RETURN v_email;
END;
$$;

-- May this owner start a first connect for this shop? NULL = yes. A shop that left an own number
-- before gets 'step_up_required': connecting again needs a code, which a later migration adds.
CREATE FUNCTION private.own_number_shop_refusal(p_business_id uuid, p_owner_id uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  b record;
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
  IF EXISTS (SELECT 1 FROM public.whatsapp_channels c
              LEFT JOIN public.own_number_retirements r ON r.channel_id = c.id
              WHERE c.business_id = p_business_id AND c.channel_type = 'dedicated'
                AND (c.is_active OR r.channel_id IS NULL)) THEN
    RETURN 'support_required';
  END IF;
  -- Every own row is retired (the row itself may be deleted).
  IF EXISTS (SELECT 1 FROM public.own_number_retirements r WHERE r.business_id = p_business_id)
     OR EXISTS (SELECT 1 FROM public.whatsapp_channels c WHERE c.business_id = p_business_id AND c.channel_type = 'dedicated') THEN
    RETURN 'step_up_required';
  END IF;
  -- A row is a proved address. Refresh never asks for one, so a connected shop is not stranded.
  IF NOT EXISTS (SELECT 1 FROM public.own_number_notice_addresses n WHERE n.owner_id = p_owner_id) THEN
    RETURN 'notice_email_required';
  END IF;
  RETURN NULL;
END;
$$;

-- Is this number free for this shop? NULL = free. Any channel row counts (any shop or none, any type,
-- active or not), except one that has a retirement record: its block is the quarantine.
CREATE FUNCTION private.own_number_number_refusal(p_business_id uuid, p_digits text, p_phone_number_id text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.whatsapp_channels c
              WHERE (pg_catalog.regexp_replace(c.phone_number, '[^0-9]', '', 'g') = p_digits
                     OR c.phone_number_id = p_phone_number_id)
                AND (c.is_active OR NOT EXISTS (SELECT 1 FROM public.own_number_retirements r WHERE r.channel_id = c.id))) THEN
    RETURN 'number_in_use';
  END IF;
  -- Second on purpose: a number retired between the two reads is seen by one of them.
  IF EXISTS (SELECT 1 FROM public.own_number_retirements r
              WHERE (r.digits = p_digits OR r.phone_number_id = p_phone_number_id)
                AND r.business_id IS DISTINCT FROM p_business_id
                AND r.quarantined_until > pg_catalog.clock_timestamp()) THEN
    RETURN 'number_quarantined';
  END IF;
  RETURN NULL;
END;
$$;

-- Database owner only. The only way to change the mode.
CREATE FUNCTION private.own_number_set_mode(
  p_mode text, p_operator text, p_reason text, p_business_id uuid DEFAULT NULL, p_ends_at timestamptz DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_old text;
BEGIN
  IF pg_catalog.btrim(coalesce(p_operator, '')) = '' OR pg_catalog.btrim(coalesce(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'own_number:operator_and_reason_required';
  END IF;
  SELECT mode INTO v_old FROM public.own_number_connect_mode WHERE id FOR UPDATE;
  IF p_mode = 'one_shop' AND (p_ends_at IS NULL OR p_ends_at <= pg_catalog.clock_timestamp()
     OR NOT EXISTS (SELECT 1 FROM public.businesses WHERE id = p_business_id)) THEN
    RAISE EXCEPTION 'own_number:one_shop_needs_a_shop_and_a_future_end';
  END IF;
  IF p_mode = 'one_shop' AND NOT EXISTS (
       SELECT 1 FROM public.businesses b JOIN public.own_number_notice_addresses n ON n.owner_id = b.owner_id
        WHERE b.id = p_business_id) THEN
    RAISE EXCEPTION 'own_number:notice_address_missing';
  END IF;
  INSERT INTO public.own_number_connect_mode (id, mode, business_id, ends_at, updated_at, updated_by)
    VALUES (true, p_mode, p_business_id, p_ends_at, pg_catalog.clock_timestamp(), p_operator)
    ON CONFLICT (id) DO UPDATE SET mode = EXCLUDED.mode, business_id = EXCLUDED.business_id,
      ends_at = EXCLUDED.ends_at, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by;
  INSERT INTO public.own_number_audit (action, business_id, actor, details)
    VALUES ('mode_set', p_business_id, p_operator,
            pg_catalog.jsonb_build_object('from', v_old, 'to', p_mode, 'ends_at', p_ends_at, 'reason', p_reason));
END;
$$;

-- §3 service_role functions
CREATE FUNCTION public.own_number_precheck(p_business_id uuid, p_owner_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_reason text;
BEGIN
  v_reason := private.own_number_shop_refusal(p_business_id, p_owner_id);
  IF v_reason IS NULL AND NOT private.own_number_mode_allows(p_business_id) THEN
    v_reason := 'mode_off';
  END IF;
  RETURN pg_catalog.jsonb_build_object('allowed', v_reason IS NULL, 'reason', v_reason);
END;
$$;

-- p_meta_access_token and p_registration_pin arrive already encrypted by the app.
CREATE FUNCTION public.own_number_start_attempt(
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
  v_reason := private.own_number_shop_refusal(p_business_id, p_owner_id);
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

  -- Expired attempts of this shop or for this number stop blocking. One being used right now is
  -- locked by its own connect, so it is skipped. The key is erased; the PIN stays only if Meta has it.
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
  -- After the insert: it waited for any connect of the same digits, so that row is seen here.
  v_reason := private.own_number_number_refusal(p_business_id, v_digits, p_phone_number_id);
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'own_number:%', v_reason;
  END IF;
  INSERT INTO public.own_number_attempts (attempt_id, initiated_by, kind, expires_at)
    VALUES (v_id, p_owner_id, 'first', pg_catalog.clock_timestamp() + interval '15 minutes');
  RETURN v_id;
END;
$$;

CREATE FUNCTION public.own_number_connect(
  p_attempt_id uuid, p_business_id uuid, p_owner_id uuid, p_step_up_id uuid DEFAULT NULL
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
  -- Two shops using the same digits or the same Meta phone id take turns (sorted, so no deadlock).
  FOR v_key IN
    SELECT DISTINCT pg_catalog.hashtextextended(k, 565) FROM unnest(ARRAY[
      'own_number:digits:' || coalesce(a.phone_number_normalized, ''),
      'own_number:phone_id:' || coalesce(a.phone_number_id, '')]) k ORDER BY 1
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(v_key);
  END LOOP;
  PERFORM 1 FROM public.whatsapp_channels WHERE id = b.assigned_channel_id FOR SHARE;
  -- A mode change either waits for this connect or is seen here.
  PERFORM 1 FROM public.own_number_connect_mode WHERE id FOR SHARE;

  v_reason := CASE
    -- There is no code to check yet, so none is accepted.
    WHEN p_step_up_id IS NOT NULL THEN 'step_up_unavailable'
    WHEN a.initiated_by IS DISTINCT FROM p_owner_id THEN 'not_owner'
    WHEN a.kind IS DISTINCT FROM 'first' THEN 'step_up_required'
    WHEN a.status IS DISTINCT FROM 'ready' THEN 'attempt_not_ready'
    WHEN a.expires_at <= pg_catalog.clock_timestamp() THEN 'attempt_expired'
    WHEN a.connection_source IS DISTINCT FROM 'embedded_signup' OR a.business_wa_method IS DISTINCT FROM 'transfer'
      OR a.provider IS DISTINCT FROM 'meta_cloud' OR a.replacing_dedicated_channel_id IS NOT NULL
      OR coalesce(a.phone_number_normalized, '') !~ '^[1-9][0-9]{7,14}$'
      OR a.phone_number IS DISTINCT FROM a.phone_number_normalized
      OR pg_catalog.btrim(coalesce(a.phone_number_id, '')) = '' OR pg_catalog.btrim(coalesce(a.waba_id, '')) = ''
      OR pg_catalog.btrim(coalesce(a.meta_access_token, '')) = '' THEN 'attempt_invalid'
    ELSE private.own_number_shop_refusal(p_business_id, p_owner_id)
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
            pg_catalog.jsonb_build_object('case', 'first', 'attempt_id', p_attempt_id, 'from_channel_id', b.assigned_channel_id));
  RETURN pg_catalog.jsonb_build_object('ok', true, 'case', 'first', 'channel_id', v_result ->> 'channel_id');
END;
$$;

-- New Meta key for the number the shop already has. p_old_key is the stored (encrypted) key the caller
-- read: a key that was refreshed or erased since is never overwritten. No attempt, no promote, no
-- registration, and no mode check, so a connected shop can always repair its number.
CREATE FUNCTION public.own_number_refresh(
  p_business_id uuid, p_owner_id uuid, p_channel_id uuid, p_phone_number text, p_phone_number_id text, p_waba_id text,
  p_old_key text, p_new_key text, p_new_key_expires_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  b record;
  c record;
  v_reason text;
BEGIN
  SELECT owner_id, status::text AS status, messaging_suspended INTO b
    FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  SELECT phone_number, phone_number_id, waba_id, meta_access_token INTO c
    FROM public.whatsapp_channels
   WHERE id = p_channel_id AND business_id = p_business_id AND channel_type = 'dedicated'
     AND connection_method = 'embedded_signup' AND is_active
     FOR UPDATE;
  v_reason := CASE
    WHEN b.owner_id IS NULL OR b.owner_id IS DISTINCT FROM p_owner_id THEN 'not_owner'
    WHEN b.status IS DISTINCT FROM 'active' THEN 'shop_not_active'
    WHEN b.messaging_suspended IS DISTINCT FROM false THEN 'shop_suspended'
    WHEN NOT FOUND OR EXISTS (SELECT 1 FROM public.own_number_retirements WHERE channel_id = p_channel_id) THEN 'not_connected'
    -- NULL on either side is a mismatch.
    WHEN (pg_catalog.regexp_replace(c.phone_number, '[^0-9]', '', 'g') = pg_catalog.regexp_replace(p_phone_number, '[^0-9]', '', 'g')
          AND pg_catalog.regexp_replace(p_phone_number, '[^0-9]', '', 'g') <> ''
          AND c.phone_number_id = p_phone_number_id AND c.waba_id = p_waba_id) IS DISTINCT FROM true THEN 'number_mismatch'
    WHEN pg_catalog.btrim(coalesce(p_new_key, '')) = '' THEN 'key_missing'
    WHEN c.meta_access_token IS DISTINCT FROM p_old_key THEN 'key_changed'
  END;
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'own_number:%', v_reason;
  END IF;

  UPDATE public.whatsapp_channels
     SET meta_access_token = p_new_key, meta_token_expires_at = p_new_key_expires_at, updated_at = pg_catalog.now()
   WHERE id = p_channel_id;
  -- The owner just signed in at Meta for this number, so a blocked mark is cleared; the daily check
  -- marks it again if Meta still refuses.
  UPDATE public.own_number_health
     SET status = 'ok', reason_code = NULL, since = pg_catalog.clock_timestamp(), updated_at = pg_catalog.clock_timestamp()
   WHERE channel_id = p_channel_id AND status <> 'ok';
  INSERT INTO public.own_number_audit (action, business_id, channel_id, actor)
    VALUES ('refresh', p_business_id, p_channel_id, p_owner_id::text);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'channel_id', p_channel_id,
    'notice_address_missing', NOT EXISTS (SELECT 1 FROM public.own_number_notice_addresses WHERE owner_id = p_owner_id));
END;
$$;

-- true = allowed and counted; false = over the limit or bad arguments. Rolling window, shared by every
-- server. Use one window per key.
CREATE FUNCTION public.own_number_take(p_key text, p_limit integer, p_window interval) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_hits timestamptz[];
  v_now timestamptz;
BEGIN
  IF (pg_catalog.char_length(p_key) BETWEEN 1 AND 200 AND p_limit BETWEEN 1 AND 100
      AND p_window > interval '0' AND p_window <= interval '31 days') IS DISTINCT FROM true THEN
    RETURN false;
  END IF;
  INSERT INTO public.own_number_counters (key) VALUES (p_key) ON CONFLICT (key) DO NOTHING;
  SELECT hits INTO v_hits FROM public.own_number_counters WHERE key = p_key FOR UPDATE;
  v_now := pg_catalog.clock_timestamp();
  v_hits := ARRAY(SELECT h FROM unnest(v_hits) h WHERE h > v_now - p_window ORDER BY h);
  IF pg_catalog.cardinality(v_hits) >= p_limit THEN
    RETURN false;
  END IF;
  UPDATE public.own_number_counters SET hits = v_hits || v_now, updated_at = v_now WHERE key = p_key;
  RETURN true;
END;
$$;

-- The owner entered a code or opened a link that Waaiio sent to p_email. p_proof_id is the app's record of
-- that sending (never the code); it counts once. The email must be the account email now. The first
-- address is stored at once (no wait, Owner decision); a different one waits (see sync).
-- Returns 'stored' or 'pending'. The same call again gives the same answer and changes nothing.
CREATE FUNCTION public.own_number_notice_prove(p_owner_id uuid, p_email text, p_method text, p_proof_id uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  n record;
  v_email text := private.own_number_usable_email(p_owner_id);
  v_new boolean;
BEGIN
  IF (pg_catalog.lower(v_email) = pg_catalog.lower(pg_catalog.btrim(p_email))) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'own_number:email_not_current';
  END IF;
  INSERT INTO public.own_number_notice_proofs (proof_id, owner_id, method) VALUES (p_proof_id, p_owner_id, p_method)
    ON CONFLICT (proof_id) DO NOTHING;
  v_new := FOUND;
  IF NOT v_new AND NOT EXISTS (
       SELECT 1 FROM public.own_number_notice_proofs WHERE proof_id = p_proof_id AND owner_id = p_owner_id) THEN
    RAISE EXCEPTION 'own_number:proof_used';
  END IF;
  IF v_new THEN
    INSERT INTO public.own_number_notice_addresses (owner_id, email, proof_id) VALUES (p_owner_id, v_email, p_proof_id)
      ON CONFLICT (owner_id) DO NOTHING;
    IF FOUND THEN
      INSERT INTO public.own_number_audit (action, actor, details) VALUES ('notice_proved', p_owner_id::text,
        pg_catalog.jsonb_build_object('method', p_method, 'proof_id', p_proof_id));
      RETURN 'stored';
    END IF;
  END IF;

  SELECT email, pending_email INTO n FROM public.own_number_notice_addresses WHERE owner_id = p_owner_id FOR UPDATE;
  IF pg_catalog.lower(v_email) = pg_catalog.lower(n.email) THEN RETURN 'stored'; END IF;
  IF pg_catalog.lower(v_email) = pg_catalog.lower(n.pending_email) THEN RETURN 'pending'; END IF;
  IF NOT v_new THEN
    RAISE EXCEPTION 'own_number:proof_used';
  END IF;
  UPDATE public.own_number_notice_addresses
     SET pending_email = v_email, pending_proof_id = p_proof_id, old_told_at = NULL, updated_at = pg_catalog.clock_timestamp()
   WHERE owner_id = p_owner_id;
  INSERT INTO public.own_number_audit (action, actor, details) VALUES ('notice_change_started', p_owner_id::text,
    pg_catalog.jsonb_build_object('method', p_method, 'proof_id', p_proof_id));
  RETURN 'pending';
END;
$$;

-- Compares the stored address with the account email. A different account email must be proved first
-- ('prove_new'); then the old address must be told, and 7 days pass after that, before it is used.
-- If the account email is something else by then, the waiting change is dropped.
CREATE FUNCTION public.own_number_notice_sync(p_owner_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  n record;
  v_account text := private.own_number_usable_email(p_owner_id);
  v_status text;
BEGIN
  SELECT email, pending_email, old_told_at INTO n
    FROM public.own_number_notice_addresses WHERE owner_id = p_owner_id FOR UPDATE;
  v_status := CASE
    WHEN NOT FOUND THEN 'missing'
    WHEN v_account IS NULL THEN 'kept'
    WHEN pg_catalog.lower(v_account) = pg_catalog.lower(n.email) THEN 'same'
    WHEN pg_catalog.lower(v_account) IS DISTINCT FROM pg_catalog.lower(n.pending_email) THEN 'prove_new'
    WHEN n.old_told_at IS NULL THEN 'tell_old'
    WHEN n.old_told_at + interval '7 days' > pg_catalog.clock_timestamp() THEN 'waiting'
    ELSE 'changed'
  END;
  IF v_status IN ('kept', 'same', 'prove_new') AND n.pending_email IS NOT NULL THEN
    UPDATE public.own_number_notice_addresses
       SET pending_email = NULL, pending_proof_id = NULL, old_told_at = NULL, updated_at = pg_catalog.clock_timestamp()
     WHERE owner_id = p_owner_id;
  ELSIF v_status = 'changed' THEN
    UPDATE public.own_number_notice_addresses
       SET email = pending_email, proof_id = pending_proof_id, pending_email = NULL, pending_proof_id = NULL,
           old_told_at = NULL, updated_at = pg_catalog.clock_timestamp()
     WHERE owner_id = p_owner_id;
    INSERT INTO public.own_number_audit (action, actor) VALUES ('notice_changed', p_owner_id::text);
  END IF;
  RETURN pg_catalog.jsonb_build_object('status', v_status, 'old_email', n.email, 'account_email', v_account);
END;
$$;

-- Called after the old address was emailed about p_new_email. The 7 days start now.
CREATE FUNCTION public.own_number_notice_old_told(p_owner_id uuid, p_new_email text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.own_number_notice_addresses
     SET old_told_at = pg_catalog.clock_timestamp(), updated_at = pg_catalog.clock_timestamp()
   WHERE owner_id = p_owner_id AND old_told_at IS NULL
     AND pg_catalog.lower(pending_email) = pg_catalog.lower(pg_catalog.btrim(p_new_email));
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION private.own_number_mode_allows(uuid), private.own_number_usable_email(uuid),
  private.own_number_shop_refusal(uuid, uuid), private.own_number_number_refusal(uuid, text, text),
  private.own_number_set_mode(text, text, text, uuid, timestamptz),
  public.own_number_precheck(uuid, uuid),
  public.own_number_start_attempt(uuid, uuid, text, text, text, text, timestamptz, text, text),
  public.own_number_connect(uuid, uuid, uuid, uuid),
  public.own_number_refresh(uuid, uuid, uuid, text, text, text, text, text, timestamptz),
  public.own_number_take(text, integer, interval),
  public.own_number_notice_prove(uuid, text, text, uuid), public.own_number_notice_sync(uuid), public.own_number_notice_old_told(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.own_number_precheck(uuid, uuid),
  public.own_number_start_attempt(uuid, uuid, text, text, text, text, timestamptz, text, text),
  public.own_number_connect(uuid, uuid, uuid, uuid),
  public.own_number_refresh(uuid, uuid, uuid, text, text, text, text, text, timestamptz),
  public.own_number_take(text, integer, interval),
  public.own_number_notice_prove(uuid, text, text, uuid), public.own_number_notice_sync(uuid), public.own_number_notice_old_told(uuid, text)
  TO service_role;

-- ── Verification ──
DO $$
DECLARE
  r record;
  v_role text;
  v_tables integer := 0;
  v_functions integer := 0;
BEGIN
  FOR r IN SELECT c.oid, c.relname, c.relrowsecurity FROM pg_class c
            WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname LIKE 'own\_number\_%' LOOP
    v_tables := v_tables + 1;
    IF NOT r.relrowsecurity THEN RAISE EXCEPTION 'M565: RLS is off on %', r.relname; END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF has_table_privilege(v_role, r.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
        RAISE EXCEPTION 'M565: % has a right on %', v_role, r.relname;
      END IF;
    END LOOP;
    IF has_table_privilege('service_role', r.oid, 'DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_table_privilege('service_role', r.oid, 'INSERT, UPDATE') IS DISTINCT FROM (r.relname = 'own_number_health')
       OR has_table_privilege('service_role', r.oid, 'SELECT') IS DISTINCT FROM (r.relname IN (
            'own_number_connect_mode', 'own_number_attempts', 'own_number_notice_addresses', 'own_number_health')) THEN
      RAISE EXCEPTION 'M565: service_role rights are wrong on %', r.relname;
    END IF;
  END LOOP;
  IF v_tables <> 8 THEN RAISE EXCEPTION 'M565: expected 8 tables, found %', v_tables; END IF;

  FOR r IN SELECT p.oid, p.proname, p.prosecdef, p.proconfig, n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname IN ('public', 'private') AND p.proname LIKE 'own\_number\_%' LOOP
    v_functions := v_functions + 1;
    IF r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] OR r.prosecdef IS DISTINCT FROM (r.nspname = 'public') THEN
      RAISE EXCEPTION 'M565: % has the wrong search_path or security', r.proname;
    END IF;
    IF has_function_privilege('anon', r.oid, 'EXECUTE') OR has_function_privilege('authenticated', r.oid, 'EXECUTE')
       OR has_function_privilege('service_role', r.oid, 'EXECUTE') IS DISTINCT FROM (r.nspname = 'public') THEN
      RAISE EXCEPTION 'M565: EXECUTE on % is wrong', r.proname;
    END IF;
  END LOOP;
  IF v_functions <> 13 THEN RAISE EXCEPTION 'M565: expected 13 functions, found %', v_functions; END IF;

  IF (SELECT mode FROM public.own_number_connect_mode) IS DISTINCT FROM 'off' THEN
    RAISE EXCEPTION 'M565: the mode must start off';
  END IF;
END $$;

COMMIT;
