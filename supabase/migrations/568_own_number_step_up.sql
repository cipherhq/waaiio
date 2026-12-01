-- M568: own number, the emailed code before connecting again, changing or leaving a number
-- (own-number plan r5 with Owner amendment 1, 2026-12-01, slice S7b).
--
-- The code goes only to the address the owner proved to Waaiio (own_number_notice_addresses.email). First
-- connect and refresh need none. Nothing here connects, changes or leaves a number: the functions that do
-- (slice S7) call private.own_number_step_up_consume in their own transaction, so a refusal undoes everything.
--
-- §1. own_number_step_ups: one row per code. Bound to owner, session, shop, action, target, what the target
--     was, and the address it went to; 5 minutes; 5 tries; used once. Only a keyed hash of the code, no email.
--     RLS on, no policy, no right for any app role, service_role included. Plain uuids, no foreign keys.
-- §2. private helpers, no app role:
--       own_number_step_up_state     who and what is allowed now; locks the shop and the stored address
--       own_number_step_up_consume   uses a confirmed code once; for the S7 functions
-- §3. service_role functions (SECURITY DEFINER, search_path ''; nothing for anon or authenticated):
--       own_number_step_up_start     stores the hash and returns the address to send to
--       own_number_step_up_sent      the provider accepted the email; before this the code cannot be used
--       own_number_step_up_confirm   counts the try, then compares
--
-- Support only: no stored address, or the number was connected before the owner's address was stored, or it
-- was taken back after a theft. The connect time is the 'connect' record of that number in own_number_audit,
-- which only own_number_connect writes (a refresh writes 'refresh'); a number without one is older than any
-- address. The address time is the row's created_at, set by the first proof and never changed after it.
-- The S7 functions must write action 'connect' for a number they connect.
--
-- For the S7 functions: lock shop, attempt, number, channel and mode row first (the M565 order) and check them
-- again, then use the code, and only then retire or promote anything, all in one transaction. The helper
-- here locks the shop and the stored address only; what it reads of the attempt, channel and mode is safe
-- to act on only under the caller's locks. A number must never be connected again on its retired row.
--
-- Lock order here: shop, stored address, step-up. Depends on M565. Reads auth.sessions as M439 and M538 do.
-- Nothing existing is changed. ROLLBACK: docs/ops/568-own-number-step-up-rollback.sql, as a reviewed migration.
BEGIN;

-- §1
CREATE TABLE public.own_number_step_ups (
  id               uuid        PRIMARY KEY,
  owner_id         uuid        NOT NULL,
  session_id       uuid        NOT NULL,
  business_id      uuid        NOT NULL,
  action           text        NOT NULL CHECK (action IN ('connect_again', 'change', 'leave')),
  target_id        uuid        NOT NULL,
  target_hash      text        NOT NULL,
  address_proof_id uuid        NOT NULL,
  code_hash        text        NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  tries            integer     NOT NULL DEFAULT 0 CHECK (tries BETWEEN 0 AND 5),
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at       timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '5 minutes'),
  sent_at          timestamptz,
  verified_at      timestamptz,
  consumed_at      timestamptz,
  CONSTRAINT own_number_step_ups_life CHECK (expires_at <= created_at + interval '5 minutes 1 second'),
  CONSTRAINT own_number_step_ups_order CHECK (
    (verified_at IS NULL OR (sent_at IS NOT NULL AND tries > 0)) AND (consumed_at IS NULL OR verified_at IS NOT NULL))
);
CREATE INDEX own_number_step_ups_owner ON public.own_number_step_ups (owner_id, business_id, action);

ALTER TABLE public.own_number_step_ups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.own_number_step_ups FROM PUBLIC, anon, authenticated, service_role;

