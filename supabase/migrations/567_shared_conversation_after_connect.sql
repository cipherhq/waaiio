-- M567: chats that started on the shared number may finish after a shop connects its own number
-- (own-number plan r5, section 4 item 1, slice S2b "M3").
--
-- Restates public.get_shared_conversation (last defined in M493) with two additions:
--   1. The bound session is also returned when today's rule finds none, and all of this holds: the same
--      session, sender, shop and receiving number as today's rule; the shop now uses its own number
--      (wa_method 'transfer'); its LATEST connect (own_number_audit, action 'connect') was made from this
--      same shared number; the session started before that connect; and less than 24 hours have passed
--      since it. Nothing can bind a new session after the connect: select_shared_conversation is unchanged.
--   2. The answer also says moved: true when the shop this customer last chose here no longer uses a
--      shared number, so the bot can answer an old button without another read. Older app code ignores it.
--
-- Everything else in the body is M493, unchanged. Attributes are repeated (DB-002): SECURITY DEFINER,
-- search_path public (M493 form), plpgsql, volatile. Owner and grants are not touched by CREATE OR
-- REPLACE; the check at the end proves them. No table, policy, grant or other function changes.
--
-- Needs M565 (own_number_audit). Without an audit 'connect' row for the shop, addition 1 finds nothing.
-- Apply before the S2b app code; the current app works unchanged with it.
-- ROLLBACK: docs/ops/567-shared-conversation-after-connect-rollback.sql, as a reviewed migration.
BEGIN;

DO $$ BEGIN
  IF to_regclass('public.own_number_audit') IS NULL THEN
    RAISE EXCEPTION 'M567 needs M565 (own_number_audit) first';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.get_shared_conversation(p_phone text, p_channel_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_binding public.bot_conversation_bindings%ROWTYPE;
  v_session public.bot_sessions%ROWTYPE;
  v_moved boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.whatsapp_channels WHERE id = p_channel_id
    AND channel_type = 'shared' AND is_active AND connection_status = 'active') THEN
    RETURN jsonb_build_object('version', 0);
  END IF;
  SELECT * INTO v_binding FROM public.bot_conversation_bindings
    WHERE whatsapp_number = p_phone AND channel_id = p_channel_id;
  v_moved := EXISTS (SELECT 1 FROM public.businesses WHERE id = v_binding.business_id AND wa_method <> 'shared');
  -- A pending explicit choice takes precedence over an earlier merchant conversation.
  SELECT * INTO v_session FROM public.bot_sessions
    WHERE whatsapp_number = p_phone AND business_id IS NULL AND is_active
      AND expires_at > now() AND current_step IN ('select_business_suggestion', 'greeting', 'directory_search', 'directory_results')
      AND session_data->>'_inbound_channel_id' = p_channel_id::text
      AND session_data->>'_conversation_version' = coalesce(v_binding.version, 0)::text
      AND NOT (session_data ? '_pending_stop' OR session_data ? '_pending_stop_choice')
    LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('version', coalesce(v_binding.version, 0), 'business_id', v_binding.business_id, 'session', to_jsonb(v_session), 'moved', v_moved);
  END IF;
  SELECT s.* INTO v_session FROM public.bot_sessions s
    JOIN public.businesses b ON b.id = s.business_id
    WHERE s.id = v_binding.session_id AND s.business_id = v_binding.business_id AND s.whatsapp_number = p_phone
      AND s.is_active AND s.expires_at > now()
      AND s.session_data->>'_inbound_channel_id' = p_channel_id::text
      AND b.status = 'active' AND b.wa_method = 'shared' AND b.assigned_channel_id = p_channel_id;
  IF NOT FOUND AND v_moved THEN
    -- The shop connected its own number: a chat that started here before may finish, for 24 hours.
    SELECT s.* INTO v_session FROM public.bot_sessions s
      JOIN public.businesses b ON b.id = s.business_id
      JOIN LATERAL (
        SELECT a.created_at, a.details->>'from_channel_id' AS from_channel_id FROM public.own_number_audit a
          WHERE a.business_id = b.id AND a.action = 'connect' ORDER BY a.created_at DESC LIMIT 1) connect ON true
      WHERE s.id = v_binding.session_id AND s.business_id = v_binding.business_id AND s.whatsapp_number = p_phone
        AND s.is_active AND s.expires_at > now()
        AND s.session_data->>'_inbound_channel_id' = p_channel_id::text
        AND b.status = 'active' AND b.wa_method = 'transfer'
        AND connect.from_channel_id = p_channel_id::text
        AND s.created_at < connect.created_at
        AND clock_timestamp() < connect.created_at + interval '24 hours';
  END IF;
  RETURN jsonb_build_object('version', coalesce(v_binding.version, 0), 'business_id', v_binding.business_id,
    'session', CASE WHEN FOUND THEN to_jsonb(v_session) ELSE NULL END, 'moved', v_moved);
END $$;

-- ── Verification: attributes and grants are exactly M493's ──
DO $$
DECLARE
  f record;
BEGIN
  SELECT p.prosecdef, p.proconfig, p.provolatile, p.proacl, p.proowner INTO STRICT f
    FROM pg_proc p WHERE p.oid = 'public.get_shared_conversation(text,uuid)'::regprocedure;
  IF NOT f.prosecdef OR f.proconfig IS DISTINCT FROM ARRAY['search_path=public'] OR f.provolatile <> 'v' THEN
    RAISE EXCEPTION 'M567: get_shared_conversation lost its security, search_path or volatility';
  END IF;
  IF f.proowner IS DISTINCT FROM (SELECT proowner FROM pg_proc
       WHERE oid = 'public.select_shared_conversation(text,uuid,uuid,bigint,uuid,bigint)'::regprocedure) THEN
    RAISE EXCEPTION 'M567: get_shared_conversation has another owner';
  END IF;
  IF has_function_privilege('anon', 'public.get_shared_conversation(text,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.get_shared_conversation(text,uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.get_shared_conversation(text,uuid)', 'EXECUTE')
     OR f.proacl IS NULL
     OR EXISTS (SELECT 1 FROM aclexplode(f.proacl) a WHERE a.grantee = 0) THEN
    RAISE EXCEPTION 'M567: EXECUTE on get_shared_conversation is wrong';
  END IF;
END $$;

COMMIT;
