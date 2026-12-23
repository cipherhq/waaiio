-- Rollback for migration 682 (Waaiio Verify enterprise addendum, slice A2).
--
-- Pristine-only. It refuses unless the Verify rollout is off and no enterprise group state has been
-- created through this authority layer, because dropping the only functions that can read or write
-- the M681 tables would otherwise strand live group data with no way to reach it.
--
-- It drops M682's 31 functions and restores the step-up action CHECK to its pre-M682 definition,
-- then proves that restoration by md5, so a replay of 682 lands on the identical catalog.
BEGIN;
SET LOCAL lock_timeout='5s';

DO $guard$
DECLARE enabled_now boolean; used bigint; feed_revision bigint;
BEGIN
  SELECT enabled INTO enabled_now FROM private.genuine_rollout_state_649 WHERE singleton FOR UPDATE;
  IF NOT FOUND OR enabled_now IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'M682 rollback requires disabled Verify rollout';
  END IF;
  SELECT (SELECT count(*) FROM private.genuine_groups_681)
       + (SELECT count(*) FROM private.genuine_group_contracts_681)
       + (SELECT count(*) FROM private.genuine_group_members_681)
       + (SELECT count(*) FROM private.genuine_group_links_681)
       + (SELECT count(*) FROM private.genuine_group_addons_681)
       + (SELECT count(*) FROM private.genuine_group_audit_681)
       + (SELECT count(*) FROM private.genuine_group_notices_681) INTO used;
  SELECT revision INTO feed_revision FROM private.genuine_feed_global_681 WHERE singleton;
  IF used <> 0 OR COALESCE(feed_revision,0) <> 0 THEN
    RAISE EXCEPTION 'M682 rollback requires unused enterprise group storage';
  END IF;
END;
$guard$;

DROP FUNCTION public.svc_genuine_group_scope_682(uuid,uuid);
DROP FUNCTION public.svc_genuine_group_link_expire_682(integer);
DROP FUNCTION public.svc_genuine_group_link_remove_682(uuid,uuid,text);
DROP FUNCTION public.svc_genuine_group_link_decide_682(uuid,uuid,boolean,text);
DROP FUNCTION public.svc_genuine_group_invite_accept_682(text,uuid,text);
DROP FUNCTION public.svc_genuine_group_member_set_682(uuid,uuid,text,text);
DROP FUNCTION public.svc_genuine_group_member_invite_682(uuid,uuid,text,text,text);
DROP FUNCTION public.svc_genuine_feed_global_set_682(uuid,boolean);
DROP FUNCTION public.svc_genuine_group_addon_set_682(uuid,uuid,uuid,text,boolean);
DROP FUNCTION public.svc_genuine_group_close_682(uuid,uuid);
DROP FUNCTION public.svc_genuine_group_link_request_682(uuid,uuid,uuid);
DROP FUNCTION public.svc_genuine_group_contract_set_682(uuid,uuid,uuid,boolean);
DROP FUNCTION public.svc_genuine_group_create_682(uuid,text,text);

DROP FUNCTION private.genuine_group_scope_682(uuid,uuid);
DROP FUNCTION private.genuine_group_link_expire_682(integer);
DROP FUNCTION private.genuine_group_link_remove_682(uuid,uuid,text);
DROP FUNCTION private.genuine_group_link_decide_682(uuid,uuid,boolean,text);
DROP FUNCTION private.genuine_group_invite_accept_682(text,uuid,text);
DROP FUNCTION private.genuine_group_member_set_682(uuid,uuid,text,text);
DROP FUNCTION private.genuine_group_member_invite_682(uuid,uuid,text,text,text);
DROP FUNCTION private.genuine_feed_global_set_682(uuid,boolean);
DROP FUNCTION private.genuine_group_addon_set_682(uuid,uuid,uuid,text,boolean);
DROP FUNCTION private.genuine_group_close_682(uuid,uuid);
DROP FUNCTION private.genuine_group_link_request_682(uuid,uuid,uuid);
DROP FUNCTION private.genuine_group_contract_set_682(uuid,uuid,uuid,boolean);
DROP FUNCTION private.genuine_group_create_682(uuid,text,text);

DROP FUNCTION private.genuine_group_open_682(uuid);
DROP FUNCTION private.genuine_group_last_admin_682(uuid,uuid);
DROP FUNCTION private.genuine_group_actor_682(uuid,uuid);
DROP FUNCTION private.genuine_group_notice_682(uuid,text,uuid,text,text);
DROP FUNCTION private.genuine_group_audit_682(uuid,text,uuid,text,uuid,uuid[]);

-- The step-up action list as M672 left it: M682's two names removed, every other name kept.
ALTER TABLE public.admin_step_up_authorizations DROP CONSTRAINT admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations ADD CONSTRAINT admin_step_up_authorizations_action_type_check CHECK (action_type IN (
    'payout_approve','payout_reject','payout_generate','payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject','reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension','business_status','channel_change_execute',
    'passkey_approve','passkey_remove','customer_suspension','admin_broadcast','subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout','payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve','refund_request_decide',
    'reply_topup','reply_rate_set','reply_rate_remove','delivery_tariff_create','delivery_setting_change','delivery_rider_bank_approve',
    'delivery_rider_adjust','delivery_rider_approve','delivery_refund','delivery_desk_action','late_payment_hand_close','late_payment_reclassify','late_payment_custody_correct',
    'titan_dva_test_configure','titan_dva_shop_enrollment','titan_dva_test_rollout','titan_dva_refund_reserve','titan_dva_test_authorize_held_recovery','titan_dva_test_reconcile_held','titan_dva_test_repair_confirmation'));

DO $restored$
BEGIN
  IF md5((SELECT pg_get_constraintdef(oid) FROM pg_constraint
          WHERE conrelid='public.admin_step_up_authorizations'::regclass
            AND conname='admin_step_up_authorizations_action_type_check'))
     IS DISTINCT FROM '0c9efa7656168d41bb5d6370c61e771a' THEN
    RAISE EXCEPTION 'M682 rollback did not restore the step-up action constraint exactly';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
             WHERE n.nspname IN ('public','private') AND p.proname LIKE '%\_682') THEN
    RAISE EXCEPTION 'M682 rollback left a _682 function behind';
  END IF;
END;
$restored$;

COMMIT;
