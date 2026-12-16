-- Reviewed rollback for M622 (late payment part 4). Revert the L4 app first.
-- Never erases history: refused once any case was closed, reclassified, corrected
-- or acknowledged by M622, or any step-up row uses an M622 action.
BEGIN;
LOCK TABLE public.late_payments, public.late_payment_events, public.admin_step_up_authorizations IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.late_payment_events WHERE evidence_date IS NOT NULL OR role IN ('shop', 'admin'))
     OR EXISTS (SELECT 1 FROM public.late_payments WHERE state = 'closed_by_hand' OR customer_notice_claimed_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.admin_step_up_authorizations
                 WHERE action_type IN ('late_payment_hand_close', 'late_payment_reclassify', 'late_payment_custody_correct')) THEN
    RAISE EXCEPTION 'M622 has durable records. Retain schema and obtain an Owner-approved preservation plan.';
  END IF;
END $$;
DROP FUNCTION public.svc_late_payment_acknowledge(uuid, uuid, text, uuid);
DROP FUNCTION public.svc_late_payment_hand_close(uuid, text, text, date, text, uuid, text, uuid);
DROP FUNCTION public.svc_late_payment_reclassify(uuid, text, text, uuid, text, uuid);
DROP FUNCTION public.svc_late_payment_correct_custody(uuid, text, text, text, uuid, text, uuid);
DROP FUNCTION public.svc_late_payment_claim_customer_notice(uuid);
DROP FUNCTION public.svc_late_payment_stamp_customer_notice(uuid);
DROP FUNCTION private.late_payment_acknowledge(uuid, uuid, text, uuid);
DROP FUNCTION private.late_payment_hand_close(uuid, text, text, date, text, uuid, text, uuid);
DROP FUNCTION private.late_payment_reclassify(uuid, text, text, uuid, text, uuid);
DROP FUNCTION private.late_payment_correct_custody(uuid, text, text, text, uuid, text, uuid);
DROP FUNCTION private.late_payment_claim_customer_notice(uuid);
DROP FUNCTION private.late_payment_stamp_customer_notice(uuid);
DROP TRIGGER orders_late_payment_reopen_guard_622 ON public.orders;
DROP FUNCTION private.orders_late_payment_reopen_guard_622();
ALTER TABLE public.late_payment_events DROP COLUMN evidence_date;
ALTER TABLE public.late_payments DROP COLUMN customer_notice_attempts;
-- The step-up list as it was before M622: M617's when M617 is installed, else M609's.
ALTER TABLE public.admin_step_up_authorizations DROP CONSTRAINT admin_step_up_authorizations_action_type_check;
DO $$ BEGIN
  EXECUTE 'ALTER TABLE public.admin_step_up_authorizations ADD CONSTRAINT admin_step_up_authorizations_action_type_check
  CHECK (action_type IN (
    ''payout_approve'',''payout_reject'',''payout_generate'',
    ''payout_confirm_settlement'',''payout_force_settle'',
    ''provider_config'',''team_grant'',''team_revoke'',''impersonate'',''refund'',
    ''reseller_payout_approve'',''reseller_payout_reject'',
    ''reseller_payout_mark_paid'',''reseller_payout_generate'',
    ''commercial_config'',''messaging_config'',''messaging_suspension'',
    ''business_status'',''channel_change_execute'',
    ''passkey_approve'',''passkey_remove'',
    ''customer_suspension'',
    ''admin_broadcast'',
    ''subscription_admin_action'',
    ''signin_pause_clear'',''mfa_factor_remove'',''two_step_rollout'',
    ''payout_record_sent'',''payout_cancel_unsent'',''refund_record_outside'',''refund_outside_close'',
    ''refund_debt_approve'',''payout_release_withheld'',''debt_writeoff_prepare'',''debt_writeoff_approve'',
    ''refund_request_decide'',''reply_topup'',''reply_rate_set'',''reply_rate_remove'',
    ''delivery_tariff_create'',''delivery_setting_change'',
    ''delivery_rider_bank_approve'',''delivery_rider_adjust'',''delivery_rider_approve'',
    ''delivery_refund''' ||
    CASE WHEN to_regprocedure('private.wdj_events_frozen()') IS NOT NULL THEN ',''delivery_desk_action''' ELSE '' END || '))';
END $$;
COMMIT;
