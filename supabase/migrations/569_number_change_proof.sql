-- M569: own number, the inbound proof of a number change (own-number plan r5 section 6.3, slice S8).
--
-- An owner who changes to a new number sends it one message from another phone. Meta delivers it to Waaiio's
-- webhook; that shows that messages to the new number arrive here before the old number is given up.
--
--   private.number_change_open            is this a change that is still waiting; no app role
--   public.number_change_message_seen     a message reached this Meta phone id; records the time only
--   public.number_change_ready            validating -> ready, only after that time was recorded
--   public.number_change_returns          is that number still in this shop's 30-day pass; its sender then gets a reply
--
-- service_role only (SECURITY DEFINER, search_path ''; nothing for anon or authenticated). No table, column,
-- policy or grant is changed, and no existing function. No phone, message id or text is stored: the only write
-- of the first function is own_number_attempts.inbound_seen_at (M565), which no app role can write.
--
-- A change lives 24 hours whatever its stored end says. Only an attempt of kind 'change' counts, so a first
-- connect is not touched, and only a Meta phone id of exactly one open attempt on a number that is free for that
-- shop (the M565 rule that connect uses), so a number in use is not touched.
--
-- For the S7 function that makes the change: check under its own locks that kind is 'change', that
-- inbound_seen_at is set and private.number_change_open; service_role can write the attempt's status itself.
-- Lock order: shop, attempt. Depends on M565. Nothing calls these yet, so applying it changes nothing.
-- ROLLBACK: docs/ops/569-number-change-proof-rollback.sql, as a reviewed migration.
BEGIN;

-- An owner transfer ends it: the one who started it must still own the shop.
CREATE FUNCTION private.number_change_open(p_attempt_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.whatsapp_channel_candidates c
      JOIN public.own_number_attempts a ON a.attempt_id = c.id
      JOIN public.businesses b ON b.id = c.business_id AND b.owner_id = a.initiated_by
     WHERE c.id = p_attempt_id AND a.kind = 'change' AND c.status IN ('validating', 'ready')
       AND c.connection_source = 'embedded_signup' AND c.business_wa_method = 'transfer' AND c.provider = 'meta_cloud'
       AND a.expires_at > pg_catalog.clock_timestamp()
       AND a.created_at > pg_catalog.clock_timestamp() - interval '24 hours');
$$;

-- Called only by the webhook, after the signature check, for a message from a person to a number Waaiio does
-- not use. p_sent_at is Meta's own time of the message. True only when this call recorded the time.
CREATE FUNCTION public.number_change_message_seen(p_phone_number_id text, p_waba_id text, p_sent_at timestamptz) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_ids uuid[];
  a record;
BEGIN
  -- Any other open attempt on the same phone id, of any kind or shop, and nobody's is proved. One without an
  -- end time (old route) counts as open.
  SELECT pg_catalog.array_agg(c.id) INTO v_ids
    FROM public.whatsapp_channel_candidates c
    LEFT JOIN public.own_number_attempts s ON s.attempt_id = c.id
   WHERE c.phone_number_id = p_phone_number_id AND c.status IN ('pending', 'validating', 'ready')
     AND (s.attempt_id IS NULL OR s.expires_at > pg_catalog.clock_timestamp());
  IF pg_catalog.cardinality(v_ids) IS DISTINCT FROM 1 THEN
    RETURN false;
  END IF;
  SELECT c.id, c.business_id, c.status, c.phone_number_normalized, c.phone_number_id, c.waba_id, s.created_at
    INTO a
    FROM public.whatsapp_channel_candidates c
    JOIN public.own_number_attempts s ON s.attempt_id = c.id
   WHERE c.id = v_ids[1] FOR UPDATE OF c;
  -- Meta's time has whole seconds. A message from before the attempt (also one delivered again) is no proof.
  IF NOT FOUND OR a.status IS DISTINCT FROM 'validating'
     OR a.phone_number_id IS DISTINCT FROM p_phone_number_id OR a.waba_id IS DISTINCT FROM p_waba_id
     OR (p_sent_at >= pg_catalog.date_trunc('second', a.created_at)) IS DISTINCT FROM true
     OR NOT private.number_change_open(a.id)
     OR private.own_number_number_refusal(a.business_id, a.phone_number_normalized, a.phone_number_id) IS NOT NULL THEN
    RETURN false;
  END IF;
  UPDATE public.own_number_attempts SET inbound_seen_at = pg_catalog.clock_timestamp()
   WHERE attempt_id = a.id AND inbound_seen_at IS NULL;
  RETURN FOUND;
