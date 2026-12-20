-- Roll back only an unused, disabled DVA foundation. Do not erase consent,
-- provider identity, dispatch or reservation history.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE private.dva_rollout_657, private.dva_shop_enrollment_657, private.dva_customer_allocations_657,
 private.dva_email_challenges_657, public.dva_consents, public.customer_virtual_accounts,
 private.virtual_account_seed_snapshots IN SHARE ROW EXCLUSIVE MODE;
DO $guard$
BEGIN
 IF EXISTS(SELECT 1 FROM private.dva_rollout_657 WHERE enabled OR provider_certified OR provider_integration_id IS NOT NULL)
 OR EXISTS(SELECT 1 FROM private.dva_shop_enrollment_657)
 OR EXISTS(SELECT 1 FROM private.dva_email_challenges_657)
 OR EXISTS(SELECT 1 FROM private.dva_customer_allocations_657)
 OR EXISTS(SELECT 1 FROM public.dva_consents)
 OR EXISTS(SELECT 1 FROM public.customer_virtual_accounts)
 OR EXISTS(SELECT 1 FROM private.virtual_account_seed_snapshots)
 THEN RAISE EXCEPTION 'M657 rollback requires pristine disabled DVA authority'; END IF;
END; $guard$;
DROP FUNCTION public.svc_dva_eligibility(uuid,uuid);
DROP FUNCTION public.svc_dva_issue_email_challenge(uuid,uuid,text,text,text);
DROP FUNCTION public.svc_dva_verify_email_challenge(uuid,uuid,text,uuid,text);
DROP FUNCTION public.svc_dva_begin(uuid,uuid,text,uuid,text,text,text,text,text);
DROP FUNCTION public.svc_dva_record_customer(uuid,uuid,uuid,text,text,text);
DROP FUNCTION public.svc_dva_record_assignment(uuid,uuid,uuid,text,bigint,text,bigint,text,text,text);
DROP FUNCTION public.svc_dva_read_account(uuid,uuid,text);
DROP FUNCTION public.svc_dva_withdraw(uuid,uuid,text,text,text,text);
DROP FUNCTION public.svc_dva_reconcile_identity(uuid,uuid,text,uuid);
DROP FUNCTION public.svc_dva_claim_provider_create(uuid,uuid,uuid,text);
DROP FUNCTION private.dva_claim_provider_create_657(uuid,uuid,uuid,text);
DROP FUNCTION private.dva_reconcile_identity_657(uuid,uuid,text,uuid);
DROP FUNCTION private.dva_withdraw_657(uuid,uuid,text,text,text,text);
DROP FUNCTION private.dva_read_account_657(uuid,uuid,text);
DROP FUNCTION private.dva_record_assignment_657(uuid,uuid,uuid,text,bigint,text,bigint,text,text,text);
DROP FUNCTION private.dva_record_customer_657(uuid,uuid,uuid,text,text,text);
DROP FUNCTION private.dva_begin_657(uuid,uuid,text,uuid,text,text,text,text,text);
DROP FUNCTION private.dva_verify_email_challenge_657(uuid,uuid,text,uuid,text);
DROP FUNCTION private.dva_issue_email_challenge_657(uuid,uuid,text,text,text);
DROP FUNCTION private.dva_eligibility_657(uuid,uuid);
DROP FUNCTION private.dva_phone_matches_657(uuid,text);
DROP FUNCTION private.dva_eligible_657(uuid,uuid);
DROP TABLE private.virtual_account_seed_snapshots;
DROP TABLE public.customer_virtual_accounts;
DROP TABLE public.dva_consents;
DROP TABLE private.dva_email_challenges_657;
DROP TABLE private.dva_customer_allocations_657;
DROP TABLE private.dva_shop_enrollment_657;
DROP TABLE private.dva_rollout_657;
COMMIT;