-- §2
-- {reason} when refused, else {email, proof_id, target_hash, shop}. Called with p_target_id = the number to
-- leave, or the ready attempt to connect again or change to.
CREATE FUNCTION private.own_number_step_up_state(
  p_owner_id uuid, p_session_id uuid, p_business_id uuid, p_action text, p_target_id uuid
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  b record;
  n record;
  v_numbers bigint;
  v_channel uuid;
  v_method text;
  v_digits text;
  v_phone_id text;
  v_waba text;
  v_left text;
  v_connected timestamptz;
  v_reason text;
BEGIN
  SELECT owner_id, status::text AS status, messaging_suspended, name INTO b
    FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  IF NOT FOUND OR b.owner_id IS DISTINCT FROM p_owner_id THEN
    RETURN pg_catalog.jsonb_build_object('reason', 'not_owner');
  END IF;
  IF (p_action IN ('connect_again', 'change', 'leave')) IS DISTINCT FROM true OR p_target_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('reason', 'step_up_invalid');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.sessions s WHERE s.id = p_session_id AND s.user_id = p_owner_id) THEN
    RETURN pg_catalog.jsonb_build_object('reason', 'session_ended');
  END IF;
  SELECT email, proof_id, created_at INTO n
    FROM public.own_number_notice_addresses WHERE owner_id = p_owner_id FOR SHARE;
  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('reason', 'support_only');
  END IF;

  -- The shop's number: the one it has, or for connect_again the last one it had.
  SELECT count(*) INTO v_numbers FROM public.whatsapp_channels c
   WHERE c.business_id = p_business_id AND c.channel_type = 'dedicated'
     AND (c.is_active OR (p_action = 'connect_again'
          AND NOT EXISTS (SELECT 1 FROM public.own_number_retirements r WHERE r.channel_id = c.id)));
  IF p_action = 'connect_again' THEN
    SELECT r.channel_id, r.reason INTO v_channel, v_left
      FROM public.own_number_retirements r
     WHERE r.business_id = p_business_id ORDER BY r.retired_at DESC, r.channel_id LIMIT 1;
    v_reason := CASE WHEN NOT FOUND AND v_numbers = 0 THEN 'not_connected'
                     WHEN NOT FOUND OR v_numbers > 0 OR v_left = 'own_number_theft' THEN 'support_only' END;
  ELSE
    SELECT c.id, pg_catalog.regexp_replace(c.phone_number, '[^0-9]', '', 'g'), c.phone_number_id, c.waba_id, c.connection_method
      INTO v_channel, v_digits, v_phone_id, v_waba, v_method
      FROM public.whatsapp_channels c
     WHERE c.business_id = p_business_id AND c.channel_type = 'dedicated' AND c.is_active;
    v_reason := CASE WHEN NOT FOUND THEN 'not_connected'
                     WHEN v_numbers <> 1 OR v_method IS DISTINCT FROM 'embedded_signup'
                       OR EXISTS (SELECT 1 FROM public.own_number_retirements r WHERE r.channel_id = v_channel) THEN 'support_only' END;
  END IF;
  IF v_reason IS NULL THEN
    SELECT max(a.created_at) INTO v_connected FROM public.own_number_audit a
     WHERE a.business_id = p_business_id AND a.action = 'connect' AND a.channel_id = v_channel;
    v_reason := CASE
      WHEN (n.created_at < v_connected) IS DISTINCT FROM true THEN 'support_only'
      WHEN p_action = 'leave' AND p_target_id IS DISTINCT FROM v_channel THEN 'not_connected'
      WHEN p_action = 'leave' THEN NULL
      WHEN b.status IS DISTINCT FROM 'active' THEN 'shop_not_active'
      WHEN b.messaging_suspended IS DISTINCT FROM false THEN 'shop_suspended'
      WHEN NOT private.own_number_mode_allows(p_business_id) THEN 'mode_off'
    END;
  END IF;
  IF v_reason IS NULL AND p_action <> 'leave' THEN
    SELECT c.phone_number_normalized, c.phone_number_id, c.waba_id INTO v_digits, v_phone_id, v_waba
      FROM public.whatsapp_channel_candidates c
      JOIN public.own_number_attempts a ON a.attempt_id = c.id
     WHERE c.id = p_target_id AND c.business_id = p_business_id AND c.status = 'ready'
       AND c.connection_source = 'embedded_signup' AND a.initiated_by = p_owner_id
       AND a.kind = CASE p_action WHEN 'change' THEN 'change' ELSE 'again' END
       AND a.expires_at > pg_catalog.clock_timestamp();
    IF NOT FOUND THEN v_reason := 'attempt_not_found'; END IF;
  END IF;
  IF v_reason IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('reason', v_reason);
  END IF;
  RETURN pg_catalog.jsonb_build_object('email', n.email, 'proof_id', n.proof_id, 'shop', b.name,
    -- The number as it is now, and for a change or a new connect the number it becomes.
    'target_hash', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
      pg_catalog.jsonb_build_array(v_channel, v_digits, v_phone_id, v_waba)::text, 'UTF8')), 'hex'));
