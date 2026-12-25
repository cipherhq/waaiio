-- ════════════════════════════════════════════════════════════════════════════
-- M690 — per-country merchant-sales fee: the three recurring-subscription finalisers (S2/S3)
--
-- Companion to M689. The recurring-subscription finalisers (finalize_token / finalize_stripe /
-- finalize_paystack_recurring_charge) compute the platform fee from platform_settings `pricing_tiers`
-- by tier — the legacy path that reads neither the pinned snapshot nor custom fees nor categories.
-- S2 requires the shared country-fee lookup at completion on these paths too. This threads the
-- override in: add `country_code` to each finaliser's business lookup, and after the tier fee is
-- resolved, override the percentage with private.country_fee_for_country(...) when a value is set.
--
-- Percentage only; the flat and the micro-transaction guard are unchanged — identical to the rule
-- in calculateFee / getPlatformFees / M689's snapshot readers (country fee overrides the percentage,
-- never the flat, never a custom fee). The direct_split branch is untouched (those merchants still
-- get no fee row). Separated from M689 because this is a structural rewrite (a new record field +
-- a nested override block), kept apart from the config-plumbing change.
--
-- ACTIVATION GATE: inert on merge. country_fee_for_country returns NULL until a country_fee value is
-- saved, so every finaliser keeps writing today's exact fee. Attribute-preserving, idempotent,
-- exactly-once in-place rewrite — same mechanism as M689.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $m690$
DECLARE
  r record;
  v_oid oid;
  v_count int;
  v_def text;
  v_before record;
  v_after record;
  -- The override block, injected before each finaliser's non-trial v_fee_total computation. Reads the
  -- country_fee config row (wrapped as a snapshot fragment), resolves (country, tier), overrides the
  -- percentage only. public.-qualified so it is correct whatever the finaliser's search_path is, and
  -- private.country_fee_for_country is qualified because `private` is never on the search_path.
  v_block text :=
'DECLARE v_country_fee_690 numeric;
      BEGIN
        v_country_fee_690 := private.country_fee_for_country(jsonb_build_object(''country_fee'', (SELECT value::jsonb FROM public.platform_settings WHERE key = ''country_fee'')), v_business.country_code, v_tier);
        IF v_country_fee_690 IS NOT NULL THEN v_fee_pct := v_country_fee_690; END IF; /* M690: percentage only; flat + micro-guard unchanged */
      END;
      ';
BEGIN
  FOR r IN SELECT * FROM (VALUES
    -- finalize_token_recurring_charge (501): add country_code to the business lookup, then override
    ('public.finalize_token_recurring_charge(text,uuid,numeric,text,text,text)',
     'SELECT subscription_tier, trial_ends_at, payout_mode INTO v_business FROM businesses WHERE id = v_sub\.business_id;',
     'SELECT subscription_tier, trial_ends_at, payout_mode, country_code INTO v_business FROM businesses WHERE id = v_sub.business_id;',
     ', country_code INTO v_business FROM businesses WHERE id = v_sub.business_id;'),
    ('public.finalize_token_recurring_charge(text,uuid,numeric,text,text,text)',
     'v_fee_total := ROUND\(p_verified_amount \* v_fee_pct / 100, 2\) \+ v_fee_flat;',
     v_block || 'v_fee_total := ROUND(p_verified_amount * v_fee_pct / 100, 2) + v_fee_flat;',
     'country_fee_for_country'),
    -- finalize_stripe_recurring_charge (501): integer ROUND preserved
    ('public.finalize_stripe_recurring_charge(uuid,text,text,integer,text,text)',
     'SELECT subscription_tier, trial_ends_at, payout_mode INTO v_business',
     'SELECT subscription_tier, trial_ends_at, payout_mode, country_code INTO v_business',
     ', country_code INTO v_business'),
    -- NB: M550 (applied before 690) rewrote this line to cent rounding; anchor on the live M550 form.
    ('public.finalize_stripe_recurring_charge(uuid,text,text,integer,text,text)',
     'v_fee_total := ROUND\(ROUND\(v_amount \* v_fee_pct \* 100\) / 10000 \+ v_fee_flat, 2\);',
     v_block || 'v_fee_total := ROUND(ROUND(v_amount * v_fee_pct * 100) / 10000 + v_fee_flat, 2);',
     'country_fee_for_country'),
    -- finalize_paystack_recurring_charge (503, SET search_path = public)
    ('public.finalize_paystack_recurring_charge(uuid,integer,text,text,text)',
     'SELECT subscription_tier, trial_ends_at, payout_mode INTO v_business',
     'SELECT subscription_tier, trial_ends_at, payout_mode, country_code INTO v_business',
     ', country_code INTO v_business'),
    ('public.finalize_paystack_recurring_charge(uuid,integer,text,text,text)',
     'v_fee_total := ROUND\(\(p_provider_amount_minor / 100\.0\) \* v_fee_pct / 100, 2\) \+ v_fee_flat;',
     v_block || 'v_fee_total := ROUND((p_provider_amount_minor / 100.0) * v_fee_pct / 100, 2) + v_fee_flat;',
     'country_fee_for_country')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M690: % is missing', r.sig; END IF;
    IF (SELECT prosrc FROM pg_proc WHERE oid = v_oid) LIKE '%' || r.marker || '%' THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_proc WHERE oid = v_oid), r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M690: % anchor matched % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
    v_def := regexp_replace(pg_get_functiondef(v_oid), r.pattern, r.replacement);
    EXECUTE v_def;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
      RAISE EXCEPTION 'M690: % lost an attribute on rewrite', r.sig;
    END IF;
  END LOOP;
END $m690$;

COMMIT;
