-- M612: Reconnect accepts the shop's own number under a new Meta account, and the objects for republishing its
-- WhatsApp forms (#1336 r9, Owner-approved 2026-12-10).
--
-- After the Waaiio app is removed in Meta and the owner reconnects, Meta returns the same phone number id and digits
-- under a new per-partner Messaging Account (a new waba_id). M565 public.own_number_refresh refused that
-- (number_mismatch). Owner decision 2026-12-10: accept the new account when the number is the same.
--
-- §1. public.own_number_refresh (M565; no later migration replaced it): same signature, attributes and grants.
--     The phone id and digits must still match the stored row; they are the anchor. p_waba_id may now differ from
--     the stored waba_id only when (a) it is 1-64 digits, (b) no channel of another business uses it (active, or
--     left with its key not erased and still inside usable_until: the waba_in_use shape of M596
--     own_number_keys_to_erase), and (c) no open attempt (pending, validating, ready) of another business has it.
--     A stored NULL waba_id is still a mismatch. When the account changes, the same UPDATE stores it and the audit
--     row carries {"from_waba_id", "to_waba_id"}; when it is equal, behaviour and audit are as before (details
--     default '{}'). The owner, shop, connected, key_missing and key_changed checks are unchanged. A move first takes
--     a transaction advisory lock on hashtextextended('own_number_waba:' || p_waba_id, 0), so two shops moving onto
--     the same new account at once are serialized and the second is refused by check (b). Connect and start-attempt
--     (M565/M596) take no such lock; that residual is recorded on #1336.
-- §2. native_form_publications (M535): auto_retried_at (nullable) and claimed_at (NOT NULL DEFAULT now()). The
--     form retry pass and support's Finish tool use them for the single-attempt guard and the in-flight rule.
--     Table grants, RLS and policies are unchanged.
-- §3. private.own_number_moves(since, business): the Reconnects that changed the account, read from
--     own_number_audit, which keeps no grant for any app role. VOLATILE (it reads clock_timestamp()), SECURITY
--     DEFINER, search_path ''. Returns ids, the two account ids and the time only; nothing for a NULL or
--     more-than-31-day-old p_since; at most 200 rows, oldest first, so a backlog is worked from its oldest move
--     (whose notice deadline comes first) and a later pass reads on from there. public.svc_own_number_moves is its SECURITY INVOKER wrapper (M593/M610 svc_ pattern).
--     EXECUTE on both: service_role only.
--
-- No money, fee, payout or custody change. No extension or digest() call (DB-001, DB-006 not affected). §1 replaces
-- an existing SECURITY DEFINER function with the same attributes, and its grants are re-asserted (DB-002).
-- Release order: M612 before the app that passes a new waba_id. The current app always passes the stored waba_id,
-- so it behaves as before. Rollback: docs/ops/612-own-number-refresh-new-account-rollback.sql.
BEGIN;

-- §1
CREATE OR REPLACE FUNCTION public.own_number_refresh(
  p_business_id uuid, p_owner_id uuid, p_channel_id uuid, p_phone_number text, p_phone_number_id text, p_waba_id text,
  p_old_key text, p_new_key text, p_new_key_expires_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  b record;
  c record;
  v_reason text;
  v_new_account boolean;
BEGIN
  SELECT owner_id, status::text AS status, messaging_suspended INTO b
    FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  SELECT phone_number, phone_number_id, waba_id, meta_access_token INTO c
    FROM public.whatsapp_channels
   WHERE id = p_channel_id AND business_id = p_business_id AND channel_type = 'dedicated'
     AND connection_method = 'embedded_signup' AND is_active
     FOR UPDATE;
  -- Two shops moving onto the same new account at once: the second waits here, then sees the first one's row
  -- and is refused. Only taken for a real move (stored account differs and the new id is well formed).
  IF FOUND AND c.waba_id IS NOT NULL AND p_waba_id IS NOT NULL AND c.waba_id <> p_waba_id AND p_waba_id ~ '^[0-9]{1,64}$' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('own_number_waba:' || p_waba_id, 0));
  END IF;
  -- A new Meta account for the same number. Only ever true for a stored, different, well-formed account that no
  -- other business uses or is connecting.
  v_new_account := FOUND AND c.waba_id IS NOT NULL AND p_waba_id IS NOT NULL AND c.waba_id <> p_waba_id
    AND p_waba_id ~ '^[0-9]{1,64}$'
    AND NOT EXISTS (SELECT 1 FROM public.whatsapp_channels o
                      LEFT JOIN public.own_number_retirements ro ON ro.channel_id = o.id
                     WHERE o.waba_id = p_waba_id AND o.business_id IS DISTINCT FROM p_business_id
                       AND (o.is_active OR (ro.channel_id IS NOT NULL AND ro.key_erased_at IS NULL
                                            AND ro.usable_until > pg_catalog.clock_timestamp())))
    AND NOT EXISTS (SELECT 1 FROM public.whatsapp_channel_candidates k
                     WHERE k.waba_id = p_waba_id AND k.business_id IS DISTINCT FROM p_business_id
                       AND k.status IN ('pending', 'validating', 'ready'));
  v_reason := CASE
    WHEN b.owner_id IS NULL OR b.owner_id IS DISTINCT FROM p_owner_id THEN 'not_owner'
    WHEN b.status IS DISTINCT FROM 'active' THEN 'shop_not_active'
    WHEN b.messaging_suspended IS DISTINCT FROM false THEN 'shop_suspended'
    WHEN NOT FOUND OR EXISTS (SELECT 1 FROM public.own_number_retirements WHERE channel_id = p_channel_id) THEN 'not_connected'
    -- NULL on either side is a mismatch.
    WHEN (pg_catalog.regexp_replace(c.phone_number, '[^0-9]', '', 'g') = pg_catalog.regexp_replace(p_phone_number, '[^0-9]', '', 'g')
          AND pg_catalog.regexp_replace(p_phone_number, '[^0-9]', '', 'g') <> ''
          AND c.phone_number_id = p_phone_number_id AND (c.waba_id = p_waba_id OR v_new_account)) IS DISTINCT FROM true THEN 'number_mismatch'
    WHEN pg_catalog.btrim(coalesce(p_new_key, '')) = '' THEN 'key_missing'
    WHEN c.meta_access_token IS DISTINCT FROM p_old_key THEN 'key_changed'
  END;
  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'own_number:%', v_reason;
  END IF;

  IF v_new_account THEN
    UPDATE public.whatsapp_channels
       SET meta_access_token = p_new_key, meta_token_expires_at = p_new_key_expires_at, waba_id = p_waba_id,
           updated_at = pg_catalog.now()
     WHERE id = p_channel_id;
  ELSE
    UPDATE public.whatsapp_channels
       SET meta_access_token = p_new_key, meta_token_expires_at = p_new_key_expires_at, updated_at = pg_catalog.now()
     WHERE id = p_channel_id;
  END IF;
  -- The owner just signed in at Meta for this number, so a blocked mark is cleared; the daily check
  -- marks it again if Meta still refuses.
  UPDATE public.own_number_health
     SET status = 'ok', reason_code = NULL, since = pg_catalog.clock_timestamp(), updated_at = pg_catalog.clock_timestamp()
   WHERE channel_id = p_channel_id AND status <> 'ok';
  IF v_new_account THEN
    INSERT INTO public.own_number_audit (action, business_id, channel_id, actor, details)
      VALUES ('refresh', p_business_id, p_channel_id, p_owner_id::text,
              pg_catalog.jsonb_build_object('from_waba_id', c.waba_id, 'to_waba_id', p_waba_id));
  ELSE
    INSERT INTO public.own_number_audit (action, business_id, channel_id, actor)
      VALUES ('refresh', p_business_id, p_channel_id, p_owner_id::text);
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'channel_id', p_channel_id,
    'notice_address_missing', NOT EXISTS (SELECT 1 FROM public.own_number_notice_addresses WHERE owner_id = p_owner_id));
