-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for M692 (quarterly discount scalar + per-country billing discount).
--
-- Reverses, in place and attribute-preserving, every M692 rewrite:
--   • the five commercial-config writer rewrites (strips the `country_discount` AND the
--     `quarterly_discount_percentage` allowlist entries; the save-path `country_discount` validation
--     block from _save_commercial_config_impl; and the quarterly 0-100 guard block from
--     guard_commercial_settings),
-- then drops the three validator functions and removes the seeded quarterly scalar. Idempotent and
-- attribute-preserving, mirroring the M691 rollback style. M692 only APPENDED deterministic text to
-- existing anchors (after M691's `country_plan_price` entry, and before the guard's final RETURN), so
-- removing exactly that text returns each function to its pre-M692 form.
--
-- NOTE — data this rollback does NOT touch: a `country_discount` value written by an activation save
-- lives in historical `platform_config_versions` snapshot rows, which this file does not delete (it only
-- reverses catalog objects and removes the quarterly seed row). After rollback nothing reads
-- `country_discount` from new snapshots, and those historical rows are inert JSON. If an operator needs
-- them gone (e.g. the key was set in error before rollback), delete/supersede them deliberately with a
-- fresh authorized commercial save or a reviewed data migration — never by editing snapshot rows by hand.
--
-- M692 adds no SQL resolver, does not touch validate_fee_basis, and threads nothing into the fee
-- readers, so there is nothing else to reverse. It is safe to DROP the validators here: no function
-- body calls them except _save_commercial_config_impl's save-path block, which this file strips
-- first, and PostgreSQL does not track function-body call dependencies anyway. The seeded
-- `quarterly_discount_percentage` platform setting is removed too; it is a data row, so no catalog
-- proof depends on it, but removing it keeps the rollback a true reversal.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.m692_rewrite(p_sig text, p_def text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_oid oid; v_before record; v_after record;
BEGIN
  v_oid := p_sig::regprocedure;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
  EXECUTE p_def;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
  IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
     IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
    RAISE EXCEPTION 'M692 rollback: % lost an attribute', p_sig;
  END IF;
END $$;

-- 1. The five commercial-config writers: strip the country_discount allowlist entry (and, for
--    _save_commercial_config_impl, the save-path validation block M692 prepended before M691's).
DO $rb692w$
DECLARE r record; v_def text;
BEGIN
  FOR r IN SELECT unnest(ARRAY[
    'public.guard_commercial_settings()',
    'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
    'public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
    'public.switch_country_provider(text,text,uuid,uuid)',
    'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)']) AS sig LOOP
    -- Idempotent: nothing to do if the M692 marker is already gone.
    IF (SELECT prosrc FROM pg_proc WHERE oid = r.sig::regprocedure) NOT LIKE '%M692%' THEN CONTINUE; END IF;
    v_def := replace(pg_get_functiondef(r.sig::regprocedure),
                     ', ''country_discount'' /* M692: per-country billing discount */', '');
    v_def := replace(v_def,
                     ', ''quarterly_discount_percentage'' /* M692: quarterly discount scalar */', '');
    IF r.sig = 'public.guard_commercial_settings()' THEN
      -- Strip the quarterly 0-100 guard block M692 inserted before the trigger's final RETURN.
      v_def := replace(v_def,
        E'IF TG_OP IN (''INSERT'', ''UPDATE'') AND NEW.key = ''quarterly_discount_percentage''\n     AND private.discount_percentage_problem(NEW.value) IS NOT NULL THEN\n    RAISE EXCEPTION ''quarterly_discount_percentage: %'', private.discount_percentage_problem(NEW.value); /* M692: quarterly 0-100 guard */\n  END IF;\n  ',
        '');
    END IF;
    IF r.sig LIKE 'public._save_commercial_config_impl%' THEN
      v_def := replace(v_def,
        E'IF p_key = ''country_discount'' AND private.country_discount_problem(p_value) IS NOT NULL THEN\n    RAISE EXCEPTION ''country_discount: %'', private.country_discount_problem(p_value); /* M692: validated */\n  END IF;\n  ',
        '');
    END IF;
    IF v_def LIKE '%M692%' THEN RAISE EXCEPTION 'M692 rollback: % still has M692 text after strip', r.sig; END IF;
    PERFORM pg_temp.m692_rewrite(r.sig, v_def);
  END LOOP;
END $rb692w$;

-- 2. Drop the three validator functions (leaf helpers).
DROP FUNCTION IF EXISTS private.country_discount_problem(jsonb);
DROP FUNCTION IF EXISTS private.country_discount_block_problem(jsonb);
DROP FUNCTION IF EXISTS private.discount_percentage_problem(jsonb);

-- 3. Remove the seeded quarterly scalar (data row; no catalog proof depends on it).
DELETE FROM public.platform_settings WHERE key = 'quarterly_discount_percentage';

COMMIT;
