-- M560: Step-up actions for sign-in recovery and the two-step rollout (#1175,
-- Owner approval 2026-11-27; CTO decision D1 2026-11-28).
--
-- POST /api/admin/signin-recovery (clear a sign-in pause, F16; remove a lost
-- authenticator, F17) and the two-step rollout job (S21) consume a single-use
-- step-up bound to the action, target and every confirmed field (SEC-005).
--
-- §1. Step-up actions 'signin_pause_clear', 'mfa_factor_remove' and
--     'two_step_rollout' added to the cumulative CHECK as last redefined by
--     M553 (every earlier action is kept). No other change: no table, column,
--     function, grant or RLS policy.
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
    'signin_pause_clear','mfa_factor_remove','two_step_rollout'
  ));

COMMIT;
