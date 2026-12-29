-- ════════════════════════════════════════════════════════════════════════════
-- Migration 715: agent pay admin (F14 F1/F2/F9) + the monthly accrual caller.
--
-- Requirements: issue #1614 r2 (F14/F15/S5). Builds on M712 (inert foundation, PR #1615).
-- STILL INERT: no agent_commission_settings row is seeded here, so accrual writes no
-- ledger row until the Owner enables a country. Admins can create agents and link shops.
--
-- Reuse (S7):
--   * step-up consumed INSIDE the decision function, bound to admin, session, action,
--     target and the canonical parameter hash: private.consume_admin_step_up (M572), the
--     pattern M598/M603/M622 use. This also closes the PR #1615 review note that M712's
--     mark_agent_payout_paid recorded a step-up id without validating it: the admin path
--     now consumes it in the same transaction, then calls M712's CAS unchanged.
--   * audit row written in the same transaction (admin_audit_logs, the M688 pattern).
--   * M712's generate_agent_payout / mark_agent_payout_paid are CALLED, never rewritten.
--     ONE in-place rewrite: accrue_agent_commission (§5b, Owner decision 2026-12-29 option A:
--     the band-2 paying-shop count skips refunded months). Guarded on M712's exact body; the
--     rollback restores it and runs before M712's rollback.
--
-- Reviewer carry-forwards from #1615, settled here:
--   * B1 (hard gate): NO reject/release path is added. agent_payouts 'rejected' stays
--     unreachable, so no ledger row can be stranded with a payout_id.
--   * F1: changing or removing a shop's agent never resets the 24-month clock. The new
--     link takes the EARLIEST clock_anchor of any link the shop ever had (ended links
--     keep theirs), falling back to the shop's first paid subscription. The old agent's
--     ledger rows are never touched, so they keep what they earned.
--   * clock anchor: M712 never set business_agents.clock_anchor, so nothing could ever
--     accrue. run_agent_commission_month stamps the anchor (set once, never moved) on
--     active links that lack one, then runs M712's accrual.
--
-- §0 Drift guard on the live step-up action CHECK (owner = M712: its 62-literal set).
-- §1 CHECK = M712 list verbatim + 'agent_manage', 'agent_payout_generate'.
-- §2 Helper: first paid subscription time.
-- §3 Admin writes: create agent, update agent, set a shop's agent.
-- §4 Admin payout writes: generate, mark paid (step-up + transfer reference).
-- §5 Monthly caller: stamp clock anchors, then accrue.
-- §5b In-place rewrite of M712 accrue_agent_commission: band-2 count skips refunded months
--     (Owner decision 2026-12-29, option A).
-- §6 Admin reads: agent overview, an agent's shops.
-- §7 Public SECURITY INVOKER wrappers (service_role only).
-- §8 Contract verification (DB-001/DB-002/DB-006).
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ════════════════════════════════════════════════════════════════════════════
-- §0. Content-enumeration drift guard. Live owner of the CHECK is M712 (M710's 59 + 1).
-- ════════════════════════════════════════════════════════════════════════════
DO $pins$
DECLARE
  v_def text;
  v_act text;
  v_count int;
  v_expected text[] := ARRAY[
    'payout_approve','payout_reject','payout_generate','payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject','reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension','business_status','channel_change_execute',
    'passkey_approve','passkey_remove','customer_suspension','admin_broadcast','subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout','payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve','refund_request_decide',
    'reply_topup','reply_rate_set','reply_rate_remove','delivery_tariff_create','delivery_setting_change','delivery_rider_bank_approve',
    'delivery_rider_adjust','delivery_rider_approve','delivery_refund','delivery_desk_action','late_payment_hand_close','late_payment_reclassify','late_payment_custody_correct',
    'titan_dva_test_configure','titan_dva_shop_enrollment','titan_dva_test_rollout','titan_dva_refund_reserve','titan_dva_test_authorize_held_recovery','titan_dva_test_reconcile_held','titan_dva_test_repair_confirmation',
    'genuine_group_member_invite','genuine_group_close','delivery_stop_clear','delivery_report_settings',
    'subscription_cancel_refund',
    'agent_payout_mark_paid'
  ];
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(oid) INTO v_def
    FROM pg_catalog.pg_constraint
   WHERE conrelid = 'public.admin_step_up_authorizations'::pg_catalog.regclass
     AND conname = 'admin_step_up_authorizations_action_type_check';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'M715 needs M712: admin_step_up_authorizations_action_type_check is missing';
  END IF;
  FOREACH v_act IN ARRAY v_expected LOOP
    IF pg_catalog.strpos(v_def, pg_catalog.quote_literal(v_act)) = 0 THEN
      RAISE EXCEPTION 'M715 drift: action % absent from the live step-up CHECK (expected the full M712 set)', v_act;
    END IF;
  END LOOP;
  SELECT pg_catalog.count(*) INTO v_count FROM pg_catalog.regexp_matches(v_def, '''[a-z_]+''', 'g');
  IF v_count <> pg_catalog.array_length(v_expected, 1) THEN
    RAISE EXCEPTION 'M715 drift: live step-up CHECK carries % action literals, expected % (the M712 set); reconcile before extending', v_count, pg_catalog.array_length(v_expected, 1);
  END IF;
  IF pg_catalog.to_regprocedure('private.consume_admin_step_up(uuid,uuid,text,text,text,text)') IS NULL THEN
    RAISE EXCEPTION 'M715 needs M572: private.consume_admin_step_up is missing';
  END IF;
  IF pg_catalog.to_regprocedure('agent_private.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'M715 needs M712: agent_private.mark_agent_payout_paid is missing';
  END IF;
END
$pins$;

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Step-up CHECK: the M712 list verbatim + two agent actions.
--     agent_manage          — create/edit an agent, set or remove a shop's agent.
--     agent_payout_generate — gather an agent's unpaid balance into a payout.
--     ('agent_payout_mark_paid' came with M712.)
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.admin_step_up_authorizations
  DROP CONSTRAINT IF EXISTS admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations
  ADD CONSTRAINT admin_step_up_authorizations_action_type_check
  CHECK (action_type IN (
    'payout_approve','payout_reject','payout_generate','payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject','reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension','business_status','channel_change_execute',
    'passkey_approve','passkey_remove','customer_suspension','admin_broadcast','subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout','payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve','refund_request_decide',
    'reply_topup','reply_rate_set','reply_rate_remove','delivery_tariff_create','delivery_setting_change','delivery_rider_bank_approve',
    'delivery_rider_adjust','delivery_rider_approve','delivery_refund','delivery_desk_action','late_payment_hand_close','late_payment_reclassify','late_payment_custody_correct',
    'titan_dva_test_configure','titan_dva_shop_enrollment','titan_dva_test_rollout','titan_dva_refund_reserve','titan_dva_test_authorize_held_recovery','titan_dva_test_reconcile_held','titan_dva_test_repair_confirmation',
    'genuine_group_member_invite','genuine_group_close','delivery_stop_clear','delivery_report_settings',
    'subscription_cancel_refund',
    'agent_payout_mark_paid',
    'agent_manage','agent_payout_generate'));

DO $verify_stepup$
DECLARE v_count int; v_def text;
BEGIN
  SELECT pg_catalog.count(*), pg_catalog.max(pg_catalog.pg_get_constraintdef(oid)) INTO v_count, v_def
    FROM pg_catalog.pg_constraint
   WHERE conrelid = 'public.admin_step_up_authorizations'::pg_catalog.regclass AND contype = 'c'
     AND pg_catalog.pg_get_constraintdef(oid) LIKE '%action_type%';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'M715 verify: expected exactly 1 action_type CHECK, found %', v_count;
  END IF;
  IF pg_catalog.strpos(v_def, pg_catalog.quote_literal('agent_manage')) = 0
     OR pg_catalog.strpos(v_def, pg_catalog.quote_literal('agent_payout_generate')) = 0
     OR pg_catalog.strpos(v_def, pg_catalog.quote_literal('agent_payout_mark_paid')) = 0
     OR pg_catalog.strpos(v_def, pg_catalog.quote_literal('subscription_cancel_refund')) = 0 THEN
    RAISE EXCEPTION 'M715 verify: new or prior step-up action missing from %', v_def;
  END IF;
END
$verify_stepup$;

-- ════════════════════════════════════════════════════════════════════════════
-- §2. The shop's first paid subscription (the 24-month clock start, F5). Same money-
--     received test as M712's accrual: success, upgrade/renewal, amount > 0.
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION agent_private.first_paid_at(p_business_id uuid)
RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT pg_catalog.min(COALESCE(p.period_start, p.created_at))
    FROM public.subscription_payments p
   WHERE p.business_id = p_business_id
     AND p.status = 'success'
     AND p.action IN ('upgrade', 'renewal')
     AND p.amount > 0;
$$;
REVOKE ALL ON FUNCTION agent_private.first_paid_at(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The clock anchor a shop's (new) link must carry: the earliest anchor of ANY link it
-- ever had (F1: a change never restarts the clock), else its first paid subscription.
CREATE OR REPLACE FUNCTION agent_private.shop_clock_anchor(p_business_id uuid)
RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT pg_catalog.min(ba.clock_anchor) FROM public.business_agents ba WHERE ba.business_id = p_business_id),
    agent_private.first_paid_at(p_business_id));
$$;
REVOKE ALL ON FUNCTION agent_private.shop_clock_anchor(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §3. Admin writes. Each one: validate → consume the step-up (bound to the raw inputs
--     the admin confirmed) → change → audit row, all in ONE transaction. Validation
--     failures RAISE 'agent_refused: <reason>' so nothing (not even the step-up) is spent.
-- ════════════════════════════════════════════════════════════════════════════

-- 3a. Create an agent. Code is the agent's unique ID (stored upper-case).
CREATE OR REPLACE FUNCTION agent_private.admin_create_agent(
  p_admin_id uuid, p_session_id text, p_step_up_id uuid,
  p_code text, p_display_name text, p_country_code text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_code text := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_code, '')));
  v_name text := pg_catalog.btrim(COALESCE(p_display_name, ''));
  v_country text := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_country_code, '')));
  v_id uuid;
