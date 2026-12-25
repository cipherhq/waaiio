-- ════════════════════════════════════════════════════════════════════════════
-- M689 — per-country merchant-sales fee (Nigeria pricing build, requirements B1/F2/S2/S3/S6)
--
-- Adds an optional `country_fee` key to the versioned commercial config. It lets an authorized
-- config save set the platform merchant-sales fee percentage per subscription tier, globally
-- (`default`) and/or per country (`by_country`). Shape: { default?: {<tier>: pct},
-- by_country?: { "NG": { "free": 3.5, "growth": 0, "business": 0 }, ... } } — tiers are the three
-- known ones, pct is 0–100.
--
-- Resolution (shared SQL lookup `private.country_fee_for_country`, mirrored in TypeScript's
-- resolveCountryFee): for (country, tier) take the per-country value if set, else the global
-- `default` value if set, else NULL — and NULL means "no country override, use today's fee
-- precedence" (custom_fee_percentage, then category_fee_rates, then the tier default). A set value
-- wins over category_fee_rates and the tier default, never over a per-business custom override.
-- This is a NEW key, separate from `countries.pricing.feePercentage` (display/pricing, M458) and
-- from `category_fee_rates`.
--
-- ACTIVATION GATE: this migration changes NOTHING on merge. It only adds the resolver, the
-- validators, the config plumbing so the key survives saves, and the optional `country` key on the
-- fee_basis guard. No `country_fee` value is written anywhere here, so every business keeps today's
-- fee on every route until an authorized Owner config save sets a value (the switch-flip) — the
-- same discipline M687 used for plan_features.
--
-- DB invariants: the three new helpers are SECURITY INVOKER with an empty search_path and are
-- REVOKEd from PUBLIC/anon/authenticated/service_role (no new SECURITY DEFINER surface; DB-001/
-- DB-002/DB-006 unaffected). The config-writer functions and validate_fee_basis are rewritten in
-- place, preserving namespace, security, config, owner and ACL (asserted), exactly as M598/M687 did.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── 1. Validators ───────────────────────────────────────────────────────────
-- A tier block maps subscription tier -> fee percentage. Used for `default` and each
-- `by_country` entry. Tiers are the three known ones; the percentage is a number in [0, 100].
CREATE OR REPLACE FUNCTION private.country_fee_block_problem(block jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; v jsonb; n numeric;
BEGIN
  IF jsonb_typeof(block) IS DISTINCT FROM 'object' THEN RETURN 'must be an object'; END IF;
  FOR k, v IN SELECT * FROM jsonb_each(block) LOOP
    IF k NOT IN ('free', 'growth', 'business') THEN
      RETURN format('tier "%s" must be one of free, growth, business', k);
    END IF;
    IF jsonb_typeof(v) IS DISTINCT FROM 'number' THEN
      RETURN format('tier "%s" fee must be a number', k);
    END IF;
    n := (v #>> '{}')::numeric;
    IF n < 0 OR n > 100 THEN
      RETURN format('tier "%s" fee must be between 0 and 100', k);
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

-- The full `country_fee` value: an object with optional `default` and `by_country` blocks.
CREATE OR REPLACE FUNCTION private.country_fee_problem(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; c text; cv jsonb; prob text;
BEGIN
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RETURN 'country_fee must be an object'; END IF;
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF k NOT IN ('default', 'by_country') THEN RETURN format('unknown key "%s"', k); END IF;
  END LOOP;
  IF p ? 'default' THEN
    prob := private.country_fee_block_problem(p -> 'default');
    IF prob IS NOT NULL THEN RETURN format('default: %s', prob); END IF;
  END IF;
  IF p ? 'by_country' THEN
    IF jsonb_typeof(p -> 'by_country') IS DISTINCT FROM 'object' THEN RETURN 'by_country must be an object'; END IF;
    FOR c, cv IN SELECT * FROM jsonb_each(p -> 'by_country') LOOP
      IF c !~ '^[A-Z]{2}$' THEN RETURN format('by_country: invalid country "%s"', c); END IF;
      prob := private.country_fee_block_problem(cv);
      IF prob IS NOT NULL THEN RETURN format('by_country[%s]: %s', c, prob); END IF;
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

-- ── 2. Resolver (shared SQL lookup) ───────────────────────────────────────────
-- The fee percentage override for one tier in one country, or NULL for "no override, use today's
-- precedence". Takes the full config snapshot so callers pass the effective config, as the
-- reply_fair_use / plan_features resolvers do. Readers that hold a platform_settings row instead
-- of a snapshot wrap it as jsonb_build_object('country_fee', <value>) and pass that.
CREATE OR REPLACE FUNCTION private.country_fee_for_country(p_snapshot jsonb, p_country text, p_tier text)
RETURNS numeric
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE cf jsonb; r jsonb;
BEGIN
  cf := p_snapshot -> 'country_fee';
  IF jsonb_typeof(cf) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  IF p_country IS NOT NULL THEN
    r := cf -> 'by_country' -> p_country -> p_tier;
    IF jsonb_typeof(r) = 'number' THEN RETURN (r #>> '{}')::numeric; END IF;
  END IF;
  r := cf -> 'default' -> p_tier;
  IF jsonb_typeof(r) = 'number' THEN RETURN (r #>> '{}')::numeric; END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.country_fee_block_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.country_fee_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.country_fee_for_country(jsonb, text, text) FROM PUBLIC, anon, authenticated, service_role;

-- ── 3. Carry `country_fee` through every config-snapshot writer + validate on save ──────────
-- Same in-place, attribute-preserving, idempotent rewrite M598/M687 used. Each allowlist already
-- ends in 'plan_features' /* M687: per-country plan features */ (exactly once per function);
-- append the new key after it. _save_commercial_config_impl also gains validation.
DO $m689_config$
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
     '''plan_features'' /\* M687: per-country plan features \*/',
     '''plan_features'' /* M687: per-country plan features */, ''country_fee'' /* M689: per-country merchant-sales fee */',
     'M689: per-country merchant-sales fee'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     '''plan_features'' /\* M687: per-country plan features \*/',
     '''plan_features'' /* M687: per-country plan features */, ''country_fee'' /* M689: per-country merchant-sales fee */',
     'M689: per-country merchant-sales fee'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     'IF p_key = ''plan_features'' AND private\.plan_features_problem',
     'IF p_key = ''country_fee'' AND private.country_fee_problem(p_value) IS NOT NULL THEN
    RAISE EXCEPTION ''country_fee: %'', private.country_fee_problem(p_value); /* M689: validated */
  END IF;
  IF p_key = ''plan_features'' AND private.plan_features_problem',
     'M689: validated'),
    ('public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
     '''plan_features'' /\* M687: per-country plan features \*/',
     '''plan_features'' /* M687: per-country plan features */, ''country_fee'' /* M689: per-country merchant-sales fee */',
     'M689: per-country merchant-sales fee'),
    ('public.switch_country_provider(text,text,uuid,uuid)',
     '''plan_features'' /\* M687: per-country plan features \*/',
     '''plan_features'' /* M687: per-country plan features */, ''country_fee'' /* M689: per-country merchant-sales fee */',
     'M689: per-country merchant-sales fee'),
    ('public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)',
     '''plan_features'' /\* M687: per-country plan features \*/',
     '''plan_features'' /* M687: per-country plan features */, ''country_fee'' /* M689: per-country merchant-sales fee */',
     'M689: per-country merchant-sales fee')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M689: % is missing', r.sig; END IF;
    IF (SELECT prosrc FROM pg_proc WHERE oid = v_oid) LIKE '%' || r.marker || '%' THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_proc WHERE oid = v_oid), r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M689: % matches % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
    v_def := regexp_replace(pg_get_functiondef(v_oid), r.pattern, r.replacement);
    EXECUTE v_def;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
      RAISE EXCEPTION 'M689: % lost an attribute on rewrite', r.sig;
    END IF;
  END LOOP;

  -- Every function that writes a config snapshot must carry the key, or a save silently drops it.
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosrc FROM pg_proc p
            WHERE p.prosrc ~ 'INSERT\s+INTO\s+(public\.)?platform_config_versions' LOOP
    IF r.prosrc NOT LIKE '%''country_fee''%' THEN
      RAISE EXCEPTION 'M689: % writes a config snapshot without country_fee', r.sig;
    END IF;
  END LOOP;
END $m689_config$;

-- ── 4. Allow the optional `country` key on fee_basis (pinned at initiation) ──────────────────────
-- validate_fee_basis (M609) whitelists fee_basis keys and rejects unknown ones. The v1 fee path
-- now pins the business country with the basis so completion resolves the same (country, tier)
-- override; add `country` as an optional key, validated as a 2-letter uppercase code when present.
-- Attribute-preserving in-place rewrite, same technique as section 3.
DO $m689_basis$
DECLARE
  r record;
  v_oid oid;
  v_count int;
  v_def text;
  v_before record;
  v_after record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public.validate_fee_basis()',
     '''waaiio_delivery_amount''\s*\]',
     '''waaiio_delivery_amount'',
    ''country'' /* M689: optional, the business country the basis was pinned for */
  ]',
     'M689: optional, the business country'),
    ('public.validate_fee_basis()',
     '-- M609: waaiio_delivery_amount, when present, is a positive number',
     '-- M689: country, when present, is a 2-letter uppercase code (the pinned business country).
    IF NEW.fee_basis ? ''country'' AND (jsonb_typeof(NEW.fee_basis -> ''country'') <> ''string''
       OR (NEW.fee_basis ->> ''country'') !~ ''^[A-Z]{2}$'') THEN
      RAISE EXCEPTION ''fee_basis.country must be a 2-letter country code'';
    END IF;
    -- M609: waaiio_delivery_amount, when present, is a positive number',
     'M689: country, when present')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M689: % is missing', r.sig; END IF;
    IF (SELECT prosrc FROM pg_proc WHERE oid = v_oid) LIKE '%' || r.marker || '%' THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_proc WHERE oid = v_oid), r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M689: % matches % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
    v_def := regexp_replace(pg_get_functiondef(v_oid), r.pattern, r.replacement);
    EXECUTE v_def;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
      RAISE EXCEPTION 'M689: % lost an attribute on rewrite', r.sig;
    END IF;
  END LOOP;
