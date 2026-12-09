-- Rollback for M605 (Waaiio Delivery PR-4: pool riders, applications, documents, payout accounts and bank changes,
-- rider terms, rider earnings ledger). Apply as a reviewed migration, after the app is reverted (the app calls the
-- public.svc_wdr_* functions below and the admin step-up actions delivery_rider_bank_approve / delivery_rider_adjust / delivery_rider_approve).
--
-- What it does, in one transaction:
--   1. Drops every function M605 created (public.svc_wdr_* wrappers, private.wdr_* helpers and decision functions)
--      and the trigger pool_phone_change_mark on public.riders.
--   2. Drops the six M605 tables (their triggers, indexes and grants go with them). Data in them is lost: pool
--      status, applications, document rows, payout accounts, rider terms and earnings. Audit rows M605 wrote to
--      admin_audit_logs stay. Files already uploaded stay in the private bucket `rider-documents`: delete them with
--      the Storage API before running this if they must go.
--   3. Drops the storage policy "Service manages rider documents". The bucket row stays (private, service role only
--      through the Storage API); Supabase refuses direct deletes from storage tables.
--   4. Puts the step-up action CHECK back to the M603 list (fails if a delivery_rider_* step-up row exists: delete
--      those first; they are short-lived grants).
-- Order: roll back M605 before M603 (delivery_cities, delivery_operational_settings, the step-up CHECK) and before
-- M599 (riders, delivery_jobs): M605 has foreign keys to those tables.
-- Proof: on a replay without M605, applying M605 and then this file leaves every function (definition, ACL, owner),
-- column, constraint and trigger in public and private equal to before. The CI step "Waaiio Delivery PR-4 database
-- (M605)" checks it on PostgreSQL 17, and that M605 re-applies to the same catalog.

BEGIN;

DROP TRIGGER IF EXISTS pool_phone_change_mark ON public.riders;

DO $rollback$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = ANY (ARRAY['svc_wdr_add_document', 'svc_wdr_adjust_earning', 'svc_wdr_answer',
      'svc_wdr_bank_change_decide', 'svc_wdr_bank_change_reply', 'svc_wdr_bank_change_start', 'svc_wdr_decide',
      'svc_wdr_document_deleted', 'svc_wdr_duplicates', 'svc_wdr_document_for_view', 'svc_wdr_documents_due', 'svc_wdr_member_step', 'svc_wdr_nin_check',
      'svc_wdr_payout_account', 'svc_wdr_publish_terms', 'svc_wdr_record_earning', 'svc_wdr_set_status', 'svc_wdr_signup_bank', 'svc_wdr_start',
      'svc_wdr_submit', 'svc_wdr_whatsapp_state', 'svc_wdr_withdraw'])
  LOOP
    EXECUTE format('DROP FUNCTION %s', r.sig);
  END LOOP;
END
$rollback$;

-- Returns the rider_applications row type, so it goes before the table.
DROP FUNCTION IF EXISTS private.wdr_open_app(uuid, text, uuid);

DROP TABLE IF EXISTS public.rider_earnings;
DROP TABLE IF EXISTS public.rider_payout_accounts;
DROP TABLE IF EXISTS public.rider_documents;
DROP TABLE IF EXISTS public.rider_applications;
DROP TABLE IF EXISTS public.rider_terms;
DROP TABLE IF EXISTS public.rider_pool_members;

DO $rollback$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'private' AND p.proname = ANY (ARRAY['wdr_account_guard', 'wdr_add_document', 'wdr_adjust_earning',
      'wdr_answer', 'wdr_app_json', 'wdr_audit', 'wdr_bank_change_decide', 'wdr_bank_change_reply', 'wdr_bank_change_start',
      'wdr_decide', 'wdr_document_deleted', 'wdr_document_for_view', 'wdr_document_guard', 'wdr_documents_due',
      'wdr_duplicates', 'wdr_frozen', 'wdr_latest_terms', 'wdr_member_step', 'wdr_missing', 'wdr_nin_check',
      'wdr_payout_account', 'wdr_phone_changed', 'wdr_platform_on', 'wdr_pool_rider_offerable', 'wdr_publish_terms',
      'wdr_reason_ok', 'wdr_record_earning', 'wdr_set_status', 'wdr_signup_bank', 'wdr_start', 'wdr_submit', 'wdr_whatsapp_state',
      'wdr_withdraw'])
    ORDER BY p.proname
  LOOP
    EXECUTE format('DROP FUNCTION %s', r.sig);
  END LOOP;
END
$rollback$;

DROP POLICY IF EXISTS "Service manages rider documents" ON storage.objects;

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
    'refund_request_decide',
    'reply_topup','reply_rate_set','reply_rate_remove',
    'delivery_tariff_create','delivery_setting_change'
  ));

COMMIT;
