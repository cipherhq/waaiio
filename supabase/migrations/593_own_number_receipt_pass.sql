-- M593: receipt window of a left own WhatsApp number (own-number plan r5 §6.1, slice S6a).
--
-- When a shop leaves or changes its own number (S7, not built yet), the number's row is retired: it stops
-- being active and gets a record in own_number_retirements (M565, no app grant). For 30 days that number
-- may still send the receipt of a payment that started on it, and a bank-transfer result or expiry notice.
-- Nothing else may use it. The app cannot read the retirement record, so it asks this question.
--
-- §1. private.own_number_pass(channel, shop) -> text, read from live rows:
--       'none'   no retirement record for this channel and this shop (never left, unknown, null input). The app
--                keeps today's behaviour exactly.
--       'open'   a retirement record for this channel and shop, and ALL of: the row is this shop's, dedicated,
--                embedded_signup, not active, has a phone_number_id equal to the record's and its own
--                non-blank key; the window has not ended (now() < usable_until); the key was not erased
--                (key_erased_at IS NULL). The receipt may go out on that number.
--       'closed' a retirement record for this channel and shop, but not 'open' (window ended, key erased, row
--                changed or gone). The receipt cannot be sent on WhatsApp: the app ends the payment's
--                confirmation as not_deliverable after its other effects (r5 §6.1, review B BC2(c)).
--     STABLE, SECURITY DEFINER, search_path '', schema-qualified names; EXECUTE for service_role only.
-- §2. public.svc_own_number_pass(channel, shop): SECURITY INVOKER wrapper (M583 svc_ pattern) for the app's
--     service client. service_role only.
--
-- Adds two functions only. No table, column, RLS, policy, grant or existing function changes; nothing calls
-- them until the app part ships, and no retirement record exists until S7, so applying this changes nothing
-- for any shop. No digest() or extension call (DB-001, DB-006 do not apply); no CREATE OR REPLACE of an
-- existing function (DB-002 does not apply). No money, fee, payout, charging or custody change.
-- Applies twice with the same result.
--
-- ROLLBACK: docs/ops/593-own-number-receipt-pass-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- §1
CREATE OR REPLACE FUNCTION private.own_number_pass(p_channel_id uuid, p_business_id uuid) RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_channel_id IS NULL OR p_business_id IS NULL
      OR NOT EXISTS (SELECT 1 FROM public.own_number_retirements r
                      WHERE r.channel_id = p_channel_id AND r.business_id = p_business_id) THEN 'none'
    WHEN EXISTS (
      SELECT 1
        FROM public.whatsapp_channels c
        JOIN public.own_number_retirements r ON r.channel_id = c.id
       WHERE c.id = p_channel_id
         AND c.business_id = p_business_id
         AND r.business_id = p_business_id
         AND NOT c.is_active
         AND c.channel_type = 'dedicated'
         AND c.connection_method = 'embedded_signup'
         AND c.phone_number_id IS NOT NULL
         AND r.phone_number_id = c.phone_number_id
         AND pg_catalog.btrim(COALESCE(c.meta_access_token, '')) <> ''
         AND r.key_erased_at IS NULL
         AND pg_catalog.now() < r.usable_until) THEN 'open'
    ELSE 'closed'
  END;
$$;
REVOKE ALL ON FUNCTION private.own_number_pass(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.own_number_pass(uuid, uuid) TO service_role;

-- §2
CREATE OR REPLACE FUNCTION public.svc_own_number_pass(p_channel_id uuid, p_business_id uuid) RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $$ SELECT private.own_number_pass(p_channel_id, p_business_id) $$;
REVOKE ALL ON FUNCTION public.svc_own_number_pass(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_own_number_pass(uuid, uuid) TO service_role;

-- Verify the final state.
DO $$
DECLARE
  v_role text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'private.own_number_pass(uuid, uuid)'::regprocedure
                  AND p.prosecdef AND p.provolatile = 's' AND p.proconfig = ARRAY['search_path=""']
                  AND pg_catalog.pg_get_function_result(p.oid) = 'text'
                  AND p.prosrc LIKE '%own_number_retirements%' AND p.prosrc LIKE '%key_erased_at IS NULL%'
                  AND p.prosrc LIKE '%usable_until%' AND p.prosrc LIKE '%NOT c.is_active%') THEN
    RAISE EXCEPTION 'M593: private.own_number_pass is wrong';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'public.svc_own_number_pass(uuid, uuid)'::regprocedure
                  AND NOT p.prosecdef AND p.provolatile = 's' AND p.proconfig = ARRAY['search_path=public, pg_temp']
                  AND pg_catalog.pg_get_function_result(p.oid) = 'text'
                  AND p.prosrc LIKE '%private.own_number_pass(p_channel_id, p_business_id)%') THEN
    RAISE EXCEPTION 'M593: public.svc_own_number_pass is wrong';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE (n.nspname, p.proname) IN (('private', 'own_number_pass'), ('public', 'svc_own_number_pass'))) <> 2 THEN
    RAISE EXCEPTION 'M593: more than one own_number_pass overload';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF pg_catalog.has_function_privilege(v_role, 'private.own_number_pass(uuid, uuid)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(v_role, 'public.svc_own_number_pass(uuid, uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'M593: % can execute the receipt pass', v_role;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
              WHERE p.oid IN ('private.own_number_pass(uuid, uuid)'::regprocedure, 'public.svc_own_number_pass(uuid, uuid)'::regprocedure)
                AND a.grantee = 0) THEN
    RAISE EXCEPTION 'M593: PUBLIC can execute the receipt pass';
  END IF;
  IF NOT pg_catalog.has_function_privilege('service_role', 'public.svc_own_number_pass(uuid, uuid)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', 'private.own_number_pass(uuid, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M593: service_role cannot execute the receipt pass';
  END IF;
  -- The retirement record stays unreadable to the app.
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.own_number_retirements', 'SELECT') THEN
      RAISE EXCEPTION 'M593: % can read own_number_retirements', v_role;
    END IF;
  END LOOP;
END;
$$;

COMMIT;
