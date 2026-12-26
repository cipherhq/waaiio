-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for M689 (per-country merchant-sales fee).
--
-- Reverses, in place and attribute-preserving, every M689 rewrite:
--   • the five commercial-config writer rewrites (strips the `country_fee` allowlist
--     entry, and the save-path validation block from _save_commercial_config_impl),
--   • the two validate_fee_basis additions (the optional `country` allowlist key and
--     its 2-letter-code validation block),
--   • the bind_merchant_tax_fee_980 threading (the country_code lookup column and the
--     two country_fee_for_country percentage overrides),
-- then drops the three helper functions. Idempotent and attribute-preserving, mirroring
-- the M598/M687 rollback style. M689 only APPENDED deterministic text to existing anchors,
-- so removing exactly that text returns each function to its pre-M689 form.
--
-- ⚠ M690 HAS NO ROLLBACK SCRIPT. An earlier version of this comment said M690 "is reversed by
-- its own rollback". That was never true: there is no `docs/ops/690-*-rollback.sql`, and nothing
-- else reverses the three recurring-subscription finalisers M690 rewrites.
--
-- This file does not touch those finalisers, so running it ALONE leaves M690's rewrites in place
-- while dropping the helper functions below. M690's finalisers call
-- `private.country_fee_for_country(...)` by name at runtime (see migration 690, the injected
-- `v_country_fee_690 := private.country_fee_for_country(...)` line), and this file DROPs exactly
-- that function. PostgreSQL does not track function-body call dependencies, so the DROP succeeds
-- and the finalisers' definition text — hence their catalog hash — is unchanged; the drift guards
-- stay quiet. But the next recurring-subscription finalisation would raise
-- "function private.country_fee_for_country(...) does not exist", on a money path.
--
-- So: DO NOT run this file while M690 is applied. Reverse M690 first. Its reversal has to be
-- written, because it does not exist. The catalog-hash argument above is about the drift guards
-- only; it was never an argument about runtime safety.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.m689_rewrite(p_sig text, p_def text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_oid oid; v_before record; v_after record;
BEGIN
  v_oid := p_sig::regprocedure;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
  EXECUTE p_def;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
  IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
     IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
    RAISE EXCEPTION 'M689 rollback: % lost an attribute', p_sig;
  END IF;
END $$;

-- 1. The five commercial-config writers: strip the country_fee allowlist entry (and, for
--    _save_commercial_config_impl, the save-path validation block M689 prepended).
DO $rb689w$
DECLARE r record; v_def text;
BEGIN
  FOR r IN SELECT unnest(ARRAY[
    'public.guard_commercial_settings()',
    'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
    'public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
    'public.switch_country_provider(text,text,uuid,uuid)',
    'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)']) AS sig LOOP
    -- Idempotent: nothing to do if the M689 marker is already gone.
    IF (SELECT prosrc FROM pg_proc WHERE oid = r.sig::regprocedure) NOT LIKE '%M689%' THEN CONTINUE; END IF;
    v_def := replace(pg_get_functiondef(r.sig::regprocedure),
                     ', ''country_fee'' /* M689: per-country merchant-sales fee */', '');
    IF r.sig LIKE 'public._save_commercial_config_impl%' THEN
      v_def := replace(v_def,
        E'IF p_key = ''country_fee'' AND private.country_fee_problem(p_value) IS NOT NULL THEN\n    RAISE EXCEPTION ''country_fee: %'', private.country_fee_problem(p_value); /* M689: validated */\n  END IF;\n  ',
        '');
    END IF;
    IF v_def LIKE '%M689%' THEN RAISE EXCEPTION 'M689 rollback: % still has M689 text after strip', r.sig; END IF;
    PERFORM pg_temp.m689_rewrite(r.sig, v_def);
  END LOOP;
END $rb689w$;

-- 2. validate_fee_basis: strip the optional `country` allowlist key and its validation block.
DO $rb689b$
DECLARE v_def text;
BEGIN
  IF (SELECT prosrc FROM pg_proc WHERE oid = 'public.validate_fee_basis()'::regprocedure) LIKE '%M689%' THEN
    v_def := pg_get_functiondef('public.validate_fee_basis()'::regprocedure);
    v_def := replace(v_def,
      E'''waaiio_delivery_amount'',\n    ''country'' /* M689: optional, the business country the basis was pinned for */\n  ]',
      E'''waaiio_delivery_amount''\n  ]');
    v_def := replace(v_def,
      E'-- M689: country, when present, is a 2-letter uppercase code (the pinned business country).\n    IF NEW.fee_basis ? ''country'' AND (jsonb_typeof(NEW.fee_basis -> ''country'') <> ''string''\n       OR (NEW.fee_basis ->> ''country'') !~ ''^[A-Z]{2}$'') THEN\n      RAISE EXCEPTION ''fee_basis.country must be a 2-letter country code'';\n    END IF;\n    -- M609: waaiio_delivery_amount, when present, is a positive number',
      '-- M609: waaiio_delivery_amount, when present, is a positive number');
    IF v_def LIKE '%M689%' THEN RAISE EXCEPTION 'M689 rollback: validate_fee_basis still has M689 text after strip'; END IF;
    PERFORM pg_temp.m689_rewrite('public.validate_fee_basis()', v_def);
  END IF;
END $rb689b$;

-- 3. bind_merchant_tax_fee_980: strip the country_code lookup column and the two
--    country_fee_for_country percentage overrides (v1 and v0).
DO $rb689r$
DECLARE v_def text;
BEGIN
  IF (SELECT prosrc FROM pg_proc WHERE oid = 'public.bind_merchant_tax_fee_980(uuid)'::regprocedure) LIKE '%country_fee_for_country%' THEN
    v_def := pg_get_functiondef('public.bind_merchant_tax_fee_980(uuid)'::regprocedure);
    v_def := replace(v_def,
      'SELECT subscription_tier,custom_fee_percentage,custom_fee_flat,country_code INTO b FROM public.businesses',
      'SELECT subscription_tier,custom_fee_percentage,custom_fee_flat INTO b FROM public.businesses');
    v_def := replace(v_def,
      'pct:=COALESCE((p.fee_basis->>''custom_fee_percentage'')::numeric,private.country_fee_for_country(config,p.fee_basis->>''country'',tier),',
      'pct:=COALESCE((p.fee_basis->>''custom_fee_percentage'')::numeric,');
    v_def := replace(v_def,
      'pct:=COALESCE(b.custom_fee_percentage,private.country_fee_for_country(jsonb_build_object(''country_fee'',(SELECT value::jsonb FROM public.platform_settings WHERE key=''country_fee'')),b.country_code,tier),(tiers->tier->>''feePercentage'')::numeric);',
      'pct:=COALESCE(b.custom_fee_percentage,(tiers->tier->>''feePercentage'')::numeric);');
    IF v_def LIKE '%country_fee_for_country%' THEN RAISE EXCEPTION 'M689 rollback: bind_merchant_tax_fee_980 still threaded after strip'; END IF;
    PERFORM pg_temp.m689_rewrite('public.bind_merchant_tax_fee_980(uuid)', v_def);
  END IF;
END $rb689r$;

-- 4. Drop the three helper functions (country_fee_for_country depends on nothing; the
--    validators are leaf helpers). DROP does not fail on function-body call references.
--    ⚠ BOTH of those sentences are true, and NEITHER says this is safe to run now.
--    Read the M690 warning in the header before you run this file. "Depends on nothing"
--    is about what country_fee_for_country needs, not about what needs IT: M690's three
--    recurring-subscription finalisers call it by name, nothing reverses them, and the
--    reason the DROP below does not fail is exactly the reason it breaks them silently.
DROP FUNCTION IF EXISTS private.country_fee_for_country(jsonb, text, text);
DROP FUNCTION IF EXISTS private.country_fee_problem(jsonb);
DROP FUNCTION IF EXISTS private.country_fee_block_problem(jsonb);

COMMIT;