BEGIN
  IF v_code !~ '^[A-Z0-9][A-Z0-9-]{1,31}$' THEN RAISE EXCEPTION 'agent_refused: code_invalid'; END IF;
  IF pg_catalog.length(v_name) < 2 OR pg_catalog.length(v_name) > 120 THEN RAISE EXCEPTION 'agent_refused: name_invalid'; END IF;
  IF v_country !~ '^[A-Z]{2}$' THEN RAISE EXCEPTION 'agent_refused: country_invalid'; END IF;
  IF EXISTS (SELECT 1 FROM public.agents WHERE code = v_code) THEN RAISE EXCEPTION 'agent_refused: code_taken'; END IF;

  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'agent_manage', NULL,
    '{"action":"create","code":' || pg_catalog.to_json(p_code)::text
    || ',"country_code":' || pg_catalog.to_json(p_country_code)::text
    || ',"display_name":' || pg_catalog.to_json(p_display_name)::text || '}');

  INSERT INTO public.agents (code, display_name, country_code, active)
  VALUES (v_code, v_name, v_country, true)
  RETURNING id INTO v_id;

  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'agent_create', 'agent', v_id,
          pg_catalog.jsonb_build_object('code', v_code, 'display_name', v_name, 'country_code', v_country, 'step_up_id', p_step_up_id));

  RETURN pg_catalog.jsonb_build_object('created', true, 'agent_id', v_id, 'code', v_code);
