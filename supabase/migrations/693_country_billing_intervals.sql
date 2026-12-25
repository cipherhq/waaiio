-- ════════════════════════════════════════════════════════════════════════════
-- M693 — billing-interval foundation + per-country interval gate (Nigeria pricing build, F18/S12 slice 2)
--
-- Three jobs, all inert on merge:
--
-- (1) ALLOW 'quarter' on subscriptions.billing_interval. M215 set the CHECK to ('month','year');
--     this widens it to ('month','quarter','year') so a quarterly subscription row can exist once the
--     payment paths start writing one (slice 4). Widening a CHECK writes nothing and rejects nothing
--     that was valid before — every existing 'month'/'year' row stays valid — so this changes no
--     behaviour on merge. No code writes 'quarter' until the gated payment paths land.
--
-- (2) Add an optional `country_intervals` key to the versioned commercial config: the server-side gate
--     for which billing intervals a country may START a new purchase on. Shape:
--       { default?: ["month", ...], by_country?: { "NG": ["month","quarter","year"], ... } }
--     Each value lists the ENABLED intervals. Resolution (TypeScript `resolveCountryIntervals`): take the
--     per-country list if set and valid, else the global `default`, else none — and 'month' is ALWAYS
--     allowed whatever the config says, so a missing, malformed or unreadable config means month-only.
--     Until an authorized save sets a country's list, every country is month-only, so quarterly/annual
--     stay refused server-side. This migration only stores+validates the key; the payment paths that
--     consult it (and that pin the chosen interval + expected amount at checkout initiation, so a
--     config change can never strand money already taken) land in later slices.
--
-- (3) Validate the new key on save and carry it through every config-snapshot writer, so an admin save
--     cannot store a malformed gate or silently drop it.
--
-- ACTIVATION GATE: this migration changes NOTHING on merge. No `country_intervals` value is written, so
-- `resolveCountryIntervals` has no live caller and every country is month-only; the existing month-only
-- refusals in subscribe/verify/webhooks and activate_paid_subscription (M418) are untouched and still
-- reject every non-month interval. Quarterly/annual cannot be switched on until all of F18/S12's slices
-- (interval acceptance, provider plan codes, webhooks, monthly credit, cancel refund, UI) are merged —
-- see the activation checklist. Same discipline M689 (country_fee) and M691 (country_plan_price) used.
--
-- Interval enablement is read only in TypeScript (no SQL function computes it), so like M691 this
-- migration adds NO SQL resolver, does NOT touch validate_fee_basis or activate_paid_subscription, and
-- threads NOTHING into the fee readers. It only (1) widens the CHECK, (2) validates the new key and
-- (3) carries it through the config-snapshot writers.
--
-- DB invariants: the two new validators are SECURITY INVOKER with an empty search_path and are REVOKEd
-- from PUBLIC/anon/authenticated/service_role (no new SECURITY DEFINER surface; DB-001/DB-002/DB-006
-- unaffected). The config-writer functions are rewritten in place, preserving namespace, security,
-- config, owner and ACL (asserted), exactly as M598/M687/M689/M691/M692 did. The writer rewrite anchors
-- on M691's `country_plan_price` allowlist entry, not M692's, so this slice is independent of M692's
-- merge order (both append after the same M691 anchor).
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── 0. Allow 'quarter' on subscriptions.billing_interval (M215 set month|year) ──
ALTER TABLE public.subscriptions DROP CONSTRAINT IF EXISTS chk_billing_interval;
ALTER TABLE public.subscriptions ADD CONSTRAINT chk_billing_interval CHECK (billing_interval IN ('month', 'quarter', 'year'));

