-- ════════════════════════════════════════════════════════════════════════════
-- M692 — quarterly discount scalar + per-country billing discount (Nigeria pricing build, F18/S12)
--
-- Two jobs, both inert on merge:
--
-- (1) SEED the new `quarterly_discount_percentage` platform setting (default 5), mirroring
--     `annual_discount_percentage` (M216, seeded 20). Integer 0–100. It is read only through the
--     new TypeScript getters (`getQuarterlyDiscount`/`getQuarterlyDiscountSync`), which have no live
--     caller yet, so seeding it changes no pricing at runtime; it exists so the admin tunables page
--     (F11) and the later quarterly-display wiring have a configured default to read. Like
--     `annual_discount_percentage`, it is classified as a commercial key here — added to
--     `v_commercial_keys` in every config writer — so it can be written only through the versioned,
--     step-up-protected save, never the generic admin route or a stray direct write; and the
--     `guard_commercial_settings` trigger enforces its integer 0–100 range on every write path
--     (a direct write of a bad value is refused, not just the versioned save).
--
-- (2) Add an optional `country_discount` key to the versioned commercial config. It lets an
--     authorized config save override, per interval, either discount scalar — globally (`default`)
--     and/or per country (`by_country`) — so another country can differ later without code (B5).
--     Shape:
--       { default?: { annual?: <0-100>, quarterly?: <0-100> },
--         by_country?: { "XX": { "annual": <0-100>, "quarterly": <0-100> }, ... } }  -- XX + values illustrative only
--     Resolution (TypeScript `resolveCountryDiscount`, used by the public pricing reader): for
--     (country, interval) take the per-country value if set, else the global `default`, else NULL —
--     and NULL means "no override, use the platform_settings scalar for that interval exactly".
--
-- ACTIVATION GATE: on merge this migration writes one new platform_settings row (the
-- `quarterly_discount_percentage` seed) and adds the commercial-key protection described above; it
-- changes NO pricing or displayed behaviour. No `country_discount` value is written, so every reader
-- path keeps today's annual_discount_percentage and the seeded quarterly value is read by nobody live.
-- Activation (Owner-gated) lowers the annual scalar and sets any country override to the planned
-- values — the same discipline M687 (plan_features), M689 (country_fee) and M691 (country_plan_price)
-- used. The seed is idempotent (ON CONFLICT DO NOTHING).
--
-- Billing discount is read only in TypeScript (no SQL function computes it), so like M691 this
-- migration adds NO SQL resolver, does NOT touch validate_fee_basis, and threads NOTHING into the fee
-- readers. It only (1) seeds the scalar, (2) validates the new key and (3) carries it through the
-- config-snapshot writers.
--
-- DB invariants: the two new validators are SECURITY INVOKER with an empty search_path and are
-- REVOKEd from PUBLIC/anon/authenticated/service_role (no new SECURITY DEFINER surface; DB-001/
-- DB-002/DB-006 unaffected). The config-writer functions are rewritten in place, preserving
-- namespace, security, config, owner and ACL (asserted), exactly as M598/M687/M689/M691 did.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── 0. Seed the quarterly discount scalar (mirror M216/M217 for annual) ───────
INSERT INTO public.platform_settings (key, value)
VALUES ('quarterly_discount_percentage', '5'::jsonb)
ON CONFLICT (key) DO NOTHING;
UPDATE public.platform_settings
  SET description = 'Quarterly (every-3-months) billing discount percentage. 5 means 5% off quarterly plans. Integer, range 0-100. Default: 5.'
  WHERE key = 'quarterly_discount_percentage';

