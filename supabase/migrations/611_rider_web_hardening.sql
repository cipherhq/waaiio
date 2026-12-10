-- M611: rider web hardening (follow-up to slice D, #1334). Rider dispatch stays switched off.
--
-- §1. Index messaging_opt_outs (business_id) WHERE resubscribed_at IS NULL. M599 private.dispatch_rider_barred reads
--     a shop's live opt-outs by business_id; until now no index started with business_id (reviewer A, P2-B).
-- §2. private.rider_barred_shops(phone, business ids) -> uuid[]: the given shops that bar this number, decided by
--     M599 private.dispatch_rider_barred (called, never restated) for each id. The rider page asks this instead of
--     reading whole block and opt-out lists every 15 s (A P2-B, B P3-3, A P3-A). STABLE, SECURITY DEFINER,
--     search_path ''; more than 200 ids or a malformed number is refused
--     with an error (never an empty answer); EXECUTE service_role only. public.svc_rider_barred_shops is its M599-pattern
--     SECURITY INVOKER wrapper, service_role only.
-- §3. private.rider_web_login_start: the same as M599, plus one step before the insert: an unconsumed sign-in row
--     that holds the same code and has expired is closed (consumed_at = now()), so expired codes are released and
--     the unique index rider_web_logins_code (code_hash WHERE consumed_at IS NULL) never fills with dead codes.
--     A row that has not expired is never touched. Limits, checks and the answer are unchanged.
-- §4. private.rider_web_login_prompt_sent: a newer prompt for the same pending sign-in (not confirmed, cancelled,
--     consumed or expired) replaces the stored prompt id, so a rider who sends RIDER LOGIN <code> again gets the
--     prompt again and the newest prompt is the one that answers (B P3-5). The prompt is only ever created for a
--     RIDER LOGIN from the sign-in's own number (M599 rider_web_login_prompt), and the Yes still has to answer the
--     stored prompt from that number (M599 rider_web_login_answer, unchanged).
--
-- §3 and §4 replace M599 functions (DB-002): each restates LANGUAGE, VOLATILE, SECURITY DEFINER and
-- SET search_path = '' exactly as M599 had them, and re-asserts the grants. No digest() or extension call (DB-001,
-- DB-006 do not apply). No table, column, RLS or policy change. No money, fee, payout or custody change.
-- Applies twice with the same result.
--
-- ROLLBACK: docs/ops/611-rider-web-hardening-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- §1
CREATE INDEX IF NOT EXISTS messaging_opt_outs_business_live
  ON public.messaging_opt_outs (business_id) WHERE resubscribed_at IS NULL;

-- §2
CREATE OR REPLACE FUNCTION private.rider_barred_shops(p_phone text, p_business_ids uuid[]) RETURNS uuid[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- Bad input is refused, never read as "no shop bars this number" (the caller sends at most 200 ids a call).
  IF p_phone IS NULL OR p_phone !~ '^[1-9][0-9]{6,14}$' THEN
    RAISE EXCEPTION 'rider_barred_shops: invalid phone' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.cardinality(p_business_ids) > 200 THEN
    RAISE EXCEPTION 'rider_barred_shops: at most 200 shops a call' USING ERRCODE = '22023';
  END IF;
  RETURN (SELECT COALESCE(pg_catalog.array_agg(DISTINCT b.id), ARRAY[]::uuid[])
            FROM pg_catalog.unnest(p_business_ids) AS b(id)
           WHERE b.id IS NOT NULL AND private.dispatch_rider_barred(b.id, p_phone));
END;
$$;
REVOKE ALL ON FUNCTION private.rider_barred_shops(text, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.rider_barred_shops(text, uuid[]) TO service_role;

CREATE OR REPLACE FUNCTION public.svc_rider_barred_shops(p_phone text, p_business_ids uuid[]) RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $$ SELECT private.rider_barred_shops(p_phone, p_business_ids) $$;
REVOKE ALL ON FUNCTION public.svc_rider_barred_shops(text, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_rider_barred_shops(text, uuid[]) TO service_role;

-- §3
CREATE OR REPLACE FUNCTION private.rider_web_login_start(p_phone text, p_code_hash text, p_phrase text, p_browser_hash text, p_ip_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_phone IS NULL OR p_phone !~ '^[1-9][0-9]{6,14}$' THEN RETURN '{"ok":false,"reason":"invalid_phone"}'::jsonb; END IF;
  IF p_code_hash IS NULL OR p_browser_hash IS NULL OR p_ip_hash IS NULL OR p_phrase IS NULL THEN
    RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
  END IF;
  IF (SELECT pg_catalog.count(*) FROM public.rider_web_logins l WHERE l.rider_phone = p_phone
        AND l.created_at > pg_catalog.now() - interval '1 hour') >= 5
     OR (SELECT pg_catalog.count(*) FROM public.rider_web_logins l WHERE l.ip_hash = p_ip_hash
        AND l.created_at > pg_catalog.now() - interval '1 hour') >= 20 THEN
    RETURN '{"ok":false,"reason":"too_many"}'::jsonb;
  END IF;
  -- M611: release this code if an expired, never-finished sign-in still holds it.
  UPDATE public.rider_web_logins SET consumed_at = pg_catalog.now()
   WHERE code_hash = p_code_hash AND consumed_at IS NULL AND expires_at <= pg_catalog.now();
  INSERT INTO public.rider_web_logins (rider_phone, code_hash, phrase, browser_hash, ip_hash, expires_at)
  VALUES (p_phone, p_code_hash, p_phrase, p_browser_hash, p_ip_hash, pg_catalog.now() + interval '10 minutes')
  RETURNING id INTO v_id;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'login_id', v_id);
END;
$$;
REVOKE ALL ON FUNCTION private.rider_web_login_start(text, text, text, text, text) FROM PUBLIC, anon, authenticated;

-- §4
CREATE OR REPLACE FUNCTION private.rider_web_login_prompt_sent(p_login_id uuid, p_meta_message_id text)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.rider_web_logins SET prompt_message_id = p_meta_message_id
   WHERE id = p_login_id AND p_meta_message_id IS NOT NULL
     AND consumed_at IS NULL AND confirmed_at IS NULL AND cancelled_at IS NULL
     AND expires_at > pg_catalog.now();
$$;
REVOKE ALL ON FUNCTION private.rider_web_login_prompt_sent(uuid, text) FROM PUBLIC, anon, authenticated;

-- Verify the final state.
DO $$
DECLARE
  v_role text;
  v_fn regprocedure;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND tablename = 'messaging_opt_outs'
                  AND indexname = 'messaging_opt_outs_business_live') THEN
    RAISE EXCEPTION 'M611: opt-out index missing';
  END IF;
  FOREACH v_fn IN ARRAY ARRAY['private.rider_barred_shops(text, uuid[])'::regprocedure,
                              'private.rider_web_login_start(text, text, text, text, text)'::regprocedure,
                              'private.rider_web_login_prompt_sent(uuid, text)'::regprocedure] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = v_fn AND p.prosecdef
                    AND p.proconfig = ARRAY['search_path=""']) THEN
      RAISE EXCEPTION 'M611: % is not SECURITY DEFINER with an empty search_path', v_fn;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'public.svc_rider_barred_shops(text, uuid[])'::regprocedure
                  AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    RAISE EXCEPTION 'M611: public.svc_rider_barred_shops is wrong';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF pg_catalog.has_function_privilege(v_role, 'private.rider_barred_shops(text, uuid[])', 'EXECUTE')
       OR pg_catalog.has_function_privilege(v_role, 'public.svc_rider_barred_shops(text, uuid[])', 'EXECUTE')
       OR pg_catalog.has_function_privilege(v_role, 'private.rider_web_login_start(text, text, text, text, text)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(v_role, 'private.rider_web_login_prompt_sent(uuid, text)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(v_role, 'public.svc_rider_web_login_start(text, text, text, text, text)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(v_role, 'public.svc_rider_web_login_prompt_sent(uuid, text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'M611: % can execute a rider web function', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('service_role', 'public.svc_rider_barred_shops(text, uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'M611: service_role cannot execute svc_rider_barred_shops';
  END IF;
END $$;

COMMIT;
