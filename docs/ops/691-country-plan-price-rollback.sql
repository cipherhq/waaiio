-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for M691 (per-country plan price).
--
-- Reverses, in place and attribute-preserving, every M691 rewrite:
--   • the five commercial-config writer rewrites (strips the `country_plan_price`
--     allowlist entry, and the save-path validation block from _save_commercial_config_impl),
-- then drops the two validator functions. Idempotent and attribute-preserving, mirroring the
-- M689 rollback style. M691 only APPENDED deterministic text to existing anchors (after M689's
-- `country_fee` entry), so removing exactly that text returns each function to its pre-M691 form.
--
-- M691 adds no SQL resolver, does not touch validate_fee_basis, and threads nothing into the fee
-- readers, so there is nothing else to reverse. It is safe to DROP the validators here: no function
-- body calls them except _save_commercial_config_impl's save-path block, which this file strips
-- first, and PostgreSQL does not track function-body call dependencies anyway.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.m691_rewrite(p_sig text, p_def text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_oid oid; v_before record; v_after record;
BEGIN
  v_oid := p_sig::regprocedure;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
  EXECUTE p_def;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
  IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
     IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
    RAISE EXCEPTION 'M691 rollback: % lost an attribute', p_sig;
  END IF;
END $$;

-- 1. The five commercial-config writers: strip the country_plan_price allowlist entry (and, for
--    _save_commercial_config_impl, the save-path validation block M691 prepended before M689's).
DO $rb691w$
DECLARE r record; v_def text;
BEGIN
  FOR r IN SELECT unnest(ARRAY[
    'public.guard_commercial_settings()',
    'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
    'public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
    'public.switch_country_provider(text,text,uuid,uuid)',
    'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)']) AS sig LOOP
    -- Idempotent: nothing to do if the M691 marker is already gone.
    IF (SELECT prosrc FROM pg_proc WHERE oid = r.sig::regprocedure) NOT LIKE '%M691%' THEN CONTINUE; END IF;
    v_def := replace(pg_get_functiondef(r.sig::regprocedure),
                     ', ''country_plan_price'' /* M691: per-country plan price */', '');
    IF r.sig LIKE 'public._save_commercial_config_impl%' THEN
      v_def := replace(v_def,
        E'IF p_key = ''country_plan_price'' AND private.country_plan_price_problem(p_value) IS NOT NULL THEN\n    RAISE EXCEPTION ''country_plan_price: %'', private.country_plan_price_problem(p_value); /* M691: validated */\n  END IF;\n  ',
        '');
    END IF;
    IF v_def LIKE '%M691%' THEN RAISE EXCEPTION 'M691 rollback: % still has M691 text after strip', r.sig; END IF;
    PERFORM pg_temp.m691_rewrite(r.sig, v_def);
  END LOOP;
END $rb691w$;

-- 2. Drop the two validator functions (leaf helpers).
DROP FUNCTION IF EXISTS private.country_plan_price_problem(jsonb);
DROP FUNCTION IF EXISTS private.country_plan_price_block_problem(jsonb);

COMMIT;
