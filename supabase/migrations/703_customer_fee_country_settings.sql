-- ════════════════════════════════════════════════════════════════════════════
-- M703 — per-country pass-on payment fee settings, and the signed country reading
--        (requirements F6, F54, S11, S13, S23, S27)
--
-- Adds an optional `customer_fee` key to the versioned commercial config. It holds, per country:
-- whether the country is open, the standard local-card price of its gateway, the rounding unit
-- for the fee line, the example sale the settings page works from, which money routes are open,
-- and the written reading of that country's rules. It also holds one global emergency stop that
-- turns the fee line off in every country at once.
--
--   { "stop": false,
--     "by_country": {
--       "ZZ": { "open": false,
--               "price": { "percentage": 0, "flat_minor": 0,
--                          "flat_waived_below_minor": 0, "cap_minor": null },
--               "rounding_unit_minor": 100,
--               "example_sale_minor": 100000,
--               "routes": { "platform": false, "platform_split": false, "byo": false },
--               "reading": { "verdict": "unclear", "date_read": "...", "sources": ["..."],
--                            "reason": "...", "written_by": "...", "owner_signed_by": "...",
--                            "owner_signed_at": "...", "review_by": "...", "document": "...",
--                            "bank_transfer_sentence_allowed": false } } } }
--
-- THE GATE (S27). A country cannot be stored as open unless its reading's verdict is exactly
-- `allowed` AND every reading field is filled in. The check lives in the validator, which runs
-- inside every config-snapshot writer, so the admin page is not the gate: no writer, and no
-- direct call, can open a country without a complete "allowed" reading. Recording a
-- `not_allowed` or `unclear` reading therefore closes the country in the same save.
--
-- Belt and braces: `private.customer_fee_open` checks the verdict again on every read, so even a
-- row that somehow said `open` without an allowed verdict would still be treated as closed.
--
-- A PASSED REVIEW DATE NEVER CLOSES A COUNTRY (F54; Owner approval, detail 2). It is a reminder
-- for staff. `private.customer_fee_review_due` exists for the admin screen to show "Review due",
-- and `private.customer_fee_open` deliberately does not consult it.
--
-- ACTIVATION GATE: this migration changes NOTHING on merge. It adds the validators, the
-- resolvers and the config plumbing so the key survives a save. No `customer_fee` value is
-- written anywhere here, and an absent key, an absent country and an absent `open` all mean
-- closed — so the pass-on fee reaches nobody until an authorized Owner config save opens a
-- country, which needs its signed reading first. Same discipline as M687/M689/M691/M692.
--
-- NOT HERE, DELIBERATELY: the signed reading for any country, including the one the Owner signed
-- on 2026-12-25. Recording a reading is a settings save against live data, not a schema change:
-- it needs the Owner's authorization for that environment, and a reading's sources and reasoning
-- are private and must never enter this public repository (S27). The mechanism ships; the
-- readings are entered through the admin settings writer.
--
-- NOT ADDED TO THE CACHED SETTINGS READER, DELIBERATELY (S12): unlike M689/M691/M692 this key is
-- NOT added to `lib/platformSettings.ts`. The emergency stop must take effect on the very next
-- payment start, and that reader's cache can be 60 seconds stale. Payment starts read the
-- versioned settings directly; the uncached server reader arrives with the wiring slice.
--
-- DB invariants: the seven new helpers are SECURITY INVOKER with an empty search_path and are
-- REVOKEd from PUBLIC/anon/authenticated/service_role, so no new SECURITY DEFINER surface
-- (DB-001/DB-002/DB-006 unaffected). The config-writer functions are rewritten in place,
-- preserving namespace, security, config, owner and ACL (asserted), exactly as
-- M598/M687/M689/M691/M692 did. Rollback: docs/ops/703-customer-fee-country-settings-rollback.sql,
-- wired into the catalog rollback/re-apply proof (rolled back first, re-applied last).
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── 1. Validators ───────────────────────────────────────────────────────────
-- A `YYYY-MM-DD` date. Returns the date, or NULL when the text is not one. Used instead of a
-- bare cast so a malformed date becomes a readable message rather than an exception.
CREATE OR REPLACE FUNCTION private.customer_fee_date(t text) RETURNS date
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF t IS NULL OR t !~ '^\d{4}-\d{2}-\d{2}$' THEN RETURN NULL; END IF;
  BEGIN
    RETURN t::date;
  EXCEPTION WHEN others THEN
    RETURN NULL;
  END;