END;
$$;

-- 3b. Edit an agent's name or switch it on/off (with a reason). An inactive agent earns
--     nothing (M712 accrual requires agents.active) and cannot be newly linked; its
--     existing ledger rows and payouts are untouched.
CREATE OR REPLACE FUNCTION agent_private.admin_update_agent(
  p_admin_id uuid, p_session_id text, p_step_up_id uuid,
  p_agent_id uuid, p_display_name text, p_active boolean, p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_name text := pg_catalog.btrim(COALESCE(p_display_name, ''));
  v_reason text := pg_catalog.btrim(COALESCE(p_reason, ''));
  v_old public.agents%ROWTYPE;
BEGIN
  IF p_agent_id IS NULL OR p_active IS NULL THEN RAISE EXCEPTION 'agent_refused: invalid'; END IF;
  IF pg_catalog.length(v_name) < 2 OR pg_catalog.length(v_name) > 120 THEN RAISE EXCEPTION 'agent_refused: name_invalid'; END IF;
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 500 THEN RAISE EXCEPTION 'agent_refused: reason_required'; END IF;
  SELECT * INTO v_old FROM public.agents WHERE id = p_agent_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'agent_refused: not_found'; END IF;

  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'agent_manage', p_agent_id::text,
    '{"action":"update","active":' || CASE WHEN p_active THEN 'true' ELSE 'false' END
    || ',"display_name":' || pg_catalog.to_json(p_display_name)::text
    || ',"reason":' || pg_catalog.to_json(p_reason)::text || '}');

  UPDATE public.agents SET display_name = v_name, active = p_active, updated_at = pg_catalog.now()
   WHERE id = p_agent_id;

  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'agent_update', 'agent', p_agent_id,
          pg_catalog.jsonb_build_object('from', pg_catalog.jsonb_build_object('display_name', v_old.display_name, 'active', v_old.active),
                                        'to', pg_catalog.jsonb_build_object('display_name', v_name, 'active', p_active),
                                        'reason', v_reason, 'step_up_id', p_step_up_id));

  RETURN pg_catalog.jsonb_build_object('updated', true, 'agent_id', p_agent_id);
END;
$$;