-- ── 1. Validators ────────────────────────────────────────────────────────────
-- A discount block maps billing interval ('annual' | 'quarterly') -> integer 0–100. Used for
-- `default` and each `by_country` entry.
CREATE OR REPLACE FUNCTION private.country_discount_block_problem(block jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; v jsonb; n numeric;
BEGIN
  IF jsonb_typeof(block) IS DISTINCT FROM 'object' THEN RETURN 'must be an object'; END IF;
  FOR k, v IN SELECT * FROM jsonb_each(block) LOOP
    IF k NOT IN ('annual', 'quarterly') THEN
      RETURN format('interval "%s" must be one of annual, quarterly', k);
    END IF;
    IF jsonb_typeof(v) IS DISTINCT FROM 'number' THEN
      RETURN format('interval "%s" discount must be a number', k);
    END IF;
    n := (v #>> '{}')::numeric;
    IF n <> trunc(n) THEN
      RETURN format('interval "%s" discount must be a whole number', k);
    END IF;
    IF n < 0 OR n > 100 THEN
      RETURN format('interval "%s" discount must be between 0 and 100', k);
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

-- The full `country_discount` value: an object with optional `default` and `by_country` blocks.
CREATE OR REPLACE FUNCTION private.country_discount_problem(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; c text; cv jsonb; prob text;
BEGIN
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RETURN 'country_discount must be an object'; END IF;
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF k NOT IN ('default', 'by_country') THEN RETURN format('unknown key "%s"', k); END IF;
  END LOOP;
  IF p ? 'default' THEN
    prob := private.country_discount_block_problem(p -> 'default');
    IF prob IS NOT NULL THEN RETURN format('default: %s', prob); END IF;
  END IF;
  IF p ? 'by_country' THEN
    IF jsonb_typeof(p -> 'by_country') IS DISTINCT FROM 'object' THEN RETURN 'by_country must be an object'; END IF;
    FOR c, cv IN SELECT * FROM jsonb_each(p -> 'by_country') LOOP
      IF c !~ '^[A-Z]{2}$' THEN RETURN format('by_country: invalid country "%s"', c); END IF;
      prob := private.country_discount_block_problem(cv);
      IF prob IS NOT NULL THEN RETURN format('by_country[%s]: %s', c, prob); END IF;
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.country_discount_block_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.country_discount_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- A discount-percentage scalar (the `quarterly_discount_percentage` platform setting): a whole integer
-- 0–100 (0 = no discount). NULL when valid, else the first problem. The guard trigger below calls this
-- on every write of the scalar, so a bad value is refused on the versioned save AND a direct write.
CREATE OR REPLACE FUNCTION private.discount_percentage_problem(v jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE n numeric;
BEGIN
  IF v IS NULL OR jsonb_typeof(v) IS DISTINCT FROM 'number' THEN RETURN 'must be a number'; END IF;
  n := (v #>> '{}')::numeric;
  IF n <> trunc(n) THEN RETURN 'must be a whole number'; END IF;
  IF n < 0 OR n > 100 THEN RETURN 'must be between 0 and 100'; END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.discount_percentage_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ── 2. Carry `country_discount` through every config-snapshot writer + validate on save ────────────
-- Same in-place, attribute-preserving, idempotent rewrite M598/M687/M689/M691 used. Each allowlist now
-- ends in 'country_plan_price' /* M691: per-country plan price */ (exactly once per function); append
-- the new key after it. _save_commercial_config_impl also gains validation, prepended before M691's
-- country_plan_price validation block.
DO $m692_config$
DECLARE
  r record;
  v_oid oid;
  v_count int;
  v_def text;
  v_before record;
  v_after record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public.guard_commercial_settings()',
     '''country_plan_price'' /\* M691: per-country plan price \*/',
     '''country_plan_price'' /* M691: per-country plan price */, ''country_discount'' /* M692: per-country billing discount */, ''quarterly_discount_percentage'' /* M692: quarterly discount scalar */',
     'M692: per-country billing discount'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     '''country_plan_price'' /\* M691: per-country plan price \*/',
     '''country_plan_price'' /* M691: per-country plan price */, ''country_discount'' /* M692: per-country billing discount */, ''quarterly_discount_percentage'' /* M692: quarterly discount scalar */',
     'M692: per-country billing discount'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     'IF p_key = ''country_plan_price'' AND private\.country_plan_price_problem',
     'IF p_key = ''country_discount'' AND private.country_discount_problem(p_value) IS NOT NULL THEN
    RAISE EXCEPTION ''country_discount: %'', private.country_discount_problem(p_value); /* M692: validated */
  END IF;
  IF p_key = ''country_plan_price'' AND private.country_plan_price_problem',
     'M692: validated'),
    ('public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
     '''country_plan_price'' /\* M691: per-country plan price \*/',
     '''country_plan_price'' /* M691: per-country plan price */, ''country_discount'' /* M692: per-country billing discount */, ''quarterly_discount_percentage'' /* M692: quarterly discount scalar */',
     'M692: per-country billing discount'),
    ('public.switch_country_provider(text,text,uuid,uuid)',
     '''country_plan_price'' /\* M691: per-country plan price \*/',
     '''country_plan_price'' /* M691: per-country plan price */, ''country_discount'' /* M692: per-country billing discount */, ''quarterly_discount_percentage'' /* M692: quarterly discount scalar */',
     'M692: per-country billing discount'),
    ('public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)',
     '''country_plan_price'' /\* M691: per-country plan price \*/',
     '''country_plan_price'' /* M691: per-country plan price */, ''country_discount'' /* M692: per-country billing discount */, ''quarterly_discount_percentage'' /* M692: quarterly discount scalar */',
     'M692: per-country billing discount'),
    -- The guard trigger enforces quarterly_discount_percentage's integer 0–100 range on EVERY write
    -- (versioned save and direct) — it fires BEFORE INSERT/UPDATE on platform_settings, so a direct
    -- service_role write of a bad value is refused too, not just the versioned save. Inserted before
    -- the trigger's final RETURN; single-match on that line.
    ('public.guard_commercial_settings()',
     'IF TG_OP = ''DELETE'' THEN RETURN OLD; ELSE RETURN NEW; END IF;',
     'IF TG_OP IN (''INSERT'', ''UPDATE'') AND NEW.key = ''quarterly_discount_percentage''
     AND private.discount_percentage_problem(NEW.value) IS NOT NULL THEN
    RAISE EXCEPTION ''quarterly_discount_percentage: %'', private.discount_percentage_problem(NEW.value); /* M692: quarterly 0-100 guard */
  END IF;
  IF TG_OP = ''DELETE'' THEN RETURN OLD; ELSE RETURN NEW; END IF;',
     'M692: quarterly 0-100 guard')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M692: % is missing', r.sig; END IF;
    IF (SELECT prosrc FROM pg_proc WHERE oid = v_oid) LIKE '%' || r.marker || '%' THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_proc WHERE oid = v_oid), r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M692: % matches % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
    v_def := regexp_replace(pg_get_functiondef(v_oid), r.pattern, r.replacement);
    EXECUTE v_def;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
      RAISE EXCEPTION 'M692: % lost an attribute on rewrite', r.sig;
    END IF;
  END LOOP;

  -- Every function that writes a config snapshot must carry the key, or a save silently drops it.
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosrc FROM pg_proc p
            WHERE p.prosrc ~ 'INSERT\s+INTO\s+(public\.)?platform_config_versions' LOOP
    IF r.prosrc NOT LIKE '%''country_discount''%' THEN
      RAISE EXCEPTION 'M692: % writes a config snapshot without country_discount', r.sig;
    END IF;
    IF r.prosrc NOT LIKE '%''quarterly_discount_percentage''%' THEN
      RAISE EXCEPTION 'M692: % writes a config snapshot without quarterly_discount_percentage', r.sig;
    END IF;
  END LOOP;
END $m692_config$;

COMMIT;
