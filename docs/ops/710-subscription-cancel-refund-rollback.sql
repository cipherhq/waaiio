-- Rollback for migration 710 (subscription cancel-refund foundation, F18/S12 slice 6).
--
-- Reverses M710 to the exact pre-710 state. Safe to apply before enablement: M710 is inert (no
-- quarter/year term can be purchased yet), so no subscription_refunds row and no pending request exist to
-- be orphaned. Apply on a database whose newest migration is 710.
--
-- Order matters (the in-place-rewrite ordering trap): drop the public wrappers, then the private RPCs,
-- then the subscription_refunds table, and LAST restore the admin step-up action CHECK to its M688
-- definition (dropping 'subscription_cancel_refund'). The subscription_private schema is NOT dropped — it
-- pre-dates M710 (M505 created it) and other functions live in it.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 1. Public SECURITY INVOKER wrappers.
DROP FUNCTION IF EXISTS public.open_subscription_cancel_refund_request(uuid,uuid,uuid,uuid,numeric,timestamptz);
DROP FUNCTION IF EXISTS public.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz);

-- 2. Private SECURITY DEFINER RPCs.
DROP FUNCTION IF EXISTS subscription_private.open_subscription_cancel_refund_request(uuid,uuid,uuid,uuid,numeric,timestamptz);
DROP FUNCTION IF EXISTS subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz);

-- 3. The refund record table (its policy and indexes drop with it). Nothing FKs into it.
DROP TABLE IF EXISTS public.subscription_refunds;

-- 4. Restore the admin step-up action CHECK to its M688 definition (without subscription_cancel_refund).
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
    'genuine_group_member_invite','genuine_group_close','delivery_stop_clear','delivery_report_settings'));

COMMIT;
