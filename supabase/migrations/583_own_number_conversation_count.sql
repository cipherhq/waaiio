-- M583: conversations on a shop's own WhatsApp number (own-number S4 part C, points 15 and 24).
--
-- Owner decision: a shop on its own number has no monthly conversation limit, and its own-number
-- conversations never count toward the limit, even after it leaves the number in the same month.
--
-- §1. conversation_usage.own_number_conversation_count: the part of conversation_count that was counted
--     while the shop was on its own number. NOT NULL DEFAULT 0, so every existing row and every insert
--     that does not name it reads 0. conversation_count keeps counting everything, as today.
-- §2. private.own_number_in_use(shop): THE rule, in one place, used by both §3 and §4. From the shop's
--     live row (the M564 rule, never wa_method alone and never a value from the app): the shop's channel
--     pointer (assigned_channel_id, else whatsapp_channel_id) names a row that is active, belongs to this
--     shop, is dedicated + embedded_signup, has a phone_number_id and its own non-blank key, and has no
--     retirement record (own_number_retirements, which the app cannot read). Shared, waaiio_hosted, null
--     method, a row without a key, another shop's row, an inactive row and a retired row are all "no".
--     STABLE, SECURITY DEFINER, search_path '', schema-qualified names; EXECUTE for service_role only.
-- §3. public.svc_own_number_in_use(shop): SECURITY INVOKER wrapper (M571 svc_ pattern) so the limit check
--     (checkConversationLimit, service client) asks the database the same question. service_role only.
-- §4. increment_message_usage: the M081 body plus one decision at counting time, for a new conversation
--     only: if §2 says yes, the own count rises with the total. Same signature and return type, so the
--     running app calls it unchanged. inbound/outbound/template counts are unchanged. A drift guard
--     replaces only the known M081 + M193 definition or this file's own (so the file applies twice).
--
-- DB-002: M081 created increment_message_usage and M193 set search_path = public by ALTER FUNCTION; a replace would drop
-- that, so SECURITY DEFINER and SET search_path are restated here (search_path '' with every name
-- schema-qualified, as M564/M565). The ACL is M351's (service_role only) and is restated. No digest()
-- or extension call (DB-001 and DB-006 do not apply). No RLS, policy or table-grant change: the new
-- column has the table's existing grants, and the owner and admin read policies cover it.
--
-- No money, fee, payout, messaging-credit or charging change. check_conversation_limit (M081/M095) is
-- not touched. Applies twice with the same result.
--
-- ROLLBACK: docs/ops/583-own-number-conversation-count-rollback.sql, as a reviewed migration. Read its header
-- first: revert the app part first; dropping the column loses this month's own-number counts.
BEGIN;

-- §1
ALTER TABLE public.conversation_usage
  ADD COLUMN IF NOT EXISTS own_number_conversation_count integer NOT NULL DEFAULT 0;
COMMENT ON COLUMN public.conversation_usage.own_number_conversation_count IS
  'Part of conversation_count counted while the shop was on its own WhatsApp number (decided by increment_message_usage, M583). Not limited.';

-- §2
CREATE OR REPLACE FUNCTION private.own_number_in_use(p_business_id uuid) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.businesses b
      JOIN public.whatsapp_channels c ON c.id = COALESCE(b.assigned_channel_id, b.whatsapp_channel_id)
     WHERE b.id = p_business_id
       AND c.business_id = p_business_id
       AND c.is_active
       AND c.channel_type = 'dedicated'
       AND c.connection_method = 'embedded_signup'
       AND c.phone_number_id IS NOT NULL
       AND pg_catalog.btrim(COALESCE(c.meta_access_token, '')) <> ''
       AND NOT EXISTS (SELECT 1 FROM public.own_number_retirements r WHERE r.channel_id = c.id)
  );
