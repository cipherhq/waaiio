-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for M693 (billing-interval foundation + per-country interval gate).
--
-- Reverses, in place and attribute-preserving, every M693 change:
--   • the five commercial-config writer rewrites (strips the `country_intervals` allowlist entry, and
--     the save-path validation block from _save_commercial_config_impl),
--   • the two validator functions,
--   • the billing_interval CHECK widening (restores M215's ('month','year')).
-- Idempotent and attribute-preserving, mirroring the M692 rollback style. M693 only APPENDED
-- deterministic text to existing anchors (after M691's `country_plan_price` entry) and widened one
-- CHECK, so removing exactly that text and narrowing the CHECK returns the catalog to its pre-M693 form.
--
-- M693 adds no SQL resolver, does not touch validate_fee_basis or activate_paid_subscription, and
-- threads nothing into the fee readers, so there is nothing else to reverse. It is safe to DROP the
-- validators here: no function body calls them except _save_commercial_config_impl's save-path block,
-- which this file strips first. Narrowing the CHECK back to ('month','year') is safe because M693 is
-- inert — nothing writes a 'quarter' row until later slices, so no row can violate the narrower CHECK
-- at the point this rollback runs on the pre-M693 catalog.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.m693_rewrite(p_sig text, p_def text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_oid oid; v_before record; v_after record;
BEGIN
  v_oid := p_sig::regprocedure;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
  EXECUTE p_def;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
  IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
     IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
    RAISE EXCEPTION 'M693 rollback: % lost an attribute', p_sig;
  END IF;
END $$;

-- 1. The five commercial-config writers: strip the country_intervals allowlist entry (and, for
--    _save_commercial_config_impl, the save-path validation block M693 prepended before M691's).
DO $rb693w$
DECLARE r record; v_def text;
BEGIN
  FOR r IN SELECT unnest(ARRAY[
    'public.guard_commercial_settings()',
    'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
    'public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
    'public.switch_country_provider(text,text,uuid,uuid)',
    'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)']) AS sig LOOP
    -- Idempotent: nothing to do if the M693 marker is already gone.
    IF (SELECT prosrc FROM pg_proc WHERE oid = r.sig::regprocedure) NOT LIKE '%M693%' THEN CONTINUE; END IF;
    v_def := replace(pg_get_functiondef(r.sig::regprocedure),
                     ', ''country_intervals'' /* M693: per-country enabled billing intervals */', '');
    IF r.sig LIKE 'public._save_commercial_config_impl%' THEN
      v_def := replace(v_def,
        E'IF p_key = ''country_intervals'' AND private.country_intervals_problem(p_value) IS NOT NULL THEN\n    RAISE EXCEPTION ''country_intervals: %'', private.country_intervals_problem(p_value); /* M693: validated */\n  END IF;\n  ',
        '');
    END IF;
    IF v_def LIKE '%M693%' THEN RAISE EXCEPTION 'M693 rollback: % still has M693 text after strip', r.sig; END IF;
    PERFORM pg_temp.m693_rewrite(r.sig, v_def);
  END LOOP;
END $rb693w$;

-- 2. Drop the two validator functions (leaf helpers).
DROP FUNCTION IF EXISTS private.country_intervals_problem(jsonb);
DROP FUNCTION IF EXISTS private.country_intervals_list_problem(jsonb);

-- 3. Restore the pre-M693 billing_interval CHECK (M215: month|year only).
ALTER TABLE public.subscriptions DROP CONSTRAINT IF EXISTS chk_billing_interval;
ALTER TABLE public.subscriptions ADD CONSTRAINT chk_billing_interval CHECK (billing_interval IN ('month', 'year'));

COMMIT;
