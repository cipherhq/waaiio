-- Rollback for M598 (fair-use limit on WhatsApp replies). Apply as a reviewed migration, after the app is reverted
-- (the app writes billing_purpose / flow_active and calls the svc_ functions below).
--
-- What it does, in one transaction:
--   1. Every function M598 rewrote in place gets its pre-M598 text back: each M598 insertion is removed exactly,
--      by its literal text or between its markers (owner, schema, SECURITY DEFINER, search_path and ACL kept).
--      authorize_message_send(uuid,uuid,timestamptz) gets the 4-arg body minus M598, and the 4-arg overload goes.
--      check_or_authorize_send gets the M564 body (the M598 block removed).
--   2. The step-up CHECK goes back to the M588 list (fails if a reply_* step-up row exists: delete those first).
--   3. New functions, tables, triggers and attempt columns are dropped.
-- Data: usage counters, overrides, notice claims and alerts are dropped with their tables; attempts lose their
-- stamps and Meta pricing columns. Config snapshots and platform_settings keep any saved `reply_fair_use` value
-- (inert without M598). Proof: on a replay without M598, applying M598 and then this file leaves every function
-- (definition, ACL, owner), column, constraint and trigger in public and private equal to before (checked locally,
-- PostgreSQL 16). The CI step "Migration 598 fair-use reply limit tests" checks on PostgreSQL 17 that the rollback
-- is exact after a re-apply and that M598 re-applies to the same catalog.

BEGIN;

CREATE FUNCTION pg_temp.m598_cut(p_src text, p_from text, p_to text, p_keep_to boolean) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE i int := strpos(p_src, p_from); j int;
BEGIN
  IF i = 0 THEN RAISE EXCEPTION 'M598 rollback: start text not found: %', left(p_from, 60); END IF;
  j := strpos(substr(p_src, i), p_to);
  IF j = 0 THEN RAISE EXCEPTION 'M598 rollback: end text not found: %', left(p_to, 60); END IF;
  RETURN substr(p_src, 1, i - 1) || CASE WHEN p_keep_to THEN '' ELSE '' END
      || substr(p_src, i + j - 1 + CASE WHEN p_keep_to THEN 0 ELSE length(p_to) END);
END $$;