END;
$$;

-- The standard local-card price of one country's gateway. Minor units throughout.
--
-- THE PERCENTAGE CEILING (20). At 100% or more the fee line would have to cover a charge as large
-- as itself, so no line is ever enough; and well below 100 the fee line's fixed point stops being
-- reachable inside the calculator's iteration budget, so from roughly 88% upwards EVERY payment
-- would fail instead of the save failing once. 20 is a sanity bound, not a price: no card scheme
-- or acquirer charges a local-card rate in double digits, so it is several times the worst real
-- rate and cannot refuse a genuine setting, while sitting deep inside the region where the fixed
-- point settles in a handful of steps. Must stay equal to MAX_GATEWAY_PERCENTAGE in
-- lib/payments/customerFee.ts, which this mirrors; a test asserts both refuse the same values.
CREATE OR REPLACE FUNCTION private.customer_fee_price_problem(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; n numeric;
BEGIN
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RETURN 'price must be an object'; END IF;
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF k NOT IN ('percentage', 'flat_minor', 'flat_waived_below_minor', 'cap_minor') THEN
      RETURN format('price: unknown key "%s"', k);
    END IF;
  END LOOP;
  IF jsonb_typeof(p -> 'percentage') IS DISTINCT FROM 'number' THEN
    RETURN 'price.percentage must be a number';
  END IF;
  n := (p ->> 'percentage')::numeric;
  IF n < 0 OR n > 20 THEN RETURN 'price.percentage must be between 0 and 20'; END IF;
  IF round(n * 1000) <> n * 1000 THEN
    RETURN 'price.percentage must have at most three decimal places';
  END IF;
  FOR k IN SELECT unnest(ARRAY['flat_minor', 'flat_waived_below_minor']) LOOP
    IF jsonb_typeof(p -> k) IS DISTINCT FROM 'number' THEN
      RETURN format('price.%s must be a number', k);
    END IF;
    n := (p ->> k)::numeric;
    IF n < 0 OR n <> trunc(n) THEN
      RETURN format('price.%s must be a whole number of minor units, 0 or more', k);
    END IF;
  END LOOP;
  IF NOT p ? 'cap_minor' THEN RETURN 'price.cap_minor must be present (null for no cap)'; END IF;
  IF jsonb_typeof(p -> 'cap_minor') NOT IN ('number', 'null') THEN
    RETURN 'price.cap_minor must be null or a number';
  END IF;
  IF jsonb_typeof(p -> 'cap_minor') = 'number' THEN
    n := (p ->> 'cap_minor')::numeric;
    IF n < 0 OR n <> trunc(n) THEN
      RETURN 'price.cap_minor must be a whole number of minor units, 0 or more';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

-- Waaiio's own written reading of a country's rules (F54). EVERY field must be filled in: a
-- reading with anything missing can never open a country, whatever its verdict says.
CREATE OR REPLACE FUNCTION private.customer_fee_reading_problem(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; v jsonb; d_read date; d_signed date; d_review date; n int;
BEGIN
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RETURN 'must be an object'; END IF;
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF k NOT IN ('verdict', 'date_read', 'sources', 'reason', 'written_by', 'owner_signed_by',
                 'owner_signed_at', 'review_by', 'document', 'bank_transfer_sentence_allowed') THEN
      RETURN format('unknown key "%s"', k);
    END IF;
  END LOOP;

  IF (p ->> 'verdict') IS NULL OR (p ->> 'verdict') NOT IN ('allowed', 'not_allowed', 'unclear') THEN
    RETURN 'verdict must be allowed, not_allowed or unclear';
  END IF;

  -- Free text that must actually say something.
  FOR k IN SELECT unnest(ARRAY['reason', 'written_by', 'owner_signed_by', 'document']) LOOP
    IF jsonb_typeof(p -> k) IS DISTINCT FROM 'string' OR btrim(p ->> k) = '' THEN
      RETURN format('%s must be filled in', k);
    END IF;
  END LOOP;

  -- The rules that were read, with links. At least one, each saying something.
  IF jsonb_typeof(p -> 'sources') IS DISTINCT FROM 'array' THEN
    RETURN 'sources must be an array';
  END IF;
  SELECT count(*) INTO n FROM jsonb_array_elements(p -> 'sources');
  IF n = 0 THEN RETURN 'sources must list at least one rule that was read'; END IF;
  FOR v IN SELECT * FROM jsonb_array_elements(p -> 'sources') LOOP
    IF jsonb_typeof(v) IS DISTINCT FROM 'string' OR btrim(v #>> '{}') = '' THEN
      RETURN 'each source must be filled in';
    END IF;
  END LOOP;

  IF jsonb_typeof(p -> 'bank_transfer_sentence_allowed') IS DISTINCT FROM 'boolean' THEN
    RETURN 'bank_transfer_sentence_allowed must be true or false';
  END IF;

  d_read := private.customer_fee_date(p ->> 'date_read');
  d_signed := private.customer_fee_date(p ->> 'owner_signed_at');
  d_review := private.customer_fee_date(p ->> 'review_by');
  IF d_read IS NULL THEN RETURN 'date_read must be a YYYY-MM-DD date'; END IF;
  IF d_signed IS NULL THEN RETURN 'owner_signed_at must be a YYYY-MM-DD date'; END IF;
  IF d_review IS NULL THEN RETURN 'review_by must be a YYYY-MM-DD date'; END IF;
  -- A reading goes stale: it must be read again within a year of the day it was written (F54).
  IF d_review <= d_read THEN RETURN 'review_by must be after date_read'; END IF;
  IF d_review > d_read + 366 THEN
    RETURN 'review_by must be at most 12 months after date_read';
  END IF;
  RETURN NULL;
END;
$$;

-- One country's settings, including THE GATE: `open` is refused unless the verdict is `allowed`.
CREATE OR REPLACE FUNCTION private.customer_fee_country_problem(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; v jsonb; n numeric; prob text;
BEGIN
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RETURN 'must be an object'; END IF;
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF k NOT IN ('open', 'price', 'rounding_unit_minor', 'example_sale_minor', 'routes', 'reading') THEN
      RETURN format('unknown key "%s"', k);
    END IF;
  END LOOP;

  IF jsonb_typeof(p -> 'open') IS DISTINCT FROM 'boolean' THEN
    RETURN 'open must be true or false';
  END IF;

  FOR k IN SELECT unnest(ARRAY['rounding_unit_minor', 'example_sale_minor']) LOOP
    IF jsonb_typeof(p -> k) IS DISTINCT FROM 'number' THEN
      RETURN format('%s must be a number', k);
    END IF;
    n := (p ->> k)::numeric;
    IF n < 1 OR n <> trunc(n) THEN
      RETURN format('%s must be a whole number of minor units, 1 or more', k);
    END IF;
  END LOOP;

  prob := private.customer_fee_price_problem(p -> 'price');
  IF prob IS NOT NULL THEN RETURN prob; END IF;

  -- Which money routes are open here. Every route is closed unless it says true (S11).
  IF jsonb_typeof(p -> 'routes') IS DISTINCT FROM 'object' THEN
    RETURN 'routes must be an object';
  END IF;
  FOR k, v IN SELECT * FROM jsonb_each(p -> 'routes') LOOP
    IF k NOT IN ('platform', 'platform_split', 'byo') THEN
      RETURN format('unknown money route "%s"', k);
    END IF;
    IF jsonb_typeof(v) IS DISTINCT FROM 'boolean' THEN
      RETURN format('route "%s" must be true or false', k);
    END IF;
  END LOOP;

  prob := private.customer_fee_reading_problem(p -> 'reading');
  IF prob IS NOT NULL THEN RETURN format('reading: %s', prob); END IF;

  -- THE GATE (S27). Checked here, inside the validator every writer runs, so the admin page is
  -- not the gate and no writer can skip it.
  IF (p ->> 'open')::boolean AND (p -> 'reading' ->> 'verdict') <> 'allowed' THEN
    RETURN 'a country cannot be open unless its reading says allowed';
  END IF;
  RETURN NULL;
END;
$$;

-- The full `customer_fee` value: the emergency stop and the countries.
CREATE OR REPLACE FUNCTION private.customer_fee_problem(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; c text; cv jsonb; prob text;
BEGIN
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RETURN 'customer_fee must be an object'; END IF;
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF k NOT IN ('stop', 'by_country') THEN RETURN format('unknown key "%s"', k); END IF;
  END LOOP;
  IF p ? 'stop' AND jsonb_typeof(p -> 'stop') IS DISTINCT FROM 'boolean' THEN
    RETURN 'stop must be true or false';
  END IF;
  IF p ? 'by_country' THEN
    IF jsonb_typeof(p -> 'by_country') IS DISTINCT FROM 'object' THEN
      RETURN 'by_country must be an object';
    END IF;
    FOR c, cv IN SELECT * FROM jsonb_each(p -> 'by_country') LOOP
      IF c !~ '^[A-Z]{2}$' THEN RETURN format('by_country: invalid country "%s"', c); END IF;
      prob := private.customer_fee_country_problem(cv);
      IF prob IS NOT NULL THEN RETURN format('by_country[%s]: %s', c, prob); END IF;
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

-- ── 2. Resolvers (shared SQL lookups, mirrored in lib/payments/customerFeeSettings.ts) ──────────
-- One country's settings, or NULL for "nothing recorded, so closed". Takes the whole config
-- snapshot, as the M689/M691/M692 resolvers do, so callers pass the effective config.
CREATE OR REPLACE FUNCTION private.customer_fee_country(p_snapshot jsonb, p_country text)
RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE cf jsonb; r jsonb;
BEGIN
  IF p_country IS NULL THEN RETURN NULL; END IF;
  cf := p_snapshot -> 'customer_fee';
  IF jsonb_typeof(cf) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  r := cf -> 'by_country' -> p_country;
  IF jsonb_typeof(r) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  RETURN r;
END;
$$;

-- Whether the payment fee may be added in one country on one money route. FALSE for anything
-- unrecorded, any verdict other than `allowed`, a route that is not open, or while the emergency
-- stop is on. A passed review date is NOT consulted: it never closes a country (F54).
CREATE OR REPLACE FUNCTION private.customer_fee_open(p_snapshot jsonb, p_country text, p_route text)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE c jsonb;
BEGIN
  IF p_route IS NULL OR p_route NOT IN ('platform', 'platform_split', 'byo') THEN RETURN false; END IF;
  IF (p_snapshot -> 'customer_fee' ->> 'stop') = 'true' THEN RETURN false; END IF;
  c := private.customer_fee_country(p_snapshot, p_country);
  IF c IS NULL THEN RETURN false; END IF;
  IF (c ->> 'open') IS DISTINCT FROM 'true' THEN RETURN false; END IF;
  IF (c -> 'reading' ->> 'verdict') IS DISTINCT FROM 'allowed' THEN RETURN false; END IF;
  -- coalesce: a route absent from `routes` is closed, not unknown — never return NULL here.
  RETURN coalesce((c -> 'routes' ->> p_route) = 'true', false);
END;
$$;

-- Whether a country's reading is due to be read again, for the admin screen's "Review due".
-- Display only: nothing closes because of it.
CREATE OR REPLACE FUNCTION private.customer_fee_review_due(p_snapshot jsonb, p_country text, p_today date)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE c jsonb; d date;
BEGIN
  c := private.customer_fee_country(p_snapshot, p_country);
  IF c IS NULL THEN RETURN false; END IF;
  d := private.customer_fee_date(c -> 'reading' ->> 'review_by');
  IF d IS NULL OR p_today IS NULL THEN RETURN false; END IF;
  RETURN d < p_today;
END;
$$;

REVOKE ALL ON FUNCTION private.customer_fee_date(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.customer_fee_price_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.customer_fee_reading_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.customer_fee_country_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.customer_fee_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.customer_fee_country(jsonb, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.customer_fee_open(jsonb, text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.customer_fee_review_due(jsonb, text, date) FROM PUBLIC, anon, authenticated, service_role;

-- ── 3. Carry `customer_fee` through every config writer + validate on save ──────────────────────
-- Same in-place, attribute-preserving, idempotent rewrite M598/M687/M689/M691/M692 used. Each
-- allowlist now ends in 'quarterly_discount_percentage' /* M692: quarterly discount scalar */
-- (exactly once per function); append the new key after it. _save_commercial_config_impl also
-- gains validation, prepended before M692's country_discount block.
DO $m703_config$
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
     '''quarterly_discount_percentage'' /\* M692: quarterly discount scalar \*/',
     '''quarterly_discount_percentage'' /* M692: quarterly discount scalar */, ''customer_fee'' /* M703: per-country pass-on payment fee */',
     'M703: per-country pass-on payment fee'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     '''quarterly_discount_percentage'' /\* M692: quarterly discount scalar \*/',
     '''quarterly_discount_percentage'' /* M692: quarterly discount scalar */, ''customer_fee'' /* M703: per-country pass-on payment fee */',
     'M703: per-country pass-on payment fee'),
    ('public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
     'IF p_key = ''country_discount'' AND private\.country_discount_problem',
     'IF p_key = ''customer_fee'' AND private.customer_fee_problem(p_value) IS NOT NULL THEN
    RAISE EXCEPTION ''customer_fee: %'', private.customer_fee_problem(p_value); /* M703: validated */
  END IF;
  IF p_key = ''country_discount'' AND private.country_discount_problem',
     'M703: validated'),
    ('public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
     '''quarterly_discount_percentage'' /\* M692: quarterly discount scalar \*/',
     '''quarterly_discount_percentage'' /* M692: quarterly discount scalar */, ''customer_fee'' /* M703: per-country pass-on payment fee */',
     'M703: per-country pass-on payment fee'),
    ('public.switch_country_provider(text,text,uuid,uuid)',
     '''quarterly_discount_percentage'' /\* M692: quarterly discount scalar \*/',
     '''quarterly_discount_percentage'' /* M692: quarterly discount scalar */, ''customer_fee'' /* M703: per-country pass-on payment fee */',
     'M703: per-country pass-on payment fee'),
    ('public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)',
     '''quarterly_discount_percentage'' /\* M692: quarterly discount scalar \*/',
     '''quarterly_discount_percentage'' /* M692: quarterly discount scalar */, ''customer_fee'' /* M703: per-country pass-on payment fee */',
     'M703: per-country pass-on payment fee')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M703: % is missing', r.sig; END IF;
    IF (SELECT prosrc FROM pg_proc WHERE oid = v_oid) LIKE '%' || r.marker || '%' THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_proc WHERE oid = v_oid), r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M703: % matches % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
    v_def := regexp_replace(pg_get_functiondef(v_oid), r.pattern, r.replacement);
    EXECUTE v_def;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
      RAISE EXCEPTION 'M703: % lost an attribute on rewrite', r.sig;
    END IF;
  END LOOP;

  -- Every function that writes a config snapshot must carry the key, or a save silently drops it.
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosrc FROM pg_proc p
            WHERE p.prosrc ~ 'INSERT\s+INTO\s+(public\.)?platform_config_versions' LOOP
    IF r.prosrc NOT LIKE '%''customer_fee''%' THEN
      RAISE EXCEPTION 'M703: % writes a config snapshot without customer_fee', r.sig;
    END IF;
  END LOOP;
END $m703_config$;

COMMIT;
