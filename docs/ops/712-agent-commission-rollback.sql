-- Rollback for migration 712 (agent pay — fixed-naira two-band commission, F14/F15/S5).
--
-- Reverses M712 to the exact pre-712 state (= the M710 state). Safe to apply before enablement:
-- M712 is inert (no agent rows, no enabled agent_commission_settings country, so no ledger row and no
-- agent payout exist to be orphaned). Apply on a database whose newest migration is 712.
--
-- Order matters (the in-place-rewrite ordering trap, same as M710): this script runs BEFORE M710's own
-- rollback, because M712 rewrote subscription_private.complete_subscription_cancel_refund IN PLACE on top
-- of M710's version. We first restore that function to M710's exact body (so it no longer references the
-- agent ledger), THEN drop the agent objects, and LAST restore the admin step-up action CHECK to its M710
-- definition (dropping 'agent_payout_mark_paid'). Running M710's rollback first would fail: it drops
-- subscription_refunds while M712's function body still reads it, and it cannot restore a function body it
-- never wrote. The agent_private schema IS dropped — M712 created it and nothing else lives in it.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 1. Restore subscription_private.complete_subscription_cancel_refund to M710's EXACT body (the documented
--    no-op reversal, reseller_reversal_minor = 0). CREATE OR REPLACE keeps M710's public wrapper valid
--    (the wrapper's body is unchanged by M712, so it is not touched here). This must come first so the
--    function stops referencing public.agent_commission_ledger before that table is dropped.
CREATE OR REPLACE FUNCTION subscription_private.complete_subscription_cancel_refund(
  p_request_id uuid,
  p_actor_id uuid,
  p_step_up_id uuid,
  p_provider_refund_reference text,
  p_provider_status text,
  p_succeeded boolean,
  p_now timestamptz DEFAULT clock_timestamp()
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_req public.subscription_refunds%ROWTYPE;
  v_new_status text;
BEGIN
  IF p_request_id IS NULL OR p_actor_id IS NULL OR p_step_up_id IS NULL OR p_succeeded IS NULL THEN
    RAISE EXCEPTION 'invalid_cancel_refund_completion';
  END IF;

  SELECT * INTO v_req FROM public.subscription_refunds WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cancel_refund_request_not_found';
  END IF;

  -- Idempotent replay: a terminal request returns its recorded outcome unchanged.
  IF v_req.status IN ('success', 'failed') THEN
    RETURN jsonb_build_object('completed', true, 'replayed', true,
      'request_id', v_req.id, 'status', v_req.status);
  END IF;

  v_new_status := CASE WHEN p_succeeded THEN 'success' ELSE 'failed' END;

  UPDATE public.subscription_refunds
     SET status = v_new_status,
         provider_refund_reference = p_provider_refund_reference,
         provider_status = p_provider_status,
         decided_by = p_actor_id,
         step_up_id = p_step_up_id,
         decided_at = p_now,
         -- F7 (documented no-op for subscriptions; see header): nothing to reverse today.
         reseller_reversal_minor = 0
   WHERE id = p_request_id
     AND status IN ('pending', 'provider_pending');

  RETURN jsonb_build_object('completed', true, 'replayed', false,
    'request_id', p_request_id, 'status', v_new_status);
END;
$$;
REVOKE ALL ON FUNCTION subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz) TO service_role;

-- 2. Public SECURITY INVOKER wrappers first (their SQL bodies carry no dependency link to
--    the private functions, so they are not dropped automatically and would otherwise be
--    left callable by service_role against a now-missing schema).
DROP FUNCTION IF EXISTS public.accrue_agent_commission(date);
DROP FUNCTION IF EXISTS public.generate_agent_payout(uuid,text);
DROP FUNCTION IF EXISTS public.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz);

-- 3. Agent SECURITY DEFINER functions, then the private schema (M712 created it; nothing else lives there).
DROP FUNCTION IF EXISTS agent_private.accrue_agent_commission(date);
DROP FUNCTION IF EXISTS agent_private.generate_agent_payout(uuid,text);
DROP FUNCTION IF EXISTS agent_private.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz);
DROP SCHEMA IF EXISTS agent_private;

-- 4. Agent tables, in FK-dependency order (payouts/ledger/link reference agents; link references businesses).
DROP TABLE IF EXISTS public.agent_payouts;
DROP TABLE IF EXISTS public.agent_commission_ledger;
DROP TABLE IF EXISTS public.business_agents;
DROP TABLE IF EXISTS public.agent_commission_settings;
DROP TABLE IF EXISTS public.agents;

-- 5. Restore the admin step-up action CHECK to its M710 definition (59 literals, i.e. without
--    'agent_payout_mark_paid'). Keeps 'subscription_cancel_refund', which M710 added.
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
    'subscription_cancel_refund'));

COMMIT;
