-- M610: the number a left own number had, for the payment page's Return to WhatsApp button (S9 §28).
--
-- When a shop leaves its own number, M596 private.own_number_retire clears whatsapp_channels.phone_number and keeps
-- the digits only in own_number_retirements (M565, no app grant). For 30 days the number still sends the receipt of a
-- payment that started on it (M593). Owner decision 2026-12-10 (S9 staging test §28, option A): during those 30 days
-- the payment page's Return to WhatsApp button opens that number, the chat the receipt arrived in. The page needs the
-- digits, and the app cannot read the retirement record, so it asks this question.
--
-- §1. private.own_number_pass_digits(channel, shop) -> text: the retirement record's digits when, and only when,
--     private.own_number_pass(channel, shop) is 'open' (M593, called and never restated); otherwise NULL (no record,
--     another shop, window ended, key erased, row changed or gone, null input). STABLE, SECURITY DEFINER,
--     search_path '', schema-qualified names; EXECUTE for service_role only.
-- §2. public.svc_own_number_pass_digits(channel, shop): SECURITY INVOKER wrapper (M593 svc_ pattern) for the app's
--     service client. service_role only.
--
-- Adds two functions only. No table, column, RLS, policy, table grant or existing function change (M593 is called,
-- not replaced: DB-002 does not apply). No digest() or extension call (DB-001, DB-006 do not apply). The digits are
-- the shop's own number, already shown on its payment page while that number was active; only that shop's payments
-- can reach it, and only inside the window. No money, fee, payout, charging or custody change.
-- Applies twice with the same result.
--
-- ROLLBACK: docs/ops/610-own-number-pass-digits-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- §1
CREATE OR REPLACE FUNCTION private.own_number_pass_digits(p_channel_id uuid, p_business_id uuid) RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT r.digits
    FROM public.own_number_retirements r
   WHERE r.channel_id = p_channel_id
     AND r.business_id = p_business_id
     AND private.own_number_pass(p_channel_id, p_business_id) = 'open';
$$;
REVOKE ALL ON FUNCTION private.own_number_pass_digits(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.own_number_pass_digits(uuid, uuid) TO service_role;

-- §2
CREATE OR REPLACE FUNCTION public.svc_own_number_pass_digits(p_channel_id uuid, p_business_id uuid) RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $$ SELECT private.own_number_pass_digits(p_channel_id, p_business_id) $$;
REVOKE ALL ON FUNCTION public.svc_own_number_pass_digits(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_own_number_pass_digits(uuid, uuid) TO service_role;

-- Verify the final state.
DO $$
DECLARE
  v_role text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'private.own_number_pass_digits(uuid, uuid)'::regprocedure
                  AND p.prosecdef AND p.provolatile = 's' AND p.proconfig = ARRAY['search_path=""']
                  AND pg_catalog.pg_get_function_result(p.oid) = 'text'
                  AND p.prosrc LIKE '%own_number_retirements%'
                  AND p.prosrc LIKE '%private.own_number_pass(p_channel_id, p_business_id) = ''open''%') THEN
    RAISE EXCEPTION 'M610: private.own_number_pass_digits is wrong';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'public.svc_own_number_pass_digits(uuid, uuid)'::regprocedure
                  AND NOT p.prosecdef AND p.provolatile = 's' AND p.proconfig = ARRAY['search_path=public, pg_temp']
                  AND pg_catalog.pg_get_function_result(p.oid) = 'text'
                  AND p.prosrc LIKE '%private.own_number_pass_digits(p_channel_id, p_business_id)%') THEN
    RAISE EXCEPTION 'M610: public.svc_own_number_pass_digits is wrong';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE (n.nspname, p.proname) IN (('private', 'own_number_pass_digits'), ('public', 'svc_own_number_pass_digits'))) <> 2 THEN
    RAISE EXCEPTION 'M610: more than one own_number_pass_digits overload';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF pg_catalog.has_function_privilege(v_role, 'private.own_number_pass_digits(uuid, uuid)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(v_role, 'public.svc_own_number_pass_digits(uuid, uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'M610: % can execute own_number_pass_digits', v_role;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
              WHERE p.oid IN ('private.own_number_pass_digits(uuid, uuid)'::regprocedure,
                              'public.svc_own_number_pass_digits(uuid, uuid)'::regprocedure)
                AND a.grantee = 0) THEN
    RAISE EXCEPTION 'M610: PUBLIC can execute own_number_pass_digits';
  END IF;
  IF NOT pg_catalog.has_function_privilege('service_role', 'public.svc_own_number_pass_digits(uuid, uuid)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', 'private.own_number_pass_digits(uuid, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M610: service_role cannot execute own_number_pass_digits';
  END IF;
  -- The retirement record stays unreadable to the app.
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.own_number_retirements', 'SELECT') THEN
      RAISE EXCEPTION 'M610: % can read own_number_retirements', v_role;
    END IF;
  END LOOP;
END;
$$;

COMMIT;
