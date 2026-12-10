-- Rollback of M612 (own-number refresh under a new Meta account). NOT a migration: copy into a new, reviewed migration
-- with its own number, catalog delta and Owner approval. Tested by lib/__tests__/own-number-refresh-new-account-612.pg.test.ts.
--
-- READ FIRST:
--   * Revert the app first: the Reconnect callback passes a new waba_id, the form retry cron calls
--     svc_own_number_moves, and the retry and Finish tool write auto_retried_at and claimed_at.
--   * A channel whose waba_id was already changed by M612 keeps the new value. The restored M565 function then
--     refreshes it only with that new account, as for any stored account.
--   * Dropping the two columns loses only retry bookkeeping; no publication row is removed.
BEGIN;

DROP FUNCTION IF EXISTS public.svc_own_number_moves(timestamptz, uuid);
DROP FUNCTION IF EXISTS private.own_number_moves(timestamptz, uuid);
ALTER TABLE public.native_form_publications DROP COLUMN IF EXISTS claimed_at;
ALTER TABLE public.native_form_publications DROP COLUMN IF EXISTS auto_retried_at;

-- M565's own_number_refresh, verbatim.
CREATE OR REPLACE FUNCTION public.own_number_refresh(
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
REVOKE ALL ON FUNCTION public.own_number_refresh(uuid, uuid, uuid, text, text, text, text, text, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.own_number_refresh(uuid, uuid, uuid, text, text, text, text, text, timestamptz) TO service_role;

COMMIT;
