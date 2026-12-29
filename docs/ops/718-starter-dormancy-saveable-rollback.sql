-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for M718 (make the quiet-shop pause setting `starter_dormancy` saveable).
--
-- Reverses, in place and attribute-preserving, every M718 change:
--   • the five commercial-config writer rewrites (strips the `starter_dormancy` allowlist entry, and
--     the save-path validation block from _save_commercial_config_impl),
--   • the two validator functions.
-- M718 only APPENDED deterministic text after M703's `customer_fee` entry and prepended one block
-- before M703's customer_fee validation, so removing exactly that text returns every writer to its
-- M705 form byte for byte. Idempotent (skips a writer that no longer carries M718 text).
--
-- ORDER: run this BEFORE the M705 and M703 rollbacks (highest migration number first). M718's entry
-- sits right after M703's, so rolling M703 back first would leave M718's entry behind and the writers
-- would no longer match their pre-M703 form; this order returns each one exactly.
--
-- DATA: this rollback does not delete a saved `starter_dormancy` value. A snapshot already written
-- keeps it, and M713's reader keeps reading it. To switch the pause off, save it off BEFORE rolling
-- back (after rollback the key can no longer be saved). The rollback is safe either way: no function
-- body calls the validators except the save-path block, which is stripped first.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.m718_rewrite(p_sig text, p_def text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_oid oid; v_before record; v_after record;
BEGIN
  v_oid := p_sig::regprocedure;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
  EXECUTE p_def;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
  IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
     IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
    RAISE EXCEPTION 'M718 rollback: % lost an attribute', p_sig;
  END IF;
END $$;

-- 1. The five commercial-config writers.
DO $rb718w$
DECLARE r record; v_def text;
BEGIN
  FOR r IN SELECT unnest(ARRAY[
    'public.guard_commercial_settings()',
    'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
    'public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
    'public.switch_country_provider(text,text,uuid,uuid)',
    'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)']) AS sig LOOP
    IF (SELECT prosrc FROM pg_proc WHERE oid = r.sig::regprocedure) NOT LIKE '%M718%' THEN CONTINUE; END IF;
    v_def := replace(pg_get_functiondef(r.sig::regprocedure),
                     ', ''starter_dormancy'' /* M718: quiet-shop pause per country */', '');
    IF r.sig LIKE 'public._save_commercial_config_impl%' THEN
      v_def := replace(v_def,
        E'IF p_key = ''starter_dormancy'' AND private.starter_dormancy_problem(p_value) IS NOT NULL THEN\n    RAISE EXCEPTION ''starter_dormancy: %'', private.starter_dormancy_problem(p_value); /* M718: validated */\n  END IF;\n  ',
        '');
    END IF;
    IF v_def LIKE '%M718%' THEN RAISE EXCEPTION 'M718 rollback: % still has M718 text after strip', r.sig; END IF;
    PERFORM pg_temp.m718_rewrite(r.sig, v_def);
  END LOOP;
END $rb718w$;

-- 2. Drop the validators (leaf helpers; the only caller was stripped above).
DROP FUNCTION IF EXISTS private.starter_dormancy_problem(jsonb);
DROP FUNCTION IF EXISTS private.starter_dormancy_entry_problem(jsonb, boolean);

COMMIT;