-- 3c. Set, change or remove (p_agent_id NULL) a shop's agent, with a reason (F1).
--     Only a same-country, active agent may be linked. The old link is ended, never
--     deleted, so the old agent keeps every ledger row it already earned. The new link
--     carries the shop's existing clock anchor: a change NEVER restarts the clock.
CREATE OR REPLACE FUNCTION agent_private.admin_set_business_agent(
  p_admin_id uuid, p_session_id text, p_step_up_id uuid,
  p_business_id uuid, p_agent_id uuid, p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_reason text := pg_catalog.btrim(COALESCE(p_reason, ''));
  v_biz_country text;
  v_agent public.agents%ROWTYPE;
  v_current public.business_agents%ROWTYPE;
  v_anchor timestamptz;
  v_link uuid;
BEGIN
  IF p_business_id IS NULL THEN RAISE EXCEPTION 'agent_refused: invalid'; END IF;
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 500 THEN RAISE EXCEPTION 'agent_refused: reason_required'; END IF;
  -- One writer per shop at a time (two admins linking the same shop at once).
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('agent_link:' || p_business_id::text, 0));

  SELECT b.country_code::text INTO v_biz_country FROM public.businesses b WHERE b.id = p_business_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'agent_refused: shop_not_found'; END IF;

  IF p_agent_id IS NOT NULL THEN
    SELECT * INTO v_agent FROM public.agents WHERE id = p_agent_id FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'agent_refused: not_found'; END IF;
    IF NOT v_agent.active THEN RAISE EXCEPTION 'agent_refused: agent_inactive'; END IF;
    IF v_biz_country IS DISTINCT FROM v_agent.country_code THEN RAISE EXCEPTION 'agent_refused: country_mismatch'; END IF;
  END IF;

  SELECT * INTO v_current FROM public.business_agents WHERE business_id = p_business_id AND active FOR UPDATE;
  IF p_agent_id IS NULL AND v_current.id IS NULL THEN RAISE EXCEPTION 'agent_refused: no_agent'; END IF;
  IF p_agent_id IS NOT NULL AND v_current.agent_id = p_agent_id THEN RAISE EXCEPTION 'agent_refused: unchanged'; END IF;

  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'agent_manage', p_business_id::text,
    '{"action":"link","agent_id":' || COALESCE(pg_catalog.to_json(p_agent_id::text)::text, 'null')
    || ',"reason":' || pg_catalog.to_json(p_reason)::text || '}');

  -- Read BEFORE ending the current link so its anchor is part of the minimum.
  v_anchor := agent_private.shop_clock_anchor(p_business_id);

  IF v_current.id IS NOT NULL THEN
    UPDATE public.business_agents
       SET active = false, ended_at = pg_catalog.now(),
           clock_anchor = COALESCE(clock_anchor, v_anchor)
     WHERE id = v_current.id;
  END IF;

  IF p_agent_id IS NOT NULL THEN
    INSERT INTO public.business_agents (business_id, agent_id, active, clock_anchor, reason, assigned_by)
    VALUES (p_business_id, p_agent_id, true, v_anchor, v_reason, p_admin_id)
    RETURNING id INTO v_link;
  END IF;

  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id),
          CASE WHEN p_agent_id IS NULL THEN 'agent_link_remove' ELSE 'agent_link_set' END, 'business', p_business_id,
          pg_catalog.jsonb_build_object('from_agent_id', v_current.agent_id, 'to_agent_id', p_agent_id,
                                        'clock_anchor', v_anchor, 'reason', v_reason, 'step_up_id', p_step_up_id));

  RETURN pg_catalog.jsonb_build_object('changed', true, 'link_id', v_link, 'from_agent_id', v_current.agent_id,
                                       'to_agent_id', p_agent_id, 'clock_anchor', v_anchor);
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §4. Admin payout writes (F9). Generate snapshots the unpaid balance (M712). Mark paid
--     consumes the 'agent_payout_mark_paid' step-up bound to the payout AND the transfer
--     reference, then runs M712's approved→paid CAS. Approval alone is never paid.
--     No reject/release function exists (B1).
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION agent_private.admin_generate_agent_payout(
  p_admin_id uuid, p_session_id text, p_step_up_id uuid,
  p_agent_id uuid, p_currency text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_result jsonb;
BEGIN
  IF p_agent_id IS NULL OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'agent_refused: invalid'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.agents WHERE id = p_agent_id) THEN RAISE EXCEPTION 'agent_refused: not_found'; END IF;

  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'agent_payout_generate', p_agent_id::text,
    '{"currency":' || pg_catalog.to_json(p_currency)::text || '}');

  v_result := agent_private.generate_agent_payout(p_agent_id, p_currency);

  IF (v_result->>'created')::boolean THEN
    INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'agent_payout_generate', 'agent_payout',
            (v_result->>'payout_id')::uuid,
            pg_catalog.jsonb_build_object('agent_id', p_agent_id, 'currency', p_currency,
                                          'net_amount_minor', (v_result->>'net_amount_minor')::bigint, 'step_up_id', p_step_up_id));
  END IF;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION agent_private.admin_mark_agent_payout_paid(
  p_admin_id uuid, p_session_id text, p_step_up_id uuid,
  p_payout_id uuid, p_transfer_reference text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_ref text := pg_catalog.btrim(COALESCE(p_transfer_reference, ''));
  v_result jsonb;
  v_payout public.agent_payouts%ROWTYPE;
BEGIN
  IF p_payout_id IS NULL THEN RAISE EXCEPTION 'agent_refused: invalid'; END IF;
  IF pg_catalog.length(v_ref) < 3 OR pg_catalog.length(v_ref) > 200 THEN RAISE EXCEPTION 'agent_refused: reference_required'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.agent_payouts WHERE id = p_payout_id) THEN RAISE EXCEPTION 'agent_refused: not_found'; END IF;

  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'agent_payout_mark_paid', p_payout_id::text,
    '{"transfer_reference":' || pg_catalog.to_json(p_transfer_reference)::text || '}');

  -- M712's CAS: FOR UPDATE + approved→paid. Two admins at once: one wins, the other replays.
  v_result := agent_private.mark_agent_payout_paid(p_payout_id, p_admin_id, p_step_up_id, v_ref);

  SELECT * INTO v_payout FROM public.agent_payouts WHERE id = p_payout_id;
  IF (v_result->>'success')::boolean AND NOT COALESCE((v_result->>'replayed')::boolean, false) THEN
    INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'agent_payout_mark_paid', 'agent_payout', p_payout_id,
            pg_catalog.jsonb_build_object('agent_id', v_payout.agent_id, 'currency', v_payout.currency,
                                          'net_amount_minor', v_payout.net_amount_minor,
                                          'transfer_reference', v_ref, 'step_up_id', p_step_up_id));
  END IF;
  RETURN v_result || pg_catalog.jsonb_build_object(
    'status', v_payout.status, 'transfer_reference', v_payout.transfer_reference,
    'paid_by', v_payout.decided_by, 'paid_at', v_payout.paid_at);
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §5. Monthly caller (run daily by an existing cron; idempotent). Stamps the clock
--     anchor once on active links that have none yet (the shop paid after it was
--     linked), then runs M712's accrual for the month just ended. An anchor is never
--     moved once set. With no enabled country the accrual writes nothing.
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION agent_private.run_agent_commission_month(p_as_of date DEFAULT (now() AT TIME ZONE 'UTC')::date)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_stamped int;
  v_rows int;
