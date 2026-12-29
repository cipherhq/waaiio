-- ════════════════════════════════════════════════════════════════════════════
-- Migration 714: Ace drafts — shared monthly admission with a usage log, and
-- release of failed tries (#1641 r5, Owner-approved 2026-12-28).
--
-- Requirements: S3 (admission reads its limit from settings, 0..10000), S3a (only
-- successful tries count: admission inserts the log row in the same transaction;
-- a finish RPC marks it ok; a release RPC gives a failed try back exactly once),
-- S5 (ace_draft_log: no prompt or answer text, RLS default deny, admin read).
--
-- PURELY ADDITIVE. M669's consume_ace_setup_request stays as it is (no in-place
-- rewrite), so app servers still running the old code keep working while this
-- release rolls out. The new functions share M669's counter
-- (ai_usage.ace_setup_count), atomic upsert and UTC month (Q2-A: one allowance
-- shared by drafts, the setup chat and the photo reader).
--
-- §1 ace_draft_log table, RLS, grants, admin read policy.
-- §2 admit_ace_request(business, limit, skill, model) → log id, or NULL at the limit.
-- §3 finish_ace_request(log id, business, tokens) → true once.
-- §4 release_ace_request(log id, business, outcome, tokens) → true once; gives the
--    try back to the month it was admitted in (floor 0).
-- §5 Contract verification (DB-002: SECURITY INVOKER + search_path=''; DB-003: RLS).
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Usage log. One row per admitted Ace request. No merchant text is stored.
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE public.ace_draft_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id   uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  month_key     text NOT NULL CHECK (month_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  skill         text NOT NULL CHECK (skill IN ('custom_flow', 'broadcast_message', 'setup_chat', 'photo_reader')),
  model         text NOT NULL CHECK (pg_catalog.char_length(model) BETWEEN 1 AND 100),
  input_tokens  integer CHECK (input_tokens >= 0),
  output_tokens integer CHECK (output_tokens >= 0),
  outcome       text NOT NULL DEFAULT 'pending'
                CHECK (outcome IN ('pending', 'ok', 'invalid', 'unsafe', 'provider_error', 'timeout')),
  released_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- A released row always carries a failure outcome; a pending or ok row is never released.
  CONSTRAINT ace_draft_log_release_outcome CHECK ((released_at IS NULL) = (outcome IN ('pending', 'ok')))
);

CREATE INDEX ace_draft_log_month_skill ON public.ace_draft_log (month_key, skill);
CREATE INDEX ace_draft_log_business_month ON public.ace_draft_log (business_id, month_key);

ALTER TABLE public.ace_draft_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ace_draft_log FROM PUBLIC, anon, authenticated, service_role;
-- Service role writes only through the RPCs below (they run as the caller).
GRANT SELECT, INSERT, UPDATE ON TABLE public.ace_draft_log TO service_role;
-- Admins read the spend view through RLS; every other signed-in user matches no policy.
GRANT SELECT ON TABLE public.ace_draft_log TO authenticated;

CREATE POLICY ace_draft_log_admin_read
  ON public.ace_draft_log
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

