-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for M703 (per-country pass-on payment fee settings + the signed country reading).
--
-- Reverses, in place and attribute-preserving, every M703 rewrite:
--   • the five commercial-config writer rewrites (strips the `customer_fee` allowlist entry from all
--     five; and, from _save_commercial_config_impl, the save-path `customer_fee` validation block),
-- then drops the five validators, the three resolvers and the date helper. Idempotent and
-- attribute-preserving, mirroring the M689/M691/M692 rollback style. M703 only APPENDED deterministic
-- text to existing anchors (after M692's `quarterly_discount_percentage` allowlist entry, and before
-- M692's `country_discount` validation block), so removing exactly that text returns each function to
-- its pre-M703 form.
--
-- NOTE — data this rollback does NOT touch: a `customer_fee` value written by an authorized settings
-- save lives in historical `platform_config_versions` snapshot rows, which this file does not delete.
-- After rollback nothing reads `customer_fee` from new snapshots and those rows are inert JSON. If an
-- operator needs them gone, supersede them with a fresh authorized commercial save or a reviewed data
-- migration — never by editing snapshot rows by hand. M703 writes no `customer_fee` value itself, so a
-- database that only ever ran the migration has none to supersede.
--
-- M703 does not touch validate_fee_basis, the fee readers or bind_merchant_tax_fee_980, so there is
-- nothing else to reverse. It is safe to DROP the helpers here: no function body calls them except
-- _save_commercial_config_impl's save-path validation block, which this file strips first, and
-- PostgreSQL does not track function-body call dependencies anyway. The resolvers
-- (customer_fee_country / customer_fee_open / customer_fee_review_due) have no callers in the catalog
-- at M703 — the payment wiring arrives in a later migration, whose own rollback reverses it before
-- this one runs, because rollbacks are applied in descending migration order.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.m703_rewrite(p_sig text, p_def text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_oid oid; v_before record; v_after record;
BEGIN
  v_oid := p_sig::regprocedure;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
  EXECUTE p_def;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
  IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
     IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
    RAISE EXCEPTION 'M703 rollback: % lost an attribute', p_sig;
  END IF;
END $$;

-- 1. The five commercial-config writers: strip the customer_fee allowlist entry (and, for
--    _save_commercial_config_impl, the save-path validation block M703 prepended before M692's
--    country_discount block).
DO $rb703w$
DECLARE r record; v_def text;
BEGIN
  FOR r IN SELECT unnest(ARRAY[
    'public.guard_commercial_settings()',
    'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
    'public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)',
    'public.switch_country_provider(text,text,uuid,uuid)',
    'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)']) AS sig LOOP
    -- Idempotent: nothing to do if the M703 marker is already gone.
    IF (SELECT prosrc FROM pg_proc WHERE oid = r.sig::regprocedure) NOT LIKE '%M703%' THEN CONTINUE; END IF;
    v_def := replace(pg_get_functiondef(r.sig::regprocedure),
                     ', ''customer_fee'' /* M703: per-country pass-on payment fee */', '');
    IF r.sig LIKE 'public._save_commercial_config_impl%' THEN
      v_def := replace(v_def,
        E'IF p_key = ''customer_fee'' AND private.customer_fee_problem(p_value) IS NOT NULL THEN\n    RAISE EXCEPTION ''customer_fee: %'', private.customer_fee_problem(p_value); /* M703: validated */\n  END IF;\n  ',
        '');
    END IF;
    IF v_def LIKE '%M703%' THEN RAISE EXCEPTION 'M703 rollback: % still has M703 text after strip', r.sig; END IF;
    PERFORM pg_temp.m703_rewrite(r.sig, v_def);
  END LOOP;
END $rb703w$;

-- 2. Drop the resolvers first, then the validators, then the shared date helper (leaf last).
DROP FUNCTION IF EXISTS private.customer_fee_review_due(jsonb, text, date);
DROP FUNCTION IF EXISTS private.customer_fee_open(jsonb, text, text);
DROP FUNCTION IF EXISTS private.customer_fee_country(jsonb, text);
DROP FUNCTION IF EXISTS private.customer_fee_problem(jsonb);
DROP FUNCTION IF EXISTS private.customer_fee_country_problem(jsonb);
DROP FUNCTION IF EXISTS private.customer_fee_reading_problem(jsonb);
DROP FUNCTION IF EXISTS private.customer_fee_price_problem(jsonb);
DROP FUNCTION IF EXISTS private.customer_fee_date(text);

DROP FUNCTION IF EXISTS pg_temp.m703_rewrite(text, text);

COMMIT;