BEGIN
  UPDATE public.business_agents ba
     SET clock_anchor = agent_private.shop_clock_anchor(ba.business_id)
   WHERE ba.active
     AND ba.clock_anchor IS NULL
     AND agent_private.shop_clock_anchor(ba.business_id) IS NOT NULL;
  GET DIAGNOSTICS v_stamped = ROW_COUNT;

  v_rows := agent_private.accrue_agent_commission(p_as_of);
  RETURN pg_catalog.jsonb_build_object('anchors_stamped', v_stamped, 'accrued', v_rows);
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §5b. Band-2 refund exclusion (Owner decision 2026-12-29, option A "Don't count it").
--      IN-PLACE rewrite of M712's agent_private.accrue_agent_commission: identical to
--      M712 except the band-2 paying-shop count skips a month whose coverage was
--      refunded (same rule as the accrual's own refund exclusion). Guarded on M712's
--      exact body; the rollback (docs/ops/715-agent-pay-admin-rollback.sql) restores
--      M712's exact body and must run BEFORE M712's rollback. Grants unchanged
--      (CREATE OR REPLACE keeps them; restated below). The public wrapper is untouched.
-- ════════════════════════════════════════════════════════════════════════════
DO $accrue_guard$
BEGIN
  IF (SELECT pg_catalog.md5(prosrc) FROM pg_catalog.pg_proc
       WHERE oid = 'agent_private.accrue_agent_commission(date)'::pg_catalog.regprocedure)
     IS DISTINCT FROM '3f8543e9119b66dc9328d474e52f97c7' THEN
    RAISE EXCEPTION 'M715 drift: agent_private.accrue_agent_commission is not M712''s body; reconcile before rewriting';
  END IF;
END
$accrue_guard$;

CREATE OR REPLACE FUNCTION agent_private.accrue_agent_commission(p_as_of date DEFAULT (now() AT TIME ZONE 'UTC')::date)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_month_start date := (pg_catalog.date_trunc('month', p_as_of) - INTERVAL '1 month')::date;  -- the month just ended (independent of which day the job runs)
  v_month_end   date := (v_month_start + INTERVAL '1 month')::date;                           -- exclusive
  v_written int := 0;
  r record;
  v_set public.agent_commission_settings%ROWTYPE;
  v_anchor_month date;
  v_clock_month int;
  v_paying_count int;
  v_band smallint;
  v_amount bigint;
BEGIN
  FOR r IN
    SELECT ba.agent_id, ba.business_id, ba.clock_anchor, a.country_code, a.active AS agent_active,
           sp.id AS payment_id, sp.plan AS plan
      FROM public.business_agents ba
      JOIN public.agents a ON a.id = ba.agent_id
      -- the shop's own successful upgrade/renewal that COVERS the month just ended
      JOIN LATERAL (
        SELECT p.id, p.plan
          FROM public.subscription_payments p
         WHERE p.business_id = ba.business_id
           AND p.status = 'success'
           AND p.action IN ('upgrade', 'renewal')
           AND p.amount > 0
           AND COALESCE(p.period_start, p.created_at) < v_month_end
           AND COALESCE(p.period_end, p.created_at + INTERVAL '1 month') > v_month_start
         ORDER BY p.created_at DESC
         LIMIT 1
      ) sp ON true
     WHERE ba.active
       AND a.active
       AND ba.clock_anchor IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.agent_commission_ledger l
          WHERE l.business_id = ba.business_id AND l.paid_month = v_month_start
       )
       -- B2/F8: commission accrues only on money actually received — never accrue a
       -- month whose coverage was refunded. The refunded months are the last
       -- `months_refunded` months of the covering payment's coverage window.
       AND NOT EXISTS (
         SELECT 1 FROM public.subscription_refunds sr
          WHERE sr.original_payment_id = sp.id
            AND sr.status = 'success'
            AND v_month_start >= (pg_catalog.date_trunc('month', sr.period_end)
                                  - pg_catalog.make_interval(months => sr.months_refunded))::date
       )
  LOOP
    SELECT * INTO v_set FROM public.agent_commission_settings WHERE country_code = r.country_code;
    IF NOT FOUND OR NOT v_set.enabled THEN
      CONTINUE;  -- country not activated
    END IF;

    -- clock month number (first paid month = 1). Month 1 earns nothing (F15).
    v_anchor_month := pg_catalog.date_trunc('month', (r.clock_anchor AT TIME ZONE 'UTC'))::date;
    v_clock_month := (pg_catalog.date_part('year', v_month_start) - pg_catalog.date_part('year', v_anchor_month))::int * 12
                   + (pg_catalog.date_part('month', v_month_start) - pg_catalog.date_part('month', v_anchor_month))::int + 1;
    IF v_clock_month < 2 OR v_clock_month > v_set.term_months THEN
      CONTINUE;
    END IF;

    IF v_clock_month < v_set.band2_from_month THEN
      v_band := 1;
    ELSE
      -- band 2 only with >= band2_min_paying_shops paying shops this month.
      SELECT pg_catalog.count(DISTINCT ba2.business_id) INTO v_paying_count
        FROM public.business_agents ba2
        JOIN public.subscription_payments p2 ON p2.business_id = ba2.business_id
       WHERE ba2.agent_id = r.agent_id AND ba2.active
         AND p2.status = 'success' AND p2.action IN ('upgrade','renewal') AND p2.amount > 0
         AND COALESCE(p2.period_start, p2.created_at) < v_month_end
         AND COALESCE(p2.period_end, p2.created_at + INTERVAL '1 month') > v_month_start
         -- M715 (Owner decision 2026-12-29, option A): a month whose coverage was refunded does
         -- not count toward the band-2 paying-shop threshold — the same rule the accrual above
         -- uses for the payout (the last `months_refunded` months of the refunded payment).
         AND NOT EXISTS (
           SELECT 1 FROM public.subscription_refunds sr2
            WHERE sr2.original_payment_id = p2.id
              AND sr2.status = 'success'
              AND v_month_start >= (pg_catalog.date_trunc('month', sr2.period_end)
                                    - pg_catalog.make_interval(months => sr2.months_refunded))::date
         );
      v_band := CASE WHEN v_paying_count >= v_set.band2_min_paying_shops THEN 2 ELSE 1 END;
    END IF;

    v_amount := CASE
      WHEN r.plan = 'growth'   AND v_band = 1 THEN v_set.pro_band1_minor
      WHEN r.plan = 'growth'   AND v_band = 2 THEN v_set.pro_band2_minor
      WHEN r.plan = 'business' AND v_band = 1 THEN v_set.premium_band1_minor
      WHEN r.plan = 'business' AND v_band = 2 THEN v_set.premium_band2_minor
      ELSE 0 END;

    -- The commission is denominated in the setting's (country's) currency, not the
    -- payment's: v_amount comes from v_set, so the currency must too, or payout
    -- generation (which groups by currency) would mis-group a mismatched payment.
    INSERT INTO public.agent_commission_ledger
      (agent_id, business_id, subscription_payment_id, plan, clock_month, band, paid_month, amount_minor, currency)
    VALUES
      (r.agent_id, r.business_id, r.payment_id, r.plan, v_clock_month, v_band, v_month_start, v_amount, v_set.currency)
    ON CONFLICT (business_id, paid_month) DO NOTHING;
    v_written := v_written + 1;
  END LOOP;
  RETURN v_written;