END $m689_basis$;

-- ── 5. Thread the country override into the two pinned-snapshot fee readers ──────────────────────
-- web_bank_fee_647 and bind_merchant_tax_fee_980 compute the fee from the pinned config snapshot
-- (v1) or legacy platform_settings (v0). Insert the per-country override into the percentage
-- COALESCE, AFTER the per-business custom override and BEFORE category/tier — exactly the TS
-- precedence (custom > country_fee > category > tier). Percentage only; the flat is unchanged.
-- Inert: country_fee_for_country returns NULL until a value is set, so COALESCE falls straight
-- through to today's category/tier result. The three recurring-subscription finalisers (structurally
-- a larger change: a new record field + a nested block) are threaded in M690. Same attribute-
-- preserving, idempotent, exactly-once in-place rewrite as sections 3–4.
DO $m689_readers$
DECLARE
  r record;
  v_oid oid;
  v_count int;
  v_def text;
  v_before record;
  v_after record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    -- web_bank_fee_647, v1 (pinned snapshot in scope as `snapshot`, country from the full business row)
    ('private.web_bank_fee_647(uuid,numeric,text)',
     'pct:=COALESCE\(b\.custom_fee_percentage,\(snapshot->''category_fee_rates''',
     'pct:=COALESCE(b.custom_fee_percentage,private.country_fee_for_country(snapshot,b.country_code,tier),(snapshot->''category_fee_rates''',
     'country_fee_for_country(snapshot,'),
    -- web_bank_fee_647, v0 (legacy platform_settings; wrap the country_fee row as a snapshot fragment)
    ('private.web_bank_fee_647(uuid,numeric,text)',
     'pct:=COALESCE\(b\.custom_fee_percentage,\(tier_config->>''feePercentage''\)::numeric\);',
     'pct:=COALESCE(b.custom_fee_percentage,private.country_fee_for_country(jsonb_build_object(''country_fee'',(SELECT value::jsonb FROM public.platform_settings WHERE key=''country_fee'')),b.country_code,tier),(tier_config->>''feePercentage'')::numeric);',
     'country_fee_for_country(jsonb_build_object'),
    -- bind_merchant_tax_fee_980, v0 legacy branch: add country_code to the business lookup
    ('public.bind_merchant_tax_fee_980(uuid)',
     'SELECT subscription_tier,custom_fee_percentage,custom_fee_flat INTO b FROM public\.businesses',
     'SELECT subscription_tier,custom_fee_percentage,custom_fee_flat,country_code INTO b FROM public.businesses',
     'custom_fee_flat,country_code INTO b'),
    -- bind_merchant_tax_fee_980, v1 (pinned snapshot `config`; country pinned on the fee_basis)
    ('public.bind_merchant_tax_fee_980(uuid)',
     'pct:=COALESCE\(\(p\.fee_basis->>''custom_fee_percentage''\)::numeric,',
     'pct:=COALESCE((p.fee_basis->>''custom_fee_percentage'')::numeric,private.country_fee_for_country(config,p.fee_basis->>''country'',tier),',
     'country_fee_for_country(config,'),
    -- bind_merchant_tax_fee_980, v0 legacy branch percentage
    ('public.bind_merchant_tax_fee_980(uuid)',
     'pct:=COALESCE\(b\.custom_fee_percentage,\(tiers->tier->>''feePercentage''\)::numeric\);',
     'pct:=COALESCE(b.custom_fee_percentage,private.country_fee_for_country(jsonb_build_object(''country_fee'',(SELECT value::jsonb FROM public.platform_settings WHERE key=''country_fee'')),b.country_code,tier),(tiers->tier->>''feePercentage'')::numeric);',
     'country_fee_for_country(jsonb_build_object')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M689: % is missing', r.sig; END IF;
    IF (SELECT prosrc FROM pg_proc WHERE oid = v_oid) LIKE '%' || r.marker || '%' THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_proc WHERE oid = v_oid), r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M689: % anchor matched % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
    v_def := regexp_replace(pg_get_functiondef(v_oid), r.pattern, r.replacement);
    EXECUTE v_def;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
      RAISE EXCEPTION 'M689: % lost an attribute on rewrite', r.sig;
    END IF;
  END LOOP;
END $m689_readers$;

COMMIT;
