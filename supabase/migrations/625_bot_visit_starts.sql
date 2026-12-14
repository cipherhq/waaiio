-- ═══════════════════════════════════════════════════════
-- Migration 625: when did this customer last start a chat with this shop?
-- (Owner decision 2026-12-14, Q1: Rules "Customer First Visit" / "Customer Return Visit" and
-- Sequences "After Signup" fire once per conversation start; PR #1375, reviewers A and B P1.)
--
-- Why: the bot decided "is this a conversation start?" by looking for an earlier bot_sessions row of
-- the same number and shop. That row can never be there: idx_bot_sessions_phone_business (M004) allows
-- one row per number and shop, and every "hi", restart, cancel or menu re-greet deactivates and deletes
-- the old row before inserting the new one (other paths delete sessions too). So the visit triggers
-- fired on every greeting. This table is the record that survives those deletes.
--
-- What it changes:
--   * public.bot_visit_starts (business_id, customer_phone digits, last_session_at): one row per customer
--     and shop, the time the bot last started a new session with them. Written only while the shop uses a
--     visit trigger. Cascades with the business. RLS on, no policy (default deny);
--     service_role may only SELECT and DELETE (the customer-delete route clears a customer's row).
--   * private.claim_bot_visit_start(uuid, text): SECURITY DEFINER, empty search_path, the only writer.
--     Locks the row, records now(), and returns true when this new session is a conversation start
--     (no row yet, or the previous start is more than 24 hours old), false otherwise. Two callers for the
--     same customer and shop are serialised by the row lock (or the primary key on first insert), so
--     only one of them can get true.
--   * public.svc_claim_bot_visit_start(uuid, text): SECURITY INVOKER wrapper for the app (M616 pattern).
--   * Both functions: EXECUTE for service_role only; never anon or authenticated.
--
-- Additive: no existing table, column, function, grant, policy, trigger or row changes.
-- Must be applied BEFORE the app that calls svc_claim_bot_visit_start (without it the call fails and the
-- app fails closed: no visit automation fires).
-- Idempotent: a re-run changes nothing (the self-check at the end must pass each time).
-- No BEGIN/COMMIT: applied as one whole-file statement.
-- Rollback: docs/ops/625-bot-visit-starts-rollback.sql.
-- ═══════════════════════════════════════════════════════

-- ── 1. The record ──
CREATE TABLE IF NOT EXISTS public.bot_visit_starts (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  customer_phone text NOT NULL CONSTRAINT bot_visit_starts_phone_digits CHECK (customer_phone ~ '^[0-9]{6,20}$'),
  last_session_at timestamptz NOT NULL,
  PRIMARY KEY (business_id, customer_phone)
);
COMMENT ON TABLE public.bot_visit_starts IS
  'M625: when the bot last started a new chat session with this customer at this shop (visit triggers fire once per conversation start).';

ALTER TABLE public.bot_visit_starts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.bot_visit_starts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, DELETE ON TABLE public.bot_visit_starts TO service_role;

-- ── 2. The only writer ──
CREATE OR REPLACE FUNCTION private.claim_bot_visit_start(p_business_id uuid, p_customer_phone text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M625: record that the bot started a new session with this customer at this shop, and say whether
-- it is a conversation start: true when there was no earlier start or it was more than 24 hours ago.
DECLARE v_prev timestamptz;
BEGIN
  IF p_business_id IS NULL OR p_customer_phone IS NULL OR p_customer_phone !~ '^[0-9]{6,20}$' THEN
    RAISE EXCEPTION 'visit_start_invalid' USING ERRCODE = '22023';
  END IF;
  SELECT last_session_at INTO v_prev FROM public.bot_visit_starts
    WHERE business_id = p_business_id AND customer_phone = p_customer_phone FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.bot_visit_starts (business_id, customer_phone, last_session_at)
      VALUES (p_business_id, p_customer_phone, now())
      ON CONFLICT (business_id, customer_phone) DO NOTHING;
    -- A concurrent first caller inserted the row first: that caller's start counts, not this one.
    RETURN FOUND;
  END IF;
  UPDATE public.bot_visit_starts SET last_session_at = now()
    WHERE business_id = p_business_id AND customer_phone = p_customer_phone;
  RETURN v_prev < now() - interval '24 hours';
END
$function$;

-- ── 3. Wrapper for the app ──
CREATE OR REPLACE FUNCTION public.svc_claim_bot_visit_start(p_business_id uuid, p_customer_phone text)
 RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.claim_bot_visit_start(p_business_id, p_customer_phone) $function$;

-- ── 4. Grants (service_role only) ──
REVOKE ALL ON FUNCTION private.claim_bot_visit_start(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.claim_bot_visit_start(uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.svc_claim_bot_visit_start(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_claim_bot_visit_start(uuid, text) TO service_role;

-- ── 5. Self-check (DB-002/DB-003) ──
DO $m625_verify$
DECLARE v_priv text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'private.claim_bot_visit_start(uuid,text)'::regprocedure
                 AND prosecdef AND proconfig = ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'M625 verify: writer attributes';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.svc_claim_bot_visit_start(uuid,text)'::regprocedure
                 AND NOT prosecdef AND proconfig = ARRAY['search_path=public, pg_temp']) THEN
    RAISE EXCEPTION 'M625 verify: wrapper attributes';
  END IF;
  FOREACH v_priv IN ARRAY ARRAY['private.claim_bot_visit_start(uuid,text)', 'public.svc_claim_bot_visit_start(uuid,text)'] LOOP
    IF NOT has_function_privilege('service_role', v_priv, 'EXECUTE')
       OR has_function_privilege('anon', v_priv, 'EXECUTE') OR has_function_privilege('authenticated', v_priv, 'EXECUTE') THEN
      RAISE EXCEPTION 'M625 verify: % grants', v_priv;
    END IF;
  END LOOP;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.bot_visit_starts'::regclass) THEN
    RAISE EXCEPTION 'M625 verify: RLS off';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.bot_visit_starts'::regclass) THEN
    RAISE EXCEPTION 'M625 verify: unexpected policy';
  END IF;
  FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF has_table_privilege('anon', 'public.bot_visit_starts', v_priv)
       OR has_table_privilege('authenticated', 'public.bot_visit_starts', v_priv) THEN
      RAISE EXCEPTION 'M625 verify: client role has %', v_priv;
    END IF;
  END LOOP;
  IF has_table_privilege('service_role', 'public.bot_visit_starts', 'INSERT')
     OR has_table_privilege('service_role', 'public.bot_visit_starts', 'UPDATE')
     OR NOT has_table_privilege('service_role', 'public.bot_visit_starts', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.bot_visit_starts', 'DELETE') THEN
    RAISE EXCEPTION 'M625 verify: service_role table grants';
  END IF;
END $m625_verify$;