CREATE FUNCTION pg_temp.m598_swap(p_src text, p_old text, p_new text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE n int := (length(p_src) - length(replace(p_src, p_old, ''))) / greatest(length(p_old), 1);
BEGIN
  IF n <> 1 THEN RAISE EXCEPTION 'M598 rollback: expected the text once, found % times: %', n, left(p_old, 60); END IF;
  RETURN replace(p_src, p_old, p_new);
END $$;

-- Rewrite one function from its own definition, keeping owner, schema, definer, search_path and ACL.
CREATE FUNCTION pg_temp.m598_rewrite(p_sig text, p_def text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_oid oid := to_regprocedure(p_sig); b record; a record;
BEGIN
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO b FROM pg_proc WHERE oid = v_oid;
  EXECUTE p_def;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO a FROM pg_proc WHERE oid = v_oid;
  IF (a.pronamespace, a.prosecdef, a.proconfig, a.proowner, a.acl) IS DISTINCT FROM (b.pronamespace, b.prosecdef, b.proconfig, b.proowner, b.acl) THEN
    RAISE EXCEPTION 'M598 rollback: % lost an attribute', p_sig;
  END IF;
END $$;

-- 1a. check_or_authorize_send: the M564 body.
SELECT pg_temp.m598_rewrite('public.check_or_authorize_send(uuid)', pg_temp.m598_cut(
  pg_get_functiondef('public.check_or_authorize_send(uuid)'::regprocedure),
  '  -- M598 begin', E'-- M598 end\n\n', false));

-- 1b. authorize_message_send: the 3-arg body back from the 4-arg one, then the 4-arg overload goes.
DO $rb_authorize$
DECLARE v_def text := pg_get_functiondef('public.authorize_message_send(uuid,uuid,timestamp with time zone,text)'::regprocedure);
BEGIN
  v_def := pg_temp.m598_swap(v_def, 'p_decision_time timestamp with time zone, p_price_class text)', 'p_decision_time timestamp with time zone)');
  v_def := pg_temp.m598_swap(v_def, E'\n  -- M598: over-limit price source\n  v_rate_source TEXT;\n  v_rate_override_id UUID;\n  v_override_id UUID;\n  v_override_minor INTEGER;', '');
  v_def := pg_temp.m598_cut(v_def, '/* M598: fair-use price class', 'IF v_resolved_cost IS NULL OR v_resolved_cost < 0 THEN', true);
  v_def := pg_temp.m598_swap(v_def, E'/* M598: a price class at cost 0 skips the spend cap */\n  IF (p_price_class IS NULL OR v_resolved_cost > 0)\n     AND v_period.reserved_minor',
                             'IF v_period.reserved_minor');
  v_def := pg_temp.m598_swap(v_def, E'reservation_expires_at = v_reservation_expires_at,\n        rate_source = v_rate_source,\n        rate_override_id = v_rate_override_id\n    WHERE id = p_attempt_id;',
                             E'reservation_expires_at = v_reservation_expires_at\n    WHERE id = p_attempt_id;');
  v_def := pg_temp.m598_swap(v_def, E'''idempotent'', false,\n    ''price_class'', p_price_class,\n    ''rate_source'', v_rate_source\n  );', E'''idempotent'', false\n  );');
  IF v_def LIKE '%M598%' OR v_def LIKE '%p_price_class%' THEN RAISE EXCEPTION 'M598 rollback: authorize still has M598 text'; END IF;
  PERFORM pg_temp.m598_rewrite('public.authorize_message_send(uuid,uuid,timestamp with time zone)', v_def);
END $rb_authorize$;
DROP FUNCTION public.authorize_message_send(uuid, uuid, timestamptz, text);

-- 1c. settle_message_cost: no give-back.
SELECT pg_temp.m598_rewrite('public.settle_message_cost(uuid,text)', pg_temp.m598_cut(
  pg_get_functiondef('public.settle_message_cost(uuid,text)'::regprocedure),
  E'\n\n  /* M598: a released reply gives its count back', E'v_attempt.reply_allowance, v_attempt.reply_trial);\n  END IF;', false));

-- 1d. Config save paths and the guard.
DO $rb_config$
DECLARE r record; v_def text;
BEGIN
  FOR r IN SELECT unnest(ARRAY[
    'public.guard_commercial_settings()', 'public._save_commercial_config_impl(uuid,text,jsonb,text,uuid)',
    'public._save_messaging_config_impl(uuid,jsonb,jsonb,jsonb,uuid,text)', 'public.switch_country_provider(text,text,uuid,uuid)',
    'public.save_provider_plan_refs(text,jsonb,uuid,uuid,jsonb)']) AS sig LOOP
    v_def := pg_temp.m598_swap(pg_get_functiondef(r.sig::regprocedure), ', ''reply_fair_use'' /* M598: fair-use replies */', '');
    IF r.sig LIKE 'public._save_commercial_config_impl%' THEN
      v_def := pg_temp.m598_swap(v_def, E'IF p_key = ''reply_fair_use'' AND private.reply_fair_use_problem(p_value) IS NOT NULL THEN\n    RAISE EXCEPTION ''reply_fair_use: %'', private.reply_fair_use_problem(p_value); /* M598: validated */\n  END IF;\n  IF p_key = ''reply_fair_use'' AND NOT private.reply_fair_use_release_ready() THEN\n    RAISE EXCEPTION ''reply_fair_use: not yet released: the warnings, emails and staff Top up text must ship first''; /* M598: release condition */\n  END IF;\n  ', '');
    ELSIF r.sig LIKE 'public._save_messaging_config_impl%' THEN
      v_def := pg_temp.m598_swap(v_def,
        E',''service_over_limit'',''service_over_limit_max''] /* M551: SMS cost per page */ /* M598: extra reply price */; BEGIN\n        IF private.reply_price_ceiling_problem(v_rate_val) IS NOT NULL THEN\n          RAISE EXCEPTION ''messaging_pricing[%].rates[%]: %'', v_currency, v_country_key, private.reply_price_ceiling_problem(v_rate_val);\n        END IF;',
        '] /* M551: SMS cost per page */; BEGIN');
    END IF;
    IF v_def LIKE '%M598%' THEN RAISE EXCEPTION 'M598 rollback: % still has M598 text', r.sig; END IF;
    PERFORM pg_temp.m598_rewrite(r.sig, v_def);
  END LOOP;
END $rb_config$;

-- 2. Step-up action types: the M588 list.
ALTER TABLE public.admin_step_up_authorizations DROP CONSTRAINT admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations
  ADD CONSTRAINT admin_step_up_authorizations_action_type_check
  CHECK (action_type IN (
    'payout_approve','payout_reject','payout_generate',
    'payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject',
    'reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension',
    'business_status','channel_change_execute',
    'passkey_approve','passkey_remove',
    'customer_suspension',
    'admin_broadcast',
    'subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout',
    'payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve',
    'refund_request_decide'
  ));

-- 3. New functions, triggers, columns and tables.
DROP FUNCTION public.svc_add_business_reply_topup(uuid, text, uuid, integer, text, uuid);
DROP FUNCTION public.svc_set_business_reply_rate(uuid, text, uuid, text, integer, text, timestamptz, timestamptz, uuid);
DROP FUNCTION public.svc_remove_business_reply_rate(uuid, text, uuid, text, uuid);
DROP FUNCTION public.svc_claim_reply_price_notice(uuid, text, integer);
DROP FUNCTION public.svc_claim_reply_limit_notice(uuid, text);
DROP FUNCTION public.svc_record_message_pricing(uuid, text, jsonb);
DROP FUNCTION private.add_business_reply_topup(uuid, text, uuid, integer, text, uuid);
DROP FUNCTION private.set_business_reply_rate(uuid, text, uuid, text, integer, text, timestamptz, timestamptz, uuid);
DROP FUNCTION private.remove_business_reply_rate(uuid, text, uuid, text, uuid);
DROP FUNCTION private.claim_reply_price_notice(uuid, text, integer);
DROP FUNCTION private.claim_reply_limit_notice(uuid, text);
DROP FUNCTION private.record_message_pricing(uuid, text, jsonb);
DROP FUNCTION private.business_billing_currency(uuid);
DROP FUNCTION private.business_reply_country_price(uuid, text);
DROP FUNCTION private.reply_rate_ts(timestamptz);
DROP FUNCTION private.reply_fair_use_authorize(uuid, uuid, jsonb, timestamptz);
DROP FUNCTION private.reply_usage_give_back(uuid, timestamptz, text, boolean);
DROP FUNCTION private.reply_fair_use_settings(jsonb);
DROP FUNCTION private.reply_price_ceiling_problem(jsonb);
DROP FUNCTION private.reply_fair_use_problem(jsonb);
DROP FUNCTION private.reply_fair_use_timestamp_ok(jsonb);
DROP FUNCTION private.reply_jsonb_whole(jsonb);
DROP FUNCTION private.reply_fair_use_release_ready();

DROP TRIGGER trg_message_attempt_fair_use_insert ON public.message_send_attempts;
DROP TRIGGER trg_message_attempt_fair_use_update ON public.message_send_attempts;
DROP FUNCTION private.message_attempt_fair_use_guard();
ALTER TABLE public.message_send_attempts
  DROP COLUMN billing_purpose, DROP COLUMN flow_active, DROP COLUMN reply_allowance, DROP COLUMN reply_trial,
  DROP COLUMN rate_source, DROP COLUMN rate_override_id, DROP COLUMN meta_billable, DROP COLUMN meta_pricing_type,
  DROP COLUMN meta_pricing_category, DROP COLUMN meta_pricing_subtype;

DROP TABLE public.business_reply_usage, public.business_reply_trial_usage, public.payment_step_reply_usage,
  public.business_reply_price_notices, public.reply_limit_notice_claims, public.reply_fair_use_alerts;
DROP TABLE public.business_reply_rate_overrides;
DROP FUNCTION private.reply_rate_override_guard();

DO $rb_verify$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE prosrc LIKE '%M598%' AND pronamespace IN ('public'::regnamespace, 'private'::regnamespace)) THEN
    RAISE EXCEPTION 'M598 rollback: a function still carries M598 text: %',
      (SELECT string_agg(oid::regprocedure::text, ', ') FROM pg_proc
        WHERE prosrc LIKE '%M598%' AND pronamespace IN ('public'::regnamespace, 'private'::regnamespace));
  END IF;
END $rb_verify$;

COMMIT;
