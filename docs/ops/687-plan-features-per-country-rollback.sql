-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for M687 (per-country plan features).
--
-- Reverses the five commercial-config writer rewrites (strips the `plan_features`
-- allowlist entry, and the save-path validation block from _save_commercial_config_impl)
-- and drops the three helper functions. Idempotent and attribute-preserving, mirroring
-- the M598 rollback style. M687 only APPENDED to M598's exact text and inserted a
-- deterministic literal validation block, so removing exactly that text returns each
-- writer to its M598 form.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.m687_rewrite(p_sig text, p_def text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_oid oid; v_before record; v_after record;
BEGIN
  v_oid := p_sig::regprocedure;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
  EXECUTE p_def;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
  IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
     IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
    RAISE EXCEPTION 'M687 rollback: % lost an attribute', p_sig;
  END IF;
END $$;

DO $rb687$
DECLARE r record; v_def text;
BEGIN
  FOR r IN SELECT unnest(ARRAY[
    'public.guard_commercial_settings()',
    'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
    'public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
    'public.switch_country_provider(text,text,uuid,uuid)',
    'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)']) AS sig LOOP
    -- Idempotent: nothing to do if the M687 marker is already gone.
    IF (SELECT prosrc FROM pg_proc WHERE oid = r.sig::regprocedure) NOT LIKE '%M687%' THEN CONTINUE; END IF;
    v_def := replace(pg_get_functiondef(r.sig::regprocedure),
                     ', ''plan_features'' /* M687: per-country plan features */', '');
    IF r.sig LIKE 'public._save_commercial_config_impl%' THEN
      v_def := replace(v_def,
        E'IF p_key = ''plan_features'' AND private.plan_features_problem(p_value) IS NOT NULL THEN\n    RAISE EXCEPTION ''plan_features: %'', private.plan_features_problem(p_value); /* M687: validated */\n  END IF;\n  ',
        '');
    END IF;
    IF v_def LIKE '%M687%' THEN RAISE EXCEPTION 'M687 rollback: % still has M687 text after strip', r.sig; END IF;
    PERFORM pg_temp.m687_rewrite(r.sig, v_def);
  END LOOP;
END $rb687$;

DROP FUNCTION IF EXISTS private.plan_feature_tier_for_country(jsonb, text, text);
DROP FUNCTION IF EXISTS private.plan_features_problem(jsonb);
DROP FUNCTION IF EXISTS private.plan_features_tier_block_problem(jsonb);

COMMIT;
