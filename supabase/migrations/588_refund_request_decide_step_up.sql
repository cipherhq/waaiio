-- M588: Step-up action for deciding customer refund requests (admin redesign
-- step 6 prerequisite; Owner decision 2026-12-04 "Yes, fix first"; coordinator
-- Option A and reservation 2026-12-05).
--
-- Rejecting a customer's refund request moves to a server route
-- (POST /api/admin/refund-requests/[id]/decide) that consumes a single-use
-- step-up bound to the action, the request and the decision (SEC-005), then
-- writes the audit entry. Approving stays on the admin refund route, whose
-- existing 'refund' step-up now also binds the request it approves.
--
-- §1. Step-up action 'refund_request_decide' added to the cumulative CHECK as
--     last redefined by M572 (every earlier action is kept, in order). No
--     other change: no table, column, function, grant or RLS policy.
-- §2. Verify: exactly one CHECK on action_type, and it allows every earlier
--     action plus the new one.
BEGIN;

-- §1
ALTER TABLE public.admin_step_up_authorizations
  DROP CONSTRAINT IF EXISTS admin_step_up_authorizations_action_type_check;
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

-- §2
DO $$
DECLARE
  v_count int;
  v_def text;
  v_action text;
BEGIN
  SELECT count(*), max(pg_get_constraintdef(oid)) INTO v_count, v_def
  FROM pg_constraint
  WHERE conrelid = 'public.admin_step_up_authorizations'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%action_type%';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'M588 verification FAILED: expected 1 action_type CHECK, found %', v_count;
  END IF;
  FOREACH v_action IN ARRAY ARRAY[
    'payout_approve','refund','customer_suspension','refund_debt_approve','debt_writeoff_approve','refund_request_decide'
  ] LOOP
    IF position(quote_literal(v_action) IN v_def) = 0 THEN
      RAISE EXCEPTION 'M588 verification FAILED: action % missing from %', v_action, v_def;
    END IF;
  END LOOP;
END $$;

COMMIT;
