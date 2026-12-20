-- Revert the M663 application first. Refuse rollback after any durable notice.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.late_payments,public.dva_late_notices,public.virtual_account_refunds,private.dva_notice_claims_663
  IN SHARE ROW EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS(SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled)
    OR EXISTS(SELECT 1 FROM public.dva_late_notices)
    OR EXISTS(SELECT 1 FROM private.dva_notice_claims_663)
  THEN RAISE EXCEPTION 'M663 rollback requires inactive notice authority and no durable DVA notice records'; END IF;
END
$guard$;
DROP FUNCTION public.svc_dva_w30_list(integer);
DROP FUNCTION public.svc_dva_notice_candidates(integer,boolean);
DROP FUNCTION public.svc_dva_notice_stamp(uuid,text,uuid);
DROP FUNCTION public.svc_dva_notice_dispatch(uuid,text,uuid);
DROP FUNCTION public.svc_dva_notice_claim(uuid,text,text,bigint,boolean);
DROP FUNCTION public.svc_dva_notice_dashboard(uuid);
DROP TRIGGER dva_notice_verified_return_663 ON public.virtual_account_refunds;
DROP TRIGGER dva_notice_seed_663 ON public.dva_late_notices;
DROP FUNCTION private.dva_notice_verified_return_663();
DROP FUNCTION private.dva_notice_seed_663();
DROP TABLE private.dva_notice_claims_663;
ALTER TABLE public.dva_late_notices
  DROP CONSTRAINT dva_notice_dashboard_once_663,
  DROP COLUMN w22b_alert_id,
  DROP COLUMN w11b_outcome,
  DROP CONSTRAINT dva_late_notices_w11a_outcome_check,
  ADD CONSTRAINT dva_late_notices_w11a_outcome_check CHECK (w11a_outcome IN ('sent','not_due','not_eligible','expired','not_told'));
COMMIT;
