-- ════════════════════════════════════════════════════════════════════════════
-- M691 — per-country plan price (Nigeria pricing build, requirements B1/F1)
--
-- Adds an optional `country_plan_price` key to the versioned commercial config. It lets an
-- authorized config save override the monthly plan price (and, because Paystack takes the amount
-- from the plan code, the matching provider plan refs) per subscription tier, globally (`default`)
-- and/or per country (`by_country`). Shape:
--   { default?: { <tier>: { price: <number>, provider_plan_refs?: { paystack?, stripe?, flutterwave? } } },
--     by_country?: { "NG": { "growth": { "price": 18999, "provider_plan_refs": { "paystack": "PLN_x" } }, ... } } }
-- Tiers are the three known ones; price is a positive number in major units.
--
-- Resolution (TypeScript `resolveCountryPlanPrice`, the only readers — checkout, renewal price
-- authority and the public pricing page): for (country, tier) take the per-country entry if set,
-- else the global `default` entry if set, else NULL — and NULL means "no override, use today's
-- `countries.pricing[tier]` (price + provider_plan_refs) exactly". A set entry's price (and refs,
-- when given) win for that tier only. This is a NEW key, separate from the `countries` table
-- (left untouched) and from `country_fee` (M689, the sales-fee percentage, a different concern).
--
-- ACTIVATION GATE: this migration changes NOTHING on merge. It only adds the validators and the
-- config plumbing so the key survives saves. No `country_plan_price` value is written anywhere
-- here, so every business keeps today's `countries.pricing` price and plan code on every path
-- until an authorized Owner config save sets a value (the switch-flip) — the same discipline M687
-- (plan_features) and M689 (country_fee) used. The Nigeria N18,999 / N47,999 figures and their new
-- Paystack plan codes are NOT written here; they are set at the Owner's activation step, alongside
-- the deferred read of what existing subscribers pay at renewal.
--
-- Plan price is read only in TypeScript (no SQL function computes it), so unlike M689 this migration
-- adds NO SQL resolver, does NOT touch validate_fee_basis, and threads NOTHING into the fee readers.
-- It only (1) validates the key and (2) carries it through the config-snapshot writers.
--
-- DB invariants: the two new validators are SECURITY INVOKER with an empty search_path and are
-- REVOKEd from PUBLIC/anon/authenticated/service_role (no new SECURITY DEFINER surface; DB-001/
-- DB-002/DB-006 unaffected). The config-writer functions are rewritten in place, preserving
-- namespace, security, config, owner and ACL (asserted), exactly as M598/M687/M689 did.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── 1. Validators ───────────────────────────────────────────────────────────
-- A tier block maps subscription tier -> { price, provider_plan_refs? }. Used for `default` and each
-- `by_country` entry. Tiers are the three known ones; price is a positive number (major units);
-- provider_plan_refs, when present, maps known providers to non-empty string plan codes.
CREATE OR REPLACE FUNCTION private.country_plan_price_block_problem(block jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; v jsonb; kk text; pk text; pv jsonb; n numeric;
BEGIN
  IF jsonb_typeof(block) IS DISTINCT FROM 'object' THEN RETURN 'must be an object'; END IF;
  FOR k, v IN SELECT * FROM jsonb_each(block) LOOP
    IF k NOT IN ('free', 'growth', 'business') THEN
      RETURN format('tier "%s" must be one of free, growth, business', k);
    END IF;
    IF jsonb_typeof(v) IS DISTINCT FROM 'object' THEN
      RETURN format('tier "%s" must be an object with a price', k);
    END IF;
    FOR kk IN SELECT jsonb_object_keys(v) LOOP
      IF kk NOT IN ('price', 'provider_plan_refs') THEN
        RETURN format('tier "%s": unknown key "%s"', k, kk);
      END IF;
    END LOOP;
    IF jsonb_typeof(v -> 'price') IS DISTINCT FROM 'number' THEN
      RETURN format('tier "%s" price must be a number', k);
    END IF;
    n := (v ->> 'price')::numeric;
    IF n <= 0 THEN
      RETURN format('tier "%s" price must be greater than 0', k);
    END IF;
    IF v ? 'provider_plan_refs' THEN
      IF jsonb_typeof(v -> 'provider_plan_refs') IS DISTINCT FROM 'object' THEN
        RETURN format('tier "%s" provider_plan_refs must be an object', k);
      END IF;
      FOR pk, pv IN SELECT * FROM jsonb_each(v -> 'provider_plan_refs') LOOP
        IF pk NOT IN ('paystack', 'stripe', 'flutterwave') THEN
          RETURN format('tier "%s" provider_plan_refs: unknown provider "%s"', k, pk);
        END IF;
        IF jsonb_typeof(pv) IS DISTINCT FROM 'string' OR length(pv #>> '{}') = 0 THEN
          RETURN format('tier "%s" provider_plan_refs[%s] must be a non-empty string', k, pk);
        END IF;
      END LOOP;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

-- The full `country_plan_price` value: an object with optional `default` and `by_country` blocks.
CREATE OR REPLACE FUNCTION private.country_plan_price_problem(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; c text; cv jsonb; prob text;
BEGIN
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RETURN 'country_plan_price must be an object'; END IF;
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF k NOT IN ('default', 'by_country') THEN RETURN format('unknown key "%s"', k); END IF;
  END LOOP;
  IF p ? 'default' THEN
    prob := private.country_plan_price_block_problem(p -> 'default');
    IF prob IS NOT NULL THEN RETURN format('default: %s', prob); END IF;
  END IF;
  IF p ? 'by_country' THEN
    IF jsonb_typeof(p -> 'by_country') IS DISTINCT FROM 'object' THEN RETURN 'by_country must be an object'; END IF;
    FOR c, cv IN SELECT * FROM jsonb_each(p -> 'by_country') LOOP
      IF c !~ '^[A-Z]{2}$' THEN RETURN format('by_country: invalid country "%s"', c); END IF;
      prob := private.country_plan_price_block_problem(cv);
      IF prob IS NOT NULL THEN RETURN format('by_country[%s]: %s', c, prob); END IF;
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.country_plan_price_block_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.country_plan_price_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ── 2. Carry `country_plan_price` through every config-snapshot writer + validate on save ──────────
-- Same in-place, attribute-preserving, idempotent rewrite M598/M687/M689 used. Each allowlist now
-- ends in 'country_fee' /* M689: per-country merchant-sales fee */ (exactly once per function);
-- append the new key after it. _save_commercial_config_impl also gains validation, prepended before
-- M689's country_fee validation block.
DO $m691_config$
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
     '''country_fee'' /\* M689: per-country merchant-sales fee \*/',
     '''country_fee'' /* M689: per-country merchant-sales fee */, ''country_plan_price'' /* M691: per-country plan price */',
     'M691: per-country plan price'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     '''country_fee'' /\* M689: per-country merchant-sales fee \*/',
     '''country_fee'' /* M689: per-country merchant-sales fee */, ''country_plan_price'' /* M691: per-country plan price */',
     'M691: per-country plan price'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     'IF p_key = ''country_fee'' AND private\.country_fee_problem',
     'IF p_key = ''country_plan_price'' AND private.country_plan_price_problem(p_value) IS NOT NULL THEN
    RAISE EXCEPTION ''country_plan_price: %'', private.country_plan_price_problem(p_value); /* M691: validated */
  END IF;
  IF p_key = ''country_fee'' AND private.country_fee_problem',
     'M691: validated'),
    ('public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
     '''country_fee'' /\* M689: per-country merchant-sales fee \*/',
     '''country_fee'' /* M689: per-country merchant-sales fee */, ''country_plan_price'' /* M691: per-country plan price */',
     'M691: per-country plan price'),
    ('public.switch_country_provider(text,text,uuid,uuid)',
     '''country_fee'' /\* M689: per-country merchant-sales fee \*/',
     '''country_fee'' /* M689: per-country merchant-sales fee */, ''country_plan_price'' /* M691: per-country plan price */',
     'M691: per-country plan price'),
    ('public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)',
     '''country_fee'' /\* M689: per-country merchant-sales fee \*/',
     '''country_fee'' /* M689: per-country merchant-sales fee */, ''country_plan_price'' /* M691: per-country plan price */',
     'M691: per-country plan price')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M691: % is missing', r.sig; END IF;
    IF (SELECT prosrc FROM pg_proc WHERE oid = v_oid) LIKE '%' || r.marker || '%' THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_proc WHERE oid = v_oid), r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M691: % matches % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
    v_def := regexp_replace(pg_get_functiondef(v_oid), r.pattern, r.replacement);
    EXECUTE v_def;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
      RAISE EXCEPTION 'M691: % lost an attribute on rewrite', r.sig;
    END IF;
  END LOOP;

  -- Every function that writes a config snapshot must carry the key, or a save silently drops it.
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosrc FROM pg_proc p
            WHERE p.prosrc ~ 'INSERT\s+INTO\s+(public\.)?platform_config_versions' LOOP
    IF r.prosrc NOT LIKE '%''country_plan_price''%' THEN
      RAISE EXCEPTION 'M691: % writes a config snapshot without country_plan_price', r.sig;
    END IF;
  END LOOP;
END $m691_config$;

COMMIT;