END;
$$;

-- Safe to ask again: true while the attempt is ready.
CREATE FUNCTION public.number_change_ready(p_attempt_id uuid, p_business_id uuid, p_owner_id uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.businesses WHERE id = p_business_id AND owner_id = p_owner_id FOR SHARE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.whatsapp_channel_candidates c
    JOIN public.own_number_attempts s ON s.attempt_id = c.id
   WHERE c.id = p_attempt_id AND c.business_id = p_business_id AND s.inbound_seen_at IS NOT NULL
     FOR UPDATE OF c;
  IF NOT FOUND OR NOT private.number_change_open(p_attempt_id) THEN
    RETURN false;
  END IF;
  UPDATE public.whatsapp_channel_candidates SET status = 'ready', updated_at = pg_catalog.now()
   WHERE id = p_attempt_id AND status = 'validating';
  RETURN true;
END;
$$;

-- A shop may go back to a number it left (r5 6.2). Only while the number's 30-day pass is live (r5 6.1: left or
-- changed, not after the pass, not with the key erased, and the same Meta phone id that the pass answers on) does
-- the sender get the "has moved" reply, so only then is the page's no-reply line hidden. Writes nothing; the
-- retirements are not readable by the app.
CREATE FUNCTION public.number_change_returns(p_attempt_id uuid, p_business_id uuid, p_owner_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.whatsapp_channel_candidates c
      JOIN public.own_number_attempts a ON a.attempt_id = c.id AND a.kind = 'change' AND a.initiated_by = p_owner_id
      JOIN public.businesses b ON b.id = c.business_id AND b.owner_id = p_owner_id
      JOIN public.own_number_retirements r ON r.business_id = c.business_id AND r.phone_number_id = c.phone_number_id
       AND r.reason IN ('own_number_leave', 'own_number_change') AND r.key_erased_at IS NULL
       AND r.usable_until > pg_catalog.clock_timestamp()
     WHERE c.id = p_attempt_id AND c.business_id = p_business_id);
$$;

REVOKE ALL ON FUNCTION private.number_change_open(uuid), public.number_change_message_seen(text, text, timestamptz),
  public.number_change_ready(uuid, uuid, uuid), public.number_change_returns(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.number_change_message_seen(text, text, timestamptz),
  public.number_change_ready(uuid, uuid, uuid), public.number_change_returns(uuid, uuid, uuid) TO service_role;

-- ── Verification ──
DO $$
DECLARE
  r record;
  v_functions integer := 0;
BEGIN
  FOR r IN SELECT p.oid, p.proname, p.prosecdef, p.proconfig, n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname IN ('public', 'private') AND p.proname LIKE 'number\_change\_%' LOOP
    v_functions := v_functions + 1;
    IF r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] OR r.prosecdef IS DISTINCT FROM (r.nspname = 'public') THEN
      RAISE EXCEPTION 'M569: % has the wrong search_path or security', r.proname;
    END IF;
    IF has_function_privilege('anon', r.oid, 'EXECUTE') OR has_function_privilege('authenticated', r.oid, 'EXECUTE')
       OR has_function_privilege('service_role', r.oid, 'EXECUTE') IS DISTINCT FROM (r.nspname = 'public') THEN
      RAISE EXCEPTION 'M569: EXECUTE on % is wrong', r.proname;
    END IF;
  END LOOP;
  IF v_functions <> 4 THEN RAISE EXCEPTION 'M569: expected 4 functions, found %', v_functions; END IF;
END $$;

COMMIT;