END;
$$;

-- Raises unless this confirmed code allows exactly this, now. Everything is checked again.
CREATE FUNCTION private.own_number_step_up_consume(
  p_step_up_id uuid, p_owner_id uuid, p_session_id uuid, p_business_id uuid, p_action text, p_target_id uuid
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_state jsonb := private.own_number_step_up_state(p_owner_id, p_session_id, p_business_id, p_action, p_target_id);
BEGIN
  IF v_state ? 'reason' THEN
    RAISE EXCEPTION 'own_number:%', v_state ->> 'reason';
  END IF;
  -- One statement: two callers cannot both use it.
  UPDATE public.own_number_step_ups SET consumed_at = pg_catalog.clock_timestamp()
   WHERE id = p_step_up_id AND owner_id = p_owner_id AND session_id = p_session_id AND business_id = p_business_id
     AND action = p_action AND target_id = p_target_id
     AND target_hash = v_state ->> 'target_hash' AND address_proof_id = (v_state ->> 'proof_id')::uuid
     AND verified_at IS NOT NULL AND consumed_at IS NULL AND expires_at > pg_catalog.clock_timestamp();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'own_number:step_up_invalid';
  END IF;
  INSERT INTO public.own_number_audit (action, business_id, actor, details) VALUES ('step_up_used', p_business_id, p_owner_id::text,
    pg_catalog.jsonb_build_object('step_up_id', p_step_up_id, 'for', p_action, 'target_id', p_target_id));
END;
$$;

-- §3
-- p_id is a new id the app made; p_code_hash is a keyed hash of that id and the code.
CREATE FUNCTION public.own_number_step_up_start(
  p_id uuid, p_owner_id uuid, p_session_id uuid, p_business_id uuid, p_action text, p_target_id uuid, p_code_hash text
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_state jsonb := private.own_number_step_up_state(p_owner_id, p_session_id, p_business_id, p_action, p_target_id);
BEGIN
  IF v_state ? 'reason' THEN
    RAISE EXCEPTION 'own_number:%', v_state ->> 'reason';
  END IF;
  DELETE FROM public.own_number_step_ups WHERE owner_id = p_owner_id AND expires_at < pg_catalog.clock_timestamp() - interval '1 day';
  INSERT INTO public.own_number_step_ups (id, owner_id, session_id, business_id, action, target_id, target_hash, address_proof_id, code_hash)
    VALUES (p_id, p_owner_id, p_session_id, p_business_id, p_action, p_target_id,
            v_state ->> 'target_hash', (v_state ->> 'proof_id')::uuid, p_code_hash);
  RETURN v_state - 'target_hash' - 'proof_id';
END;
$$;

-- A newer code replaces an older one for the same shop and action, confirmed or not.
CREATE FUNCTION public.own_number_step_up_sent(p_id uuid, p_owner_id uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  s record;
BEGIN
  SELECT business_id, action INTO s FROM public.own_number_step_ups WHERE id = p_id AND owner_id = p_owner_id;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.businesses WHERE id = s.business_id FOR UPDATE;
  UPDATE public.own_number_step_ups SET sent_at = pg_catalog.clock_timestamp()
   WHERE id = p_id AND sent_at IS NULL AND expires_at > pg_catalog.clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.own_number_step_ups SET expires_at = pg_catalog.clock_timestamp()
   WHERE owner_id = p_owner_id AND business_id = s.business_id AND action = s.action AND id <> p_id
     AND sent_at IS NOT NULL AND consumed_at IS NULL AND expires_at > pg_catalog.clock_timestamp();
  INSERT INTO public.own_number_audit (action, business_id, actor, details) VALUES ('step_up_sent', s.business_id, p_owner_id::text,
    pg_catalog.jsonb_build_object('step_up_id', p_id, 'for', s.action));
  RETURN true;
END;
$$;

-- The try is counted in the same locked step as the comparison, so tries made at once cannot pass the limit.
-- Both sides are hashed with a fresh random value from the app (p_salt) first, so the comparison time says
-- nothing about the stored hash. Without a real one the answer is no.
CREATE FUNCTION public.own_number_step_up_confirm(
  p_id uuid, p_owner_id uuid, p_session_id uuid, p_business_id uuid, p_code_hash text, p_salt text
) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  s record;
BEGIN
  IF p_code_hash IS NULL OR coalesce(pg_catalog.length(p_salt), 0) < 32 THEN RETURN false; END IF;
  SELECT action, code_hash INTO s FROM public.own_number_step_ups
   WHERE id = p_id AND owner_id = p_owner_id AND session_id = p_session_id AND business_id = p_business_id
     AND sent_at IS NOT NULL AND verified_at IS NULL AND tries < 5 AND expires_at > pg_catalog.clock_timestamp()
     FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.own_number_step_ups SET tries = tries + 1 WHERE id = p_id;
  IF pg_catalog.sha256(pg_catalog.convert_to(p_salt || s.code_hash, 'UTF8'))
     IS DISTINCT FROM pg_catalog.sha256(pg_catalog.convert_to(p_salt || p_code_hash, 'UTF8')) THEN
    RETURN false;
  END IF;
  -- The lock may have been waited for, so the clock is read again.
  UPDATE public.own_number_step_ups SET verified_at = pg_catalog.clock_timestamp()
   WHERE id = p_id AND expires_at > pg_catalog.clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.own_number_audit (action, business_id, actor, details) VALUES ('step_up_verified', p_business_id, p_owner_id::text,
    pg_catalog.jsonb_build_object('step_up_id', p_id, 'for', s.action));
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION
  private.own_number_step_up_state(uuid, uuid, uuid, text, uuid),
  private.own_number_step_up_consume(uuid, uuid, uuid, uuid, text, uuid),
  public.own_number_step_up_start(uuid, uuid, uuid, uuid, text, uuid, text),
  public.own_number_step_up_sent(uuid, uuid),
  public.own_number_step_up_confirm(uuid, uuid, uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.own_number_step_up_start(uuid, uuid, uuid, uuid, text, uuid, text),
  public.own_number_step_up_sent(uuid, uuid),
  public.own_number_step_up_confirm(uuid, uuid, uuid, uuid, text, text)
  TO service_role;

-- ── Verification ──
DO $$
DECLARE
  r record;
  v_role text;
  v_functions integer := 0;
BEGIN
  IF (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.own_number_step_ups'::regclass) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'M568: RLS is off';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_table_privilege(v_role, 'public.own_number_step_ups', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
      RAISE EXCEPTION 'M568: % has a right on own_number_step_ups', v_role;
    END IF;
  END LOOP;
  FOR r IN SELECT p.oid, p.proname, p.prosecdef, p.proconfig, n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname IN ('public', 'private') AND p.proname LIKE 'own\_number\_step\_up\_%' LOOP
    v_functions := v_functions + 1;
    IF r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] OR r.prosecdef IS DISTINCT FROM (r.nspname = 'public') THEN
      RAISE EXCEPTION 'M568: % has the wrong search_path or security', r.proname;
    END IF;
    IF has_function_privilege('anon', r.oid, 'EXECUTE') OR has_function_privilege('authenticated', r.oid, 'EXECUTE')
       OR has_function_privilege('service_role', r.oid, 'EXECUTE') IS DISTINCT FROM (r.nspname = 'public') THEN
      RAISE EXCEPTION 'M568: EXECUTE on % is wrong', r.proname;
    END IF;
  END LOOP;
  IF v_functions <> 5 THEN RAISE EXCEPTION 'M568: expected 5 functions, found %', v_functions; END IF;
END $$;

COMMIT;
