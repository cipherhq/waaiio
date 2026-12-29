-- ════════════════════════════════════════════════════════════════════════════
-- M718 — make the quiet-shop pause setting (`starter_dormancy`) saveable (F19 follow-up)
--
-- M713 added the quiet-shop pause (Owner-approved F19): a Starter shop that stays quiet for N
-- months has its WhatsApp bot paused. Its on/off and months are a country setting read from the
-- versioned commercial config under `starter_dormancy`
-- (starter_dormancy_private.country_dormancy_setting). M713 wrote no value and touched no config
-- writer, so today the admin save path refuses the key: `_save_commercial_config_impl` only accepts
-- keys in its `v_commercial_keys` allowlist, and `starter_dormancy` is not in it. The pause
-- therefore cannot be switched on.
--
-- This migration:
--  (1) adds `private.starter_dormancy_problem(jsonb)` — the validator for the shape M713 reads:
--        { enabled?: boolean, months?: 1..120, by_country?: { "CC": { enabled?: boolean, months?: 1..120 } } }
--      `enabled` must be a real JSON boolean and `months` a whole number, because M713 casts them
--      with ::boolean and ::int — a value that would make the reader raise is refused at save time.
--  (2) adds `starter_dormancy` to the allowlist of every config-snapshot writer (the same five
--      functions M598/M687/M689/M691/M692/M703/M705 rewrote), so an admin save stores it and no
--      other writer silently drops it from the next snapshot;
--  (3) validates the key on save in `_save_commercial_config_impl`.
--
-- INERT on merge: no value is written. Every country stays off until an authorized admin save
-- (with the existing commercial_config step-up) sets `starter_dormancy.by_country.<CC>.enabled`.
--
-- DRIFT GUARD: the writers are rewritten in place, exactly as M705 did. First, each writer's body
-- must match its exact md5 on main (M705's final state; see $m718_body_guard$). Then each rewrite
-- requires the function to (a) exist, (b) already carry the M703 and M705 markers — i.e. be at the version
-- M705 left it in, the last migration to rewrite these writers — and (c) match the anchor exactly
-- once. Namespace, SECURITY DEFINER, proconfig (search_path), owner and ACL must be identical after
-- the rewrite, or the migration aborts. Re-running is a no-op (marker check).
--
-- Anchor: M703's `customer_fee` entry, the last one in every allowlist. Validation is prepended
-- before M703's customer_fee validation block. ROLLBACK: docs/ops/718-starter-dormancy-saveable-rollback.sql
-- strips exactly this text, restoring the M705 form byte for byte; run it BEFORE the M705/M703
-- rollbacks (highest number first).
--
-- DB invariants: the new validator is SECURITY INVOKER with an empty search_path and is REVOKEd
-- from PUBLIC/anon/authenticated/service_role — no new SECURITY DEFINER surface (DB-001/DB-002/
-- DB-006 unaffected).
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── 1. Validator ─────────────────────────────────────────────────────────────
-- One entry (the top level, or one by_country entry): only enabled / months (+ by_country at the
-- top level). NULL when valid, else the first problem.
CREATE OR REPLACE FUNCTION private.starter_dormancy_entry_problem(p jsonb, allow_by_country boolean) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; m numeric;
BEGIN
  IF pg_catalog.jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RETURN 'must be an object'; END IF;
  FOR k IN SELECT pg_catalog.jsonb_object_keys(p) LOOP
    IF k NOT IN ('enabled', 'months') AND NOT (allow_by_country AND k = 'by_country') THEN
      RETURN pg_catalog.format('unknown key "%s"', k);
    END IF;
  END LOOP;
  IF p ? 'enabled' AND pg_catalog.jsonb_typeof(p -> 'enabled') IS DISTINCT FROM 'boolean' THEN
    RETURN 'enabled must be true or false';
  END IF;
  IF p ? 'months' THEN
    IF pg_catalog.jsonb_typeof(p -> 'months') IS DISTINCT FROM 'number' THEN RETURN 'months must be a whole number'; END IF;
    -- The stored text must be plain digits: M713 reads it with (->> 'months')::int, which raises
    -- on "3.0" (jsonb keeps the scale, and 30e-1 is stored as "3.0" too).
    IF (p ->> 'months') !~ '^[0-9]+$' THEN RETURN 'months must be a whole number'; END IF;
    m := (p ->> 'months')::numeric;
    IF m < 1 OR m > 120 THEN RETURN 'months must be between 1 and 120'; END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION private.starter_dormancy_problem(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE c text; cv jsonb; prob text;
BEGIN
  IF pg_catalog.jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RETURN 'starter_dormancy must be an object'; END IF;
  prob := private.starter_dormancy_entry_problem(p, true);
  IF prob IS NOT NULL THEN RETURN prob; END IF;
  IF p ? 'by_country' THEN
    IF pg_catalog.jsonb_typeof(p -> 'by_country') IS DISTINCT FROM 'object' THEN RETURN 'by_country must be an object'; END IF;
    FOR c, cv IN SELECT * FROM pg_catalog.jsonb_each(p -> 'by_country') LOOP
      IF c !~ '^[A-Z]{2}$' THEN RETURN pg_catalog.format('by_country: invalid country "%s"', c); END IF;
      prob := private.starter_dormancy_entry_problem(cv, false);
      IF prob IS NOT NULL THEN RETURN pg_catalog.format('by_country[%s]: %s', c, prob); END IF;
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.starter_dormancy_entry_problem(jsonb, boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.starter_dormancy_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ── 2. Carry `starter_dormancy` through every config-snapshot writer + validate on save ──────────
-- Exact-body guard (DB-006 drift): before any rewrite, each writer that does not yet carry M718
-- text must have exactly the body it has on main today (M705's final state, md5 of prosrc).
-- Any other body means production drifted or another migration rewrote it: stop and reconcile.
-- The rollback asserts the same md5s after it strips M718's text.
DO $m718_body_guard$
DECLARE
  r record;
  v_src text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public.guard_commercial_settings()',                                   '8a5bda4bb785dcf69a749092668e873b'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',       '19ad9fce9f7de91058b18fcffeab89c3'),
    ('public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)', 'faba0641fe4a283134d8b85ee011f64e'),
    ('public.switch_country_provider(text,text,uuid,uuid)',                  '3154689393f4c32d10b22091d9772cb9'),
    ('public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)',           'c85790e074da1cab6749f15413afccfc')
  ) AS t(sig, body_md5) LOOP
    IF pg_catalog.to_regprocedure(r.sig) IS NULL THEN RAISE EXCEPTION 'M718: % is missing', r.sig; END IF;
    SELECT prosrc INTO v_src FROM pg_catalog.pg_proc WHERE oid = pg_catalog.to_regprocedure(r.sig);
    IF v_src LIKE '%M718:%' THEN CONTINUE; END IF;  -- already applied (idempotent re-run)
    IF pg_catalog.md5(v_src) IS DISTINCT FROM r.body_md5 THEN
      RAISE EXCEPTION 'M718 drift: % is not its expected M705 body (md5 %); reconcile before rewriting',
        r.sig, pg_catalog.md5(v_src);
    END IF;
  END LOOP;
END
$m718_body_guard$;

DO $m718_config$
DECLARE
  r record;
  v_oid oid;
  v_src text;
  v_count int;
  v_def text;
  v_before record;
  v_after record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public.guard_commercial_settings()',
     '''customer_fee'' /\* M703: per-country pass-on payment fee \*/',
     '''customer_fee'' /* M703: per-country pass-on payment fee */, ''starter_dormancy'' /* M718: quiet-shop pause per country */',
     'M718: quiet-shop pause per country'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     '''customer_fee'' /\* M703: per-country pass-on payment fee \*/',
     '''customer_fee'' /* M703: per-country pass-on payment fee */, ''starter_dormancy'' /* M718: quiet-shop pause per country */',
     'M718: quiet-shop pause per country'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     'IF p_key = ''customer_fee'' AND private\.customer_fee_problem',
     'IF p_key = ''starter_dormancy'' AND private.starter_dormancy_problem(p_value) IS NOT NULL THEN
    RAISE EXCEPTION ''starter_dormancy: %'', private.starter_dormancy_problem(p_value); /* M718: validated */
  END IF;
  IF p_key = ''customer_fee'' AND private.customer_fee_problem',
     'M718: validated'),
    ('public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
     '''customer_fee'' /\* M703: per-country pass-on payment fee \*/',
     '''customer_fee'' /* M703: per-country pass-on payment fee */, ''starter_dormancy'' /* M718: quiet-shop pause per country */',
     'M718: quiet-shop pause per country'),
    ('public.switch_country_provider(text,text,uuid,uuid)',
     '''customer_fee'' /\* M703: per-country pass-on payment fee \*/',
     '''customer_fee'' /* M703: per-country pass-on payment fee */, ''starter_dormancy'' /* M718: quiet-shop pause per country */',
     'M718: quiet-shop pause per country'),
    ('public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)',
     '''customer_fee'' /\* M703: per-country pass-on payment fee \*/',
     '''customer_fee'' /* M703: per-country pass-on payment fee */, ''starter_dormancy'' /* M718: quiet-shop pause per country */',
     'M718: quiet-shop pause per country')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := pg_catalog.to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M718: % is missing', r.sig; END IF;
    SELECT prosrc INTO v_src FROM pg_catalog.pg_proc WHERE oid = v_oid;
    IF v_src LIKE '%' || r.marker || '%' THEN CONTINUE; END IF;  -- already applied (idempotent)
    -- Drift guard: the function must be at the version M705 left it in (M703 + M705 applied).
    IF v_src NOT LIKE '%M703:%' OR v_src NOT LIKE '%M705:%' THEN
      RAISE EXCEPTION 'M718: % is not at its M705 version (M703/M705 markers missing)', r.sig;
    END IF;
    SELECT count(*) INTO v_count FROM pg_catalog.regexp_matches(v_src, r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M718: % matches % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_catalog.pg_proc WHERE oid = v_oid;
    v_def := pg_catalog.regexp_replace(pg_catalog.pg_get_functiondef(v_oid), r.pattern, r.replacement);
    EXECUTE v_def;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_catalog.pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
      RAISE EXCEPTION 'M718: % lost an attribute on rewrite', r.sig;
    END IF;
  END LOOP;

  -- Every function that writes a config snapshot must carry the key, or a save silently drops it.
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosrc FROM pg_catalog.pg_proc p
            WHERE p.prosrc ~ 'INSERT\s+INTO\s+(public\.)?platform_config_versions' LOOP
    IF r.prosrc NOT LIKE '%''starter_dormancy''%' THEN
      RAISE EXCEPTION 'M718: % writes a config snapshot without starter_dormancy', r.sig;
    END IF;
  END LOOP;
END $m718_config$;

-- ── 3. Contract checks (DB-001/DB-002/DB-006) ───────────────────────────────
DO $m718_verify$
DECLARE s text;
BEGIN
  FOREACH s IN ARRAY ARRAY['private.starter_dormancy_entry_problem(jsonb,boolean)', 'private.starter_dormancy_problem(jsonb)'] LOOP
    IF (SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid = s::regprocedure) THEN
      RAISE EXCEPTION 'M718: % must be SECURITY INVOKER', s;
    END IF;
    IF (SELECT proconfig FROM pg_catalog.pg_proc WHERE oid = s::regprocedure) IS DISTINCT FROM ARRAY['search_path=""'] THEN
      RAISE EXCEPTION 'M718: % must pin an empty search_path', s;
    END IF;
    IF pg_catalog.has_function_privilege('anon', s, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', s, 'EXECUTE')
       OR pg_catalog.has_function_privilege('service_role', s, 'EXECUTE') THEN
      RAISE EXCEPTION 'M718: % must not be executable by anon/authenticated/service_role', s;
    END IF;
  END LOOP;
END $m718_verify$;

COMMIT;
