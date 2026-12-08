-- 600_own_number_give_back.sql
--
-- Own number S7c, S7a review P2-1 (CTO decision A, 2026-12-08). A left number's "has moved" reply may use the
-- customer's 24-hour slot only when Meta accepts the send (requirements r5, line 119). Today the slot is taken
-- before the send, and a send that fails keeps it, so the customer gets no reply for a day.
--
-- Adds three functions; changes nothing that exists.
--   public.own_number_take_hit(key, limit, window)       As own_number_take (M565), but returns the hit it
--                                                         recorded (a time in whole milliseconds, unique on that key), or NULL when
--                                                         refused. own_number_take is unchanged.
--   private.own_number_give_back(key, hit, window)       Removes that one hit, only while it is inside the
--                                                         current window and is the newest hit on the key.
--   public.own_number_give_back(key, hit, window)        service_role wrapper of the private function.
--
-- Bound to the take: the give-back names the exact hit the take returned. A second give-back for the same send
-- finds no such hit and removes nothing, so one send can never return two slots, and the hit count can never go
-- below what other sends recorded. All three: SECURITY DEFINER, search_path '', schema-qualified. EXECUTE:
-- service_role on the two public functions only; the private function has no grant (only its owner, through the
-- wrapper). No table, column, policy or table grant change. DB-001 (no digest()), DB-002 (nothing replaced) and
-- DB-006 (no payment function) are not affected.
--
-- Release order: M600 before the app (the left-number answers call both public functions).
-- Rollback: docs/ops/600-own-number-give-back-rollback.sql (revert the app first).

BEGIN;

CREATE FUNCTION public.own_number_take_hit(p_key text, p_limit integer, p_window interval) RETURNS timestamptz
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_hits timestamptz[];
  v_now timestamptz;
BEGIN
  IF (pg_catalog.char_length(p_key) BETWEEN 1 AND 200 AND p_limit BETWEEN 1 AND 100
      AND p_window > interval '0' AND p_window <= interval '31 days') IS DISTINCT FROM true THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.own_number_counters (key) VALUES (p_key) ON CONFLICT (key) DO NOTHING;
  SELECT hits INTO v_hits FROM public.own_number_counters WHERE key = p_key FOR UPDATE;
  v_now := pg_catalog.clock_timestamp();
  v_hits := ARRAY(SELECT h FROM unnest(v_hits) h WHERE h > v_now - p_window ORDER BY h);
  IF pg_catalog.cardinality(v_hits) >= p_limit THEN
    RETURN NULL;
  END IF;
  -- Whole milliseconds, as every JavaScript client reads a time, and unique on the key, so a give-back names
  -- exactly this hit.
  v_now := GREATEST(pg_catalog.date_trunc('milliseconds', v_now),
                    pg_catalog.date_trunc('milliseconds', (SELECT max(h) FROM unnest(v_hits) h)) + interval '1 millisecond');
  UPDATE public.own_number_counters SET hits = v_hits || v_now, updated_at = pg_catalog.clock_timestamp() WHERE key = p_key;
  RETURN v_now;
END;
$$;

-- True when the hit was removed. False (nothing changes) when the key or hit is unknown, already given back,
-- outside the current window, or no longer the newest hit on the key.
CREATE FUNCTION private.own_number_give_back(p_key text, p_hit timestamptz, p_window interval) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_hits timestamptz[];
  v_now timestamptz;
BEGIN
  IF (pg_catalog.char_length(p_key) BETWEEN 1 AND 200 AND p_hit IS NOT NULL
      AND p_window > interval '0' AND p_window <= interval '31 days') IS DISTINCT FROM true THEN
    RETURN false;
  END IF;
  SELECT hits INTO v_hits FROM public.own_number_counters WHERE key = p_key FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  v_now := pg_catalog.clock_timestamp();
  IF p_hit <= v_now - p_window OR p_hit IS DISTINCT FROM (SELECT max(h) FROM unnest(v_hits) h WHERE h > v_now - p_window) THEN
    RETURN false;
  END IF;
  -- Exactly one element: hits are unique on the key (own_number_take_hit).
  UPDATE public.own_number_counters
     SET hits = ARRAY(SELECT h FROM unnest(v_hits) WITH ORDINALITY u(h, i)
                       WHERE i <> (SELECT min(j) FROM unnest(v_hits) WITH ORDINALITY w(g, j) WHERE g = p_hit) ORDER BY i),
         updated_at = v_now
   WHERE key = p_key;
  RETURN true;
END;
$$;

CREATE FUNCTION public.own_number_give_back(p_key text, p_hit timestamptz, p_window interval) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  SELECT private.own_number_give_back(p_key, p_hit, p_window);
$$;

REVOKE ALL ON FUNCTION
  public.own_number_take_hit(text, integer, interval),
  private.own_number_give_back(text, timestamptz, interval),
  public.own_number_give_back(text, timestamptz, interval)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.own_number_take_hit(text, integer, interval),
  public.own_number_give_back(text, timestamptz, interval)
  TO service_role;

-- ── Self-check: raises (undoing the file) unless the three functions are as above ──
DO $$
DECLARE
  r record;
  v_owner oid := (SELECT proowner FROM pg_proc WHERE oid = 'public.own_number_take(text, integer, interval)'::regprocedure);
  v_functions integer := 0;
BEGIN
  FOR r IN SELECT p.oid, p.proname, p.prosecdef, p.proconfig, p.proowner, n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE (n.nspname, p.proname) IN (('public', 'own_number_take_hit'), ('private', 'own_number_give_back'), ('public', 'own_number_give_back')) LOOP
    v_functions := v_functions + 1;
    IF r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] OR NOT r.prosecdef THEN
      RAISE EXCEPTION 'M600: % has the wrong search_path or security', r.proname;
    END IF;
    IF r.proowner IS DISTINCT FROM v_owner THEN
      RAISE EXCEPTION 'M600: %.% has the wrong owner', r.nspname, r.proname;
    END IF;
    IF has_function_privilege('anon', r.oid, 'EXECUTE') OR has_function_privilege('authenticated', r.oid, 'EXECUTE')
       OR has_function_privilege('service_role', r.oid, 'EXECUTE') IS DISTINCT FROM (r.nspname = 'public') THEN
      RAISE EXCEPTION 'M600: EXECUTE on %.% is wrong', r.nspname, r.proname;
    END IF;
  END LOOP;
  IF v_functions <> 3 THEN RAISE EXCEPTION 'M600: expected 3 functions, found %', v_functions; END IF;
  -- Nobody but the owner and service_role may run them; PUBLIC has no grant.
  IF EXISTS (SELECT 1 FROM pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
              WHERE p.oid IN ('public.own_number_take_hit(text, integer, interval)'::regprocedure,
                              'private.own_number_give_back(text, timestamptz, interval)'::regprocedure,
                              'public.own_number_give_back(text, timestamptz, interval)'::regprocedure)
                AND a.grantee <> p.proowner
                AND (a.grantee = 0 OR a.grantee <> (SELECT oid FROM pg_roles WHERE rolname = 'service_role')
                     OR p.oid = 'private.own_number_give_back(text, timestamptz, interval)'::regprocedure)) THEN
    RAISE EXCEPTION 'M600: a role other than the owner and service_role may run a give-back function';
  END IF;
END $$;

COMMIT;
