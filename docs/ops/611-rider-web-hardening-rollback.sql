-- Rollback of M611 (rider web hardening). NOT a migration: copy into a new, reviewed migration with its own
-- number, catalog delta and Owner approval.
--
-- READ FIRST:
--   * Revert the app first: lib/rider-dispatch/web.ts calls svc_rider_barred_shops. Without it the rider page
--     answers 503 (fails closed). Rider dispatch is switched off.
--   * §3/§4 restore the M599 bodies of rider_web_login_start and rider_web_login_prompt_sent, with the same
--     attributes (DB-002).
BEGIN;

DROP FUNCTION IF EXISTS public.svc_rider_barred_shops(text, uuid[]);
DROP FUNCTION IF EXISTS private.rider_barred_shops(text, uuid[]);
DROP INDEX IF EXISTS public.messaging_opt_outs_business_live;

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
  INSERT INTO public.rider_web_logins (rider_phone, code_hash, phrase, browser_hash, ip_hash, expires_at)
  VALUES (p_phone, p_code_hash, p_phrase, p_browser_hash, p_ip_hash, pg_catalog.now() + interval '10 minutes')
  RETURNING id INTO v_id;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'login_id', v_id);
END;
$$;

CREATE OR REPLACE FUNCTION private.rider_web_login_prompt_sent(p_login_id uuid, p_meta_message_id text)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.rider_web_logins SET prompt_message_id = p_meta_message_id
   WHERE id = p_login_id AND prompt_message_id IS NULL AND consumed_at IS NULL;
$$;

COMMIT;