END;
$$;
REVOKE ALL ON FUNCTION agent_private.accrue_agent_commission(date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION agent_private.accrue_agent_commission(date) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §6. Admin reads (F2). Per-agent: shops, paying shops this month, earned, paid,
--     still to pay — per currency. Per-shop: plan, sales (30 days), paid to Waaiio,
--     commission month, earned. Amounts in minor units (ledger/subscription) except
--     sales, which are in the payments table's own units (numeric major units).
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION agent_private.admin_agent_overview()
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  WITH month AS (
    SELECT pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'UTC')::date AS ms
  ), shops AS (
    SELECT ba.agent_id, pg_catalog.count(*) AS shops,
           pg_catalog.count(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM public.subscription_payments p, month
              WHERE p.business_id = ba.business_id AND p.status = 'success'
                AND p.action IN ('upgrade', 'renewal') AND p.amount > 0
                AND COALESCE(p.period_start, p.created_at) < (month.ms + INTERVAL '1 month')
                AND COALESCE(p.period_end, p.created_at + INTERVAL '1 month') > month.ms)) AS paying_shops
      FROM public.business_agents ba
     WHERE ba.active
     GROUP BY ba.agent_id
  ), money AS (
    SELECT l.agent_id, l.currency,
           pg_catalog.sum(l.amount_minor) FILTER (WHERE NOT l.reversed) AS earned_minor,
           pg_catalog.sum(l.amount_minor) FILTER (WHERE NOT l.reversed AND po.status = 'paid') AS paid_minor,
           pg_catalog.sum(l.amount_minor) FILTER (WHERE NOT l.reversed AND po.status = 'approved') AS awaiting_payment_minor,
           pg_catalog.sum(l.amount_minor) FILTER (WHERE NOT l.reversed AND l.payout_id IS NULL) AS unpaid_minor,
           pg_catalog.sum(l.amount_minor) FILTER (WHERE l.reversed) AS reversed_minor
      FROM public.agent_commission_ledger l
      LEFT JOIN public.agent_payouts po ON po.id = l.payout_id
     GROUP BY l.agent_id, l.currency
  )
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
           'id', a.id, 'code', a.code, 'display_name', a.display_name, 'country_code', a.country_code,
           'active', a.active, 'created_at', a.created_at,
           'shops', COALESCE(s.shops, 0), 'paying_shops', COALESCE(s.paying_shops, 0),
           'money', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                     'currency', m.currency,
                     'earned_minor', COALESCE(m.earned_minor, 0),
                     'paid_minor', COALESCE(m.paid_minor, 0),
                     'awaiting_payment_minor', COALESCE(m.awaiting_payment_minor, 0),
                     'unpaid_minor', COALESCE(m.unpaid_minor, 0),
                     'reversed_minor', COALESCE(m.reversed_minor, 0)) ORDER BY m.currency)
                      FROM money m WHERE m.agent_id = a.id), '[]'::jsonb)
         ) ORDER BY a.created_at DESC), '[]'::jsonb)
    FROM public.agents a
    LEFT JOIN shops s ON s.agent_id = a.id;