-- ════════════════════════════════════════════════════════════════════════════
-- §2. Admission: count the try and create its log row in one transaction.
--     NULL means the monthly limit is reached (or the limit is 0): nothing written.
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION public.admit_ace_request(p_business_id uuid, p_monthly_limit integer, p_skill text, p_model text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_month text := pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM');
  v_count integer;
  v_id uuid;
BEGIN
  IF p_business_id IS NULL OR p_monthly_limit IS NULL OR p_monthly_limit < 0 OR p_monthly_limit > 10000
     OR p_skill IS NULL OR p_model IS NULL THEN
    RAISE EXCEPTION 'Invalid Ace admission parameters' USING ERRCODE = '22023';
  END IF;

  IF p_monthly_limit = 0 THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.ai_usage AS usage (business_id, month_key, ace_setup_count)
  VALUES (p_business_id, v_month, 1)
  ON CONFLICT (business_id, month_key)
  DO UPDATE SET ace_setup_count = COALESCE(usage.ace_setup_count, 0) + 1,
                updated_at = pg_catalog.now()
  WHERE COALESCE(usage.ace_setup_count, 0) < p_monthly_limit
  RETURNING ace_setup_count INTO v_count;

  IF v_count IS NULL THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.ace_draft_log (business_id, month_key, skill, model)
  VALUES (p_business_id, v_month, p_skill, p_model)
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §3. Finish: a successful try. Only a pending, unreleased row of this business.
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION public.finish_ace_request(p_log_id uuid, p_business_id uuid, p_input_tokens integer, p_output_tokens integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF p_log_id IS NULL OR p_business_id IS NULL THEN
    RAISE EXCEPTION 'Invalid Ace finish parameters' USING ERRCODE = '22023';
  END IF;

  UPDATE public.ace_draft_log
     SET outcome = 'ok',
         input_tokens = GREATEST(COALESCE(p_input_tokens, 0), 0),
         output_tokens = GREATEST(COALESCE(p_output_tokens, 0), 0)
   WHERE id = p_log_id
     AND business_id = p_business_id
     AND outcome = 'pending'
     AND released_at IS NULL;

  RETURN FOUND;
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §4. Release: a failed try is given back once, to the month it was admitted in.
--     The counter changes only when this call changed the row.
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION public.release_ace_request(p_log_id uuid, p_business_id uuid, p_outcome text, p_input_tokens integer, p_output_tokens integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_month text;
BEGIN
  IF p_log_id IS NULL OR p_business_id IS NULL
     OR p_outcome IS NULL OR p_outcome NOT IN ('invalid', 'unsafe', 'provider_error', 'timeout') THEN
    RAISE EXCEPTION 'Invalid Ace release parameters' USING ERRCODE = '22023';
  END IF;

  UPDATE public.ace_draft_log
     SET outcome = p_outcome,
         released_at = pg_catalog.now(),
         input_tokens = CASE WHEN p_input_tokens IS NULL THEN NULL ELSE GREATEST(p_input_tokens, 0) END,
         output_tokens = CASE WHEN p_output_tokens IS NULL THEN NULL ELSE GREATEST(p_output_tokens, 0) END
   WHERE id = p_log_id
     AND business_id = p_business_id
     AND outcome = 'pending'
     AND released_at IS NULL
  RETURNING month_key INTO v_month;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.ai_usage
     SET ace_setup_count = GREATEST(COALESCE(ace_setup_count, 0) - 1, 0),
         updated_at = pg_catalog.now()
   WHERE business_id = p_business_id
     AND month_key = v_month;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.admit_ace_request(uuid, integer, text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.finish_ace_request(uuid, uuid, integer, integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.release_ace_request(uuid, uuid, text, integer, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admit_ace_request(uuid, integer, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_ace_request(uuid, uuid, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_ace_request(uuid, uuid, text, integer, integer) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §5. Contract verification.
-- ════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.admit_ace_request(uuid,integer,text,text)',
    'public.finish_ace_request(uuid,uuid,integer,integer)',
    'public.release_ace_request(uuid,uuid,text,integer,integer)'
  ] LOOP
    IF has_function_privilege('anon', v_fn, 'EXECUTE')
       OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'M714: unexpected grants on %', v_fn;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc
       WHERE oid = v_fn::regprocedure
         AND (prosecdef OR proconfig IS DISTINCT FROM ARRAY['search_path=""'])
    ) THEN
      RAISE EXCEPTION 'M714: % must be SECURITY INVOKER with an empty search_path', v_fn;
    END IF;
  END LOOP;

  IF NOT (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.ace_draft_log'::regclass) THEN
    RAISE EXCEPTION 'M714: RLS must be enabled on public.ace_draft_log';
  END IF;
  IF has_table_privilege('anon', 'public.ace_draft_log', 'SELECT')
     OR has_table_privilege('anon', 'public.ace_draft_log', 'INSERT')
     OR has_table_privilege('authenticated', 'public.ace_draft_log', 'INSERT')
     OR has_table_privilege('authenticated', 'public.ace_draft_log', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.ace_draft_log', 'DELETE') THEN
    RAISE EXCEPTION 'M714: unexpected table grants on public.ace_draft_log';
  END IF;
END;
$$;

COMMIT;