$$;
REVOKE ALL ON FUNCTION private.own_number_in_use(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.own_number_in_use(uuid) TO service_role;

-- §3
CREATE OR REPLACE FUNCTION public.svc_own_number_in_use(p_business_id uuid) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $$ SELECT private.own_number_in_use(p_business_id) $$;
REVOKE ALL ON FUNCTION public.svc_own_number_in_use(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_own_number_in_use(uuid) TO service_role;

-- §4. Drift guard: replace only the known M081 + M193 definition, or this file's own (second run).
--     34013b33… = M081 body with M193's search_path = public; ff0f9f3f… = this file's definition.
DO $$
DECLARE
  v_md5 text := pg_catalog.md5(pg_catalog.pg_get_functiondef('public.increment_message_usage(uuid,text,boolean)'::regprocedure));
BEGIN
  IF v_md5 NOT IN ('34013b33c0ecc551c62da5e8a132c329', 'ff0f9f3f4a1f81396c017f2313301579') THEN
    RAISE EXCEPTION 'M583 increment_message_usage source drift (%)', v_md5;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.increment_message_usage(
  p_business_id uuid,
  p_direction text,       -- 'inbound', 'outbound', or 'template'
  p_is_new_conversation boolean DEFAULT false
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_month text := pg_catalog.to_char(pg_catalog.now(), 'YYYY-MM');
  v_own boolean := false;
BEGIN
  -- M583 begin: is the shop on its own number right now? Only a new conversation needs the answer.
  IF p_is_new_conversation THEN
    v_own := private.own_number_in_use(p_business_id);
  END IF;
  -- M583 end

  INSERT INTO public.conversation_usage (
    business_id, month_key,
    conversation_count,
    own_number_conversation_count,
    inbound_count,
    outbound_count,
    template_count,
    last_message_at
  ) VALUES (
    p_business_id, v_month,
    CASE WHEN p_is_new_conversation THEN 1 ELSE 0 END,
    CASE WHEN p_is_new_conversation AND v_own THEN 1 ELSE 0 END,
    CASE WHEN p_direction = 'inbound' THEN 1 ELSE 0 END,
    CASE WHEN p_direction = 'outbound' THEN 1 ELSE 0 END,
    CASE WHEN p_direction = 'template' THEN 1 ELSE 0 END,
    pg_catalog.now()
  )
  ON CONFLICT (business_id, month_key)
  DO UPDATE SET
    conversation_count = public.conversation_usage.conversation_count +
      CASE WHEN p_is_new_conversation THEN 1 ELSE 0 END,
    own_number_conversation_count = public.conversation_usage.own_number_conversation_count +
      CASE WHEN p_is_new_conversation AND v_own THEN 1 ELSE 0 END,
    inbound_count = public.conversation_usage.inbound_count +
      CASE WHEN p_direction = 'inbound' THEN 1 ELSE 0 END,
    outbound_count = public.conversation_usage.outbound_count +
      CASE WHEN p_direction = 'outbound' THEN 1 ELSE 0 END,
    template_count = public.conversation_usage.template_count +
      CASE WHEN p_direction = 'template' THEN 1 ELSE 0 END,
    last_message_at = pg_catalog.now(),
    updated_at = pg_catalog.now();
END;
$$;

REVOKE ALL ON FUNCTION public.increment_message_usage(uuid, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.increment_message_usage(uuid, text, boolean) FROM anon;
REVOKE ALL ON FUNCTION public.increment_message_usage(uuid, text, boolean) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.increment_message_usage(uuid, text, boolean) TO service_role;

-- ── Verification ──
DO $$
DECLARE
  v_fn record;
  v_col record;
  v_role text;
BEGIN
  SELECT attnotnull, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS dflt, pg_catalog.format_type(a.atttypid, a.atttypmod) AS typ
    INTO v_col
    FROM pg_catalog.pg_attribute a
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid = 'public.conversation_usage'::regclass AND a.attname = 'own_number_conversation_count' AND NOT a.attisdropped;
  IF NOT FOUND OR NOT v_col.attnotnull OR v_col.dflt IS DISTINCT FROM '0' OR v_col.typ IS DISTINCT FROM 'integer' THEN
    RAISE EXCEPTION 'M583: own_number_conversation_count is wrong (%)', v_col;
  END IF;

  SELECT p.prosecdef, p.proconfig, p.prosrc, pg_catalog.pg_get_function_result(p.oid) AS result
    INTO v_fn
    FROM pg_catalog.pg_proc p
   WHERE p.oid = 'public.increment_message_usage(uuid, text, boolean)'::regprocedure;
  IF NOT v_fn.prosecdef OR v_fn.proconfig IS DISTINCT FROM ARRAY['search_path=""']
     OR v_fn.result IS DISTINCT FROM 'void' OR v_fn.prosrc NOT LIKE '%M583 begin%' THEN
    RAISE EXCEPTION 'M583: increment_message_usage is wrong (definer %, config %, result %)', v_fn.prosecdef, v_fn.proconfig, v_fn.result;
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'increment_message_usage') <> 1 THEN
    RAISE EXCEPTION 'M583: more than one increment_message_usage';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF pg_catalog.has_function_privilege(v_role, 'public.increment_message_usage(uuid, text, boolean)', 'EXECUTE') THEN
      RAISE EXCEPTION 'M583: % can execute increment_message_usage', v_role;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
              WHERE p.oid = 'public.increment_message_usage(uuid, text, boolean)'::regprocedure AND a.grantee = 0) THEN
    RAISE EXCEPTION 'M583: PUBLIC can execute increment_message_usage';
  END IF;
  IF NOT pg_catalog.has_function_privilege('service_role', 'public.increment_message_usage(uuid, text, boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M583: service_role lost increment_message_usage';
  END IF;
  IF v_fn.prosrc NOT LIKE '%private.own_number_in_use(p_business_id)%' THEN
    RAISE EXCEPTION 'M583: increment_message_usage does not use private.own_number_in_use';
  END IF;

  -- The rule function and its wrapper.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'private.own_number_in_use(uuid)'::regprocedure
                  AND p.prosecdef AND p.provolatile = 's' AND p.proconfig = ARRAY['search_path=""']
                  AND p.prosrc LIKE '%own_number_retirements%' AND p.prosrc LIKE '%embedded_signup%') THEN
    RAISE EXCEPTION 'M583: private.own_number_in_use is wrong';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'public.svc_own_number_in_use(uuid)'::regprocedure
                  AND NOT p.prosecdef AND p.provolatile = 's' AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    RAISE EXCEPTION 'M583: public.svc_own_number_in_use is wrong';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF pg_catalog.has_function_privilege(v_role, 'private.own_number_in_use(uuid)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(v_role, 'public.svc_own_number_in_use(uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'M583: % can execute the own-number rule', v_role;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
              WHERE p.oid IN ('private.own_number_in_use(uuid)'::regprocedure, 'public.svc_own_number_in_use(uuid)'::regprocedure)
                AND a.grantee = 0) THEN
    RAISE EXCEPTION 'M583: PUBLIC can execute the own-number rule';
  END IF;
  IF NOT pg_catalog.has_function_privilege('service_role', 'public.svc_own_number_in_use(uuid)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', 'private.own_number_in_use(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M583: service_role cannot execute the own-number rule';
  END IF;
END;
$$;

COMMIT;