$$;

CREATE OR REPLACE FUNCTION agent_private.admin_agent_detail(p_agent_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  WITH month AS (
    SELECT pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'UTC')::date AS ms
  )
  SELECT pg_catalog.jsonb_build_object(
    'agent', (SELECT pg_catalog.to_jsonb(a) FROM public.agents a WHERE a.id = p_agent_id),
    'country_setting', (SELECT pg_catalog.jsonb_build_object('enabled', s.enabled, 'currency', s.currency)
                          FROM public.agent_commission_settings s, public.agents a
                         WHERE a.id = p_agent_id AND s.country_code = a.country_code),
    'shops', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'link_id', ba.id, 'business_id', ba.business_id, 'name', b.name, 'slug', b.slug,
        'plan', b.subscription_tier::text, 'active', ba.active, 'assigned_at', ba.assigned_at,
        'ended_at', ba.ended_at, 'reason', ba.reason, 'clock_anchor', ba.clock_anchor,
        'commission_month', CASE WHEN ba.clock_anchor IS NULL THEN NULL ELSE
            ((pg_catalog.date_part('year', month.ms) - pg_catalog.date_part('year', ba.clock_anchor AT TIME ZONE 'UTC'))::int * 12
           + (pg_catalog.date_part('month', month.ms) - pg_catalog.date_part('month', ba.clock_anchor AT TIME ZONE 'UTC'))::int + 1) END,
        'paid_to_waaiio', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('currency', x.currency, 'amount_minor', x.total) ORDER BY x.currency)
            FROM (SELECT p.currency, pg_catalog.sum(p.amount)::bigint AS total FROM public.subscription_payments p
                   WHERE p.business_id = ba.business_id AND p.status = 'success' AND p.amount > 0
                   GROUP BY p.currency) x), '[]'::jsonb),
        'sales_30d', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('currency', y.currency, 'count', y.n, 'amount', y.total) ORDER BY y.currency)
            FROM (SELECT py.currency, pg_catalog.count(*) AS n, pg_catalog.sum(py.amount) AS total FROM public.payments py
                   WHERE py.business_id = ba.business_id AND py.status = 'success'
                     AND py.created_at >= pg_catalog.now() - INTERVAL '30 days'
                   GROUP BY py.currency) y), '[]'::jsonb),
        'earned', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('currency', z.currency, 'amount_minor', z.total) ORDER BY z.currency)
            FROM (SELECT l.currency, pg_catalog.sum(l.amount_minor)::bigint AS total FROM public.agent_commission_ledger l
                   WHERE l.agent_id = p_agent_id AND l.business_id = ba.business_id AND NOT l.reversed
                   GROUP BY l.currency) z), '[]'::jsonb)
      ) ORDER BY ba.active DESC, ba.assigned_at DESC)
      FROM public.business_agents ba
      JOIN public.businesses b ON b.id = ba.business_id
      CROSS JOIN month
     WHERE ba.agent_id = p_agent_id), '[]'::jsonb),
    'ledger', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', l.id, 'business_id', l.business_id, 'plan', l.plan, 'clock_month', l.clock_month, 'band', l.band,
        'paid_month', l.paid_month, 'amount_minor', l.amount_minor, 'currency', l.currency,
        'payout_id', l.payout_id, 'reversed', l.reversed, 'reversed_at', l.reversed_at, 'accrued_at', l.accrued_at
      ) ORDER BY l.paid_month DESC, l.accrued_at DESC)
      FROM (SELECT * FROM public.agent_commission_ledger WHERE agent_id = p_agent_id
             ORDER BY paid_month DESC, accrued_at DESC LIMIT 500) l), '[]'::jsonb),
    'payouts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', po.id, 'currency', po.currency, 'net_amount_minor', po.net_amount_minor, 'status', po.status,
        'transfer_reference', po.transfer_reference, 'paid_by', po.decided_by, 'paid_at', po.paid_at, 'created_at', po.created_at
      ) ORDER BY po.created_at DESC)
      FROM public.agent_payouts po WHERE po.agent_id = p_agent_id), '[]'::jsonb)
  );
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §7. Grants (service_role only) + public SECURITY INVOKER wrappers for PostgREST.
-- ════════════════════════════════════════════════════════════════════════════
DO $grants$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'agent_private.admin_create_agent(uuid,text,uuid,text,text,text)',
    'agent_private.admin_update_agent(uuid,text,uuid,uuid,text,boolean,text)',
    'agent_private.admin_set_business_agent(uuid,text,uuid,uuid,uuid,text)',
    'agent_private.admin_generate_agent_payout(uuid,text,uuid,uuid,text)',
    'agent_private.admin_mark_agent_payout_paid(uuid,text,uuid,uuid,text)',
    'agent_private.run_agent_commission_month(date)',
    'agent_private.admin_agent_overview()',
    'agent_private.admin_agent_detail(uuid)'
  ] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', f);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END
$grants$;