-- ── 1. Validators ────────────────────────────────────────────────────────────
-- An interval list is an array of enabled intervals, each one of 'month' | 'quarter' | 'year'. Used for
-- `default` and each `by_country` entry.
CREATE OR REPLACE FUNCTION private.country_intervals_list_problem(list jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE e jsonb;
BEGIN
  IF jsonb_typeof(list) IS DISTINCT FROM 'array' THEN RETURN 'must be an array of intervals'; END IF;
  FOR e IN SELECT * FROM jsonb_array_elements(list) LOOP
    IF jsonb_typeof(e) IS DISTINCT FROM 'string' THEN
      RETURN 'each interval must be a string';
    END IF;
    IF (e #>> '{}') NOT IN ('month', 'quarter', 'year') THEN
      RETURN format('interval "%s" must be one of month, quarter, year', e #>> '{}');
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

-- The full `country_intervals` value: an object with optional `default` and `by_country` blocks.
CREATE OR REPLACE FUNCTION private.country_intervals_problem(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; c text; cv jsonb; prob text;
BEGIN
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RETURN 'country_intervals must be an object'; END IF;
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF k NOT IN ('default', 'by_country') THEN RETURN format('unknown key "%s"', k); END IF;
  END LOOP;
  IF p ? 'default' THEN
    prob := private.country_intervals_list_problem(p -> 'default');
    IF prob IS NOT NULL THEN RETURN format('default: %s', prob); END IF;
  END IF;
  IF p ? 'by_country' THEN
    IF jsonb_typeof(p -> 'by_country') IS DISTINCT FROM 'object' THEN RETURN 'by_country must be an object'; END IF;
    FOR c, cv IN SELECT * FROM jsonb_each(p -> 'by_country') LOOP
      IF c !~ '^[A-Z]{2}$' THEN RETURN format('by_country: invalid country "%s"', c); END IF;
      prob := private.country_intervals_list_problem(cv);
      IF prob IS NOT NULL THEN RETURN format('by_country[%s]: %s', c, prob); END IF;
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.country_intervals_list_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.country_intervals_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ── 2. Carry `country_intervals` through every config-snapshot writer + validate on save ────────────
-- Same in-place, attribute-preserving, idempotent rewrite M598/M687/M689/M691/M692 used. Each allowlist
-- contains 'country_plan_price' /* M691: per-country plan price */ (exactly once per function); append
-- the new key after it. Anchoring on the M691 entry (not M692's country_discount) keeps this slice
-- independent of M692's merge order. _save_commercial_config_impl also gains validation, prepended
-- before M691's country_plan_price validation block.
DO $m693_config$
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
     '''country_plan_price'' /* M691: per-country plan price */, ''country_intervals'' /* M693: per-country enabled billing intervals */',
     'M693: per-country enabled billing intervals'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     '''country_plan_price'' /\* M691: per-country plan price \*/',
     '''country_plan_price'' /* M691: per-country plan price */, ''country_intervals'' /* M693: per-country enabled billing intervals */',
     'M693: per-country enabled billing intervals'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     'IF p_key = ''country_plan_price'' AND private\.country_plan_price_problem',
     'IF p_key = ''country_intervals'' AND private.country_intervals_problem(p_value) IS NOT NULL THEN
    RAISE EXCEPTION ''country_intervals: %'', private.country_intervals_problem(p_value); /* M693: validated */
  END IF;
  IF p_key = ''country_plan_price'' AND private.country_plan_price_problem',
     'M693: validated'),
    ('public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
     '''country_plan_price'' /\* M691: per-country plan price \*/',
     '''country_plan_price'' /* M691: per-country plan price */, ''country_intervals'' /* M693: per-country enabled billing intervals */',
     'M693: per-country enabled billing intervals'),
    ('public.switch_country_provider(text,text,uuid,uuid)',
     '''country_plan_price'' /\* M691: per-country plan price \*/',
     '''country_plan_price'' /* M691: per-country plan price */, ''country_intervals'' /* M693: per-country enabled billing intervals */',
     'M693: per-country enabled billing intervals'),
    ('public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)',
     '''country_plan_price'' /\* M691: per-country plan price \*/',
     '''country_plan_price'' /* M691: per-country plan price */, ''country_intervals'' /* M693: per-country enabled billing intervals */',
     'M693: per-country enabled billing intervals')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M693: % is missing', r.sig; END IF;
    IF (SELECT prosrc FROM pg_proc WHERE oid = v_oid) LIKE '%' || r.marker || '%' THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_proc WHERE oid = v_oid), r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M693: % matches % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
    v_def := regexp_replace(pg_get_functiondef(v_oid), r.pattern, r.replacement);
    EXECUTE v_def;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
      RAISE EXCEPTION 'M693: % lost an attribute on rewrite', r.sig;
    END IF;
  END LOOP;

  -- Every function that writes a config snapshot must carry the key, or a save silently drops it.
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosrc FROM pg_proc p
            WHERE p.prosrc ~ 'INSERT\s+INTO\s+(public\.)?platform_config_versions' LOOP
    IF r.prosrc NOT LIKE '%''country_intervals''%' THEN
      RAISE EXCEPTION 'M693: % writes a config snapshot without country_intervals', r.sig;
    END IF;
  END LOOP;
END $m693_config$;

COMMIT;