END;
$$;
REVOKE ALL ON FUNCTION public.own_number_refresh(uuid, uuid, uuid, text, text, text, text, text, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.own_number_refresh(uuid, uuid, uuid, text, text, text, text, text, timestamptz) TO service_role;

-- §2
ALTER TABLE public.native_form_publications ADD COLUMN IF NOT EXISTS auto_retried_at timestamptz;
ALTER TABLE public.native_form_publications ADD COLUMN IF NOT EXISTS claimed_at timestamptz NOT NULL DEFAULT now();

-- §3
CREATE OR REPLACE FUNCTION private.own_number_moves(p_since timestamptz, p_business_id uuid)
RETURNS TABLE (audit_id uuid, business_id uuid, channel_id uuid, from_waba_id text, to_waba_id text, moved_at timestamptz)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT a.id, a.business_id, a.channel_id, a.details ->> 'from_waba_id', a.details ->> 'to_waba_id', a.created_at
    FROM public.own_number_audit a
   WHERE a.action = 'refresh'
     AND a.details ? 'from_waba_id' AND a.details ? 'to_waba_id'
     AND p_since IS NOT NULL AND p_since >= pg_catalog.clock_timestamp() - interval '31 days'
     AND a.created_at >= p_since
     AND (p_business_id IS NULL OR a.business_id = p_business_id)
   ORDER BY a.created_at, a.id
   LIMIT 200
$$;
REVOKE ALL ON FUNCTION private.own_number_moves(timestamptz, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.own_number_moves(timestamptz, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.svc_own_number_moves(p_since timestamptz, p_business_id uuid DEFAULT NULL)
RETURNS TABLE (audit_id uuid, business_id uuid, channel_id uuid, from_waba_id text, to_waba_id text, moved_at timestamptz)
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $$ SELECT * FROM private.own_number_moves(p_since, p_business_id) $$;
REVOKE ALL ON FUNCTION public.svc_own_number_moves(timestamptz, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_own_number_moves(timestamptz, uuid) TO service_role;

-- Verify the final state.
DO $$
DECLARE
  v_role text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                  WHERE p.oid = 'public.own_number_refresh(uuid, uuid, uuid, text, text, text, text, text, timestamptz)'::regprocedure
                    AND p.prosecdef AND p.provolatile = 'v' AND p.proconfig = ARRAY['search_path=""']
                    AND pg_catalog.pg_get_function_result(p.oid) = 'jsonb'
                    AND p.prosrc LIKE '%v_new_account%' AND p.prosrc LIKE '%from_waba_id%'
                    AND p.prosrc LIKE '%own_number_waba:%') THEN
    RAISE EXCEPTION 'M612: public.own_number_refresh is wrong';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'private.own_number_moves(timestamptz, uuid)'::regprocedure
                  AND p.prosecdef AND p.provolatile = 'v' AND p.proconfig = ARRAY['search_path=""']
                  AND p.prosrc LIKE '%public.own_number_audit%' AND p.prosrc LIKE '%LIMIT 200%') THEN
    RAISE EXCEPTION 'M612: private.own_number_moves is wrong';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'public.svc_own_number_moves(timestamptz, uuid)'::regprocedure
                  AND NOT p.prosecdef AND p.provolatile = 'v' AND p.proconfig = ARRAY['search_path=public, pg_temp']
                  AND p.prosrc LIKE '%private.own_number_moves(p_since, p_business_id)%') THEN
    RAISE EXCEPTION 'M612: public.svc_own_number_moves is wrong';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE (n.nspname, p.proname) IN (('public', 'own_number_refresh'), ('private', 'own_number_moves'), ('public', 'svc_own_number_moves'))) <> 3 THEN
    RAISE EXCEPTION 'M612: more than one overload';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF pg_catalog.has_function_privilege(v_role, 'public.own_number_refresh(uuid, uuid, uuid, text, text, text, text, text, timestamptz)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(v_role, 'private.own_number_moves(timestamptz, uuid)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(v_role, 'public.svc_own_number_moves(timestamptz, uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'M612: % can execute an own-number function', v_role;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
              WHERE p.oid IN ('public.own_number_refresh(uuid, uuid, uuid, text, text, text, text, text, timestamptz)'::regprocedure,
                              'private.own_number_moves(timestamptz, uuid)'::regprocedure,
                              'public.svc_own_number_moves(timestamptz, uuid)'::regprocedure)
                AND a.grantee = 0) THEN
    RAISE EXCEPTION 'M612: PUBLIC can execute an own-number function';
  END IF;
  IF NOT pg_catalog.has_function_privilege('service_role', 'public.own_number_refresh(uuid, uuid, uuid, text, text, text, text, text, timestamptz)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', 'private.own_number_moves(timestamptz, uuid)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', 'public.svc_own_number_moves(timestamptz, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M612: service_role cannot execute an own-number function';
  END IF;
  -- The audit table stays unreadable to every app role.
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.own_number_audit', 'SELECT') THEN
      RAISE EXCEPTION 'M612: % can read own_number_audit', v_role;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                  WHERE attrelid = 'public.native_form_publications'::regclass AND attname = 'auto_retried_at'
                    AND NOT attnotnull AND NOT atthasdef AND NOT attisdropped
                    AND atttypid = 'timestamptz'::regtype) THEN
    RAISE EXCEPTION 'M612: native_form_publications.auto_retried_at is wrong';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                  WHERE attrelid = 'public.native_form_publications'::regclass AND attname = 'claimed_at'
                    AND attnotnull AND atthasdef AND NOT attisdropped
                    AND atttypid = 'timestamptz'::regtype) THEN
    RAISE EXCEPTION 'M612: native_form_publications.claimed_at is wrong';
  END IF;
END;
$$;

COMMIT;