CREATE OR REPLACE FUNCTION public.admin_create_agent(
  p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_code text, p_display_name text, p_country_code text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT agent_private.admin_create_agent(p_admin_id, p_session_id, p_step_up_id, p_code, p_display_name, p_country_code);
$$;
CREATE OR REPLACE FUNCTION public.admin_update_agent(
  p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_agent_id uuid, p_display_name text, p_active boolean, p_reason text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT agent_private.admin_update_agent(p_admin_id, p_session_id, p_step_up_id, p_agent_id, p_display_name, p_active, p_reason);
$$;
CREATE OR REPLACE FUNCTION public.admin_set_business_agent(
  p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_business_id uuid, p_agent_id uuid, p_reason text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT agent_private.admin_set_business_agent(p_admin_id, p_session_id, p_step_up_id, p_business_id, p_agent_id, p_reason);
$$;
CREATE OR REPLACE FUNCTION public.admin_generate_agent_payout(
  p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_agent_id uuid, p_currency text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT agent_private.admin_generate_agent_payout(p_admin_id, p_session_id, p_step_up_id, p_agent_id, p_currency);
$$;
CREATE OR REPLACE FUNCTION public.admin_mark_agent_payout_paid(
  p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_payout_id uuid, p_transfer_reference text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT agent_private.admin_mark_agent_payout_paid(p_admin_id, p_session_id, p_step_up_id, p_payout_id, p_transfer_reference);
$$;
CREATE OR REPLACE FUNCTION public.run_agent_commission_month(p_as_of date DEFAULT (now() AT TIME ZONE 'UTC')::date)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT agent_private.run_agent_commission_month(p_as_of);
$$;
CREATE OR REPLACE FUNCTION public.admin_agent_overview()
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT agent_private.admin_agent_overview();
$$;
CREATE OR REPLACE FUNCTION public.admin_agent_detail(p_agent_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT agent_private.admin_agent_detail(p_agent_id);
$$;

DO $wrapper_grants$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.admin_create_agent(uuid,text,uuid,text,text,text)',
    'public.admin_update_agent(uuid,text,uuid,uuid,text,boolean,text)',
    'public.admin_set_business_agent(uuid,text,uuid,uuid,uuid,text)',
    'public.admin_generate_agent_payout(uuid,text,uuid,uuid,text)',
    'public.admin_mark_agent_payout_paid(uuid,text,uuid,uuid,text)',
    'public.run_agent_commission_month(date)',
    'public.admin_agent_overview()',
    'public.admin_agent_detail(uuid)'
  ] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', f);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END
$wrapper_grants$;

-- ════════════════════════════════════════════════════════════════════════════
-- §8. Contract verification (DB-001/DB-002/DB-006) + B1 (no reject/release path).
-- ════════════════════════════════════════════════════════════════════════════
DO $contract$
DECLARE f oid;
BEGIN
  FOR f IN
    SELECT p.oid FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'agent_private'::pg_catalog.regnamespace
  LOOP
    IF NOT (SELECT prosecdef AND proconfig = ARRAY['search_path=""'] FROM pg_catalog.pg_proc WHERE oid = f) THEN
      RAISE EXCEPTION 'M715: agent_private function % is not SECURITY DEFINER with search_path=''''', f::pg_catalog.regprocedure;
    END IF;
    IF pg_catalog.has_function_privilege('anon', f, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', f, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) acl
                   WHERE p.oid = f AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE') THEN
      RAISE EXCEPTION 'M715: agent_private function % is executable by PUBLIC/anon/authenticated', f::pg_catalog.regprocedure;
    END IF;
    -- B1: nothing in agent_private may move a payout to 'rejected' (no reject/release path).
    IF (SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = f) ~* 'status\s*=\s*''rejected''' THEN
      RAISE EXCEPTION 'M715 B1: % sets a payout rejected — a release path must clear payout_id first', f::pg_catalog.regprocedure;
    END IF;
  END LOOP;

  FOR f IN
    SELECT unnest(ARRAY[
      'public.admin_create_agent(uuid,text,uuid,text,text,text)'::pg_catalog.regprocedure,
      'public.admin_update_agent(uuid,text,uuid,uuid,text,boolean,text)'::pg_catalog.regprocedure,
      'public.admin_set_business_agent(uuid,text,uuid,uuid,uuid,text)'::pg_catalog.regprocedure,
      'public.admin_generate_agent_payout(uuid,text,uuid,uuid,text)'::pg_catalog.regprocedure,
      'public.admin_mark_agent_payout_paid(uuid,text,uuid,uuid,text)'::pg_catalog.regprocedure,
      'public.run_agent_commission_month(date)'::pg_catalog.regprocedure,
      'public.admin_agent_overview()'::pg_catalog.regprocedure,
      'public.admin_agent_detail(uuid)'::pg_catalog.regprocedure])::oid
  LOOP
    IF (SELECT prosecdef OR proconfig <> ARRAY['search_path=""'] FROM pg_catalog.pg_proc WHERE oid = f) THEN
      RAISE EXCEPTION 'M715 public wrapper % must be SECURITY INVOKER with search_path=''''', f::pg_catalog.regprocedure;
    END IF;
    IF pg_catalog.has_function_privilege('anon', f, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'M715 public wrapper grant contract failed for %', f::pg_catalog.regprocedure;
    END IF;
  END LOOP;
END
$contract$;

COMMIT;
