-- ════════════════════════════════════════════════════════════════════════════
-- M687 — per-country plan features (Nigeria pricing build, requirement S10, shape A)
--
-- Adds an optional `plan_features` key to the versioned commercial config. It lets an
-- authorized config save move a SELF-SERVICE capability (e.g. feedback, poll) to a different
-- subscription tier, globally (`default`) and/or per country (`by_country`). Admin-managed
-- capabilities (genuine_check) can never be moved.
--
-- Resolution (shared SQL lookup, mirrored in TypeScript): for (capability, country) take the
-- per-country value if set, else the global `default` value if set, else NULL — and NULL means
-- "no override, use the built-in default" (`CAPABILITY_TIER_REQUIREMENTS` in shared/capabilities.ts).
--
-- ACTIVATION GATE: this migration changes NOTHING on merge. It only adds the merge helper,
-- the validator and the config plumbing so the key survives saves. No `plan_features` value is
-- written anywhere here, so every business keeps the built-in default (feedback/poll stay free)
-- until an authorized Owner config save sets a value (the switch-flip). F8's 14-day grace runs
-- from that flip, not from this merge.
--
-- DB invariants: the two new helpers are SECURITY INVOKER with an empty search_path and are
-- REVOKEd from PUBLIC/anon/authenticated/service_role (no new SECURITY DEFINER surface; DB-001/
-- DB-002/DB-006 unaffected). The five config-writer functions are rewritten in place, preserving
-- namespace, security, config, owner and ACL (asserted), exactly as M598 did for reply_fair_use.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── 1. Validators ───────────────────────────────────────────────────────────
-- A tier block maps capability id -> subscription tier. Used for `default` and each
-- `by_country` entry. Admin-managed capabilities cannot appear; tiers are the three known ones.
CREATE OR REPLACE FUNCTION private.plan_features_tier_block_problem(block jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; v jsonb;
BEGIN
  IF jsonb_typeof(block) IS DISTINCT FROM 'object' THEN RETURN 'must be an object'; END IF;
  FOR k, v IN SELECT * FROM jsonb_each(block) LOOP
    -- Admin-managed capabilities (shared/capabilities.ts AdminManagedCapabilityId) are never movable.
    IF k = ANY (ARRAY['genuine_check']) THEN
      RETURN format('feature "%s" is admin-managed and cannot be moved', k);
    END IF;
    IF jsonb_typeof(v) IS DISTINCT FROM 'string' OR (v #>> '{}') NOT IN ('free', 'growth', 'business') THEN
      RETURN format('feature "%s" must be one of free, growth, business', k);
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

-- The full `plan_features` value: an object with optional `default` and `by_country` blocks.
CREATE OR REPLACE FUNCTION private.plan_features_problem(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; c text; cv jsonb; prob text;
BEGIN
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RETURN 'plan_features must be an object'; END IF;
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF k NOT IN ('default', 'by_country') THEN RETURN format('unknown key "%s"', k); END IF;
  END LOOP;
  IF p ? 'default' THEN
    prob := private.plan_features_tier_block_problem(p -> 'default');
    IF prob IS NOT NULL THEN RETURN format('default: %s', prob); END IF;
  END IF;
  IF p ? 'by_country' THEN
    IF jsonb_typeof(p -> 'by_country') IS DISTINCT FROM 'object' THEN RETURN 'by_country must be an object'; END IF;
    FOR c, cv IN SELECT * FROM jsonb_each(p -> 'by_country') LOOP
      IF c !~ '^[A-Z]{2}$' THEN RETURN format('by_country: invalid country "%s"', c); END IF;
      prob := private.plan_features_tier_block_problem(cv);
      IF prob IS NOT NULL THEN RETURN format('by_country[%s]: %s', c, prob); END IF;
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

-- ── 2. Resolver (shared SQL lookup) ───────────────────────────────────────────
-- The tier override for one capability in one country, or NULL for "use the built-in default".
-- Takes the full config snapshot so callers pass the effective config, as reply_fair_use does.
CREATE OR REPLACE FUNCTION private.plan_feature_tier_for_country(p_snapshot jsonb, p_capability text, p_country text)
RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE pf jsonb; r jsonb;
BEGIN
  pf := p_snapshot -> 'plan_features';
  IF jsonb_typeof(pf) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  IF p_country IS NOT NULL THEN
    r := pf -> 'by_country' -> p_country -> p_capability;
    IF jsonb_typeof(r) = 'string' THEN RETURN r #>> '{}'; END IF;
  END IF;
  r := pf -> 'default' -> p_capability;
  IF jsonb_typeof(r) = 'string' THEN RETURN r #>> '{}'; END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.plan_features_tier_block_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.plan_features_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.plan_feature_tier_for_country(jsonb, text, text) FROM PUBLIC, anon, authenticated, service_role;

-- ── 3. Carry `plan_features` through every config-snapshot writer + validate on save ──────────
-- Same in-place, attribute-preserving, idempotent rewrite M598 used for reply_fair_use. Each
-- allowlist already ends in 'reply_fair_use' /* M598: fair-use replies */ (exactly once per
-- function); append the new key after it. _save_commercial_config_impl also gains validation.
DO $m687_config$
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
     '''reply_fair_use'' /\* M598: fair-use replies \*/',
     '''reply_fair_use'' /* M598: fair-use replies */, ''plan_features'' /* M687: per-country plan features */',
     'M687: per-country plan features'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     '''reply_fair_use'' /\* M598: fair-use replies \*/',
     '''reply_fair_use'' /* M598: fair-use replies */, ''plan_features'' /* M687: per-country plan features */',
     'M687: per-country plan features'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     'IF\s+p_key\s*=\s*''messaging_topup_packages''\s+THEN',
     'IF p_key = ''plan_features'' AND private.plan_features_problem(p_value) IS NOT NULL THEN
    RAISE EXCEPTION ''plan_features: %'', private.plan_features_problem(p_value); /* M687: validated */
  END IF;
  IF p_key = ''messaging_topup_packages'' THEN',
     'M687: validated'),
    ('public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
     '''reply_fair_use'' /\* M598: fair-use replies \*/',
     '''reply_fair_use'' /* M598: fair-use replies */, ''plan_features'' /* M687: per-country plan features */',
     'M687: per-country plan features'),
    ('public.switch_country_provider(text,text,uuid,uuid)',
     '''reply_fair_use'' /\* M598: fair-use replies \*/',
     '''reply_fair_use'' /* M598: fair-use replies */, ''plan_features'' /* M687: per-country plan features */',
     'M687: per-country plan features'),
    ('public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)',
     '''reply_fair_use'' /\* M598: fair-use replies \*/',
     '''reply_fair_use'' /* M598: fair-use replies */, ''plan_features'' /* M687: per-country plan features */',
     'M687: per-country plan features')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M687: % is missing', r.sig; END IF;
    IF (SELECT prosrc FROM pg_proc WHERE oid = v_oid) LIKE '%' || r.marker || '%' THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_proc WHERE oid = v_oid), r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M687: % matches % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
    v_def := regexp_replace(pg_get_functiondef(v_oid), r.pattern, r.replacement);
    EXECUTE v_def;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
      RAISE EXCEPTION 'M687: % lost an attribute on rewrite', r.sig;
    END IF;
  END LOOP;

  -- Every function that writes a config snapshot must carry the key, or a save silently drops it.
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosrc FROM pg_proc p
            WHERE p.prosrc ~ 'INSERT\s+INTO\s+(public\.)?platform_config_versions' LOOP
    IF r.prosrc NOT LIKE '%''plan_features''%' THEN
      RAISE EXCEPTION 'M687: % writes a config snapshot without plan_features', r.sig;
    END IF;
  END LOOP;
END $m687_config$;

COMMIT;
