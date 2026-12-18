-- M655 may roll back only before collecting dashboard, flag or job history.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $guard$
DECLARE enabled boolean;
BEGIN
 SELECT s.enabled INTO enabled FROM private.genuine_rollout_state_649 s WHERE singleton FOR UPDATE;
 IF NOT FOUND OR enabled THEN RAISE EXCEPTION 'M655 rollback requires disabled Verify rollout'; END IF;
 IF EXISTS(SELECT 1 FROM private.genuine_dashboard_audit_655) OR EXISTS(SELECT 1 FROM private.genuine_flag_events_655)
   OR EXISTS(SELECT 1 FROM private.genuine_digest_jobs_655) OR EXISTS(SELECT 1 FROM private.genuine_retention_runs_655) THEN
   RAISE EXCEPTION 'M655 rollback requires unused dashboard authority'; END IF;
END;
$guard$;
DROP TRIGGER genuine_capture_flag_655 ON public.genuine_item_codes;
DROP FUNCTION public.svc_genuine_dashboard_counts_655(uuid,uuid,uuid);
DROP FUNCTION private.genuine_dashboard_counts_655(uuid,uuid,uuid);
DROP FUNCTION public.svc_genuine_dashboard_flags_655(uuid,uuid,timestamptz,uuid,integer);
DROP FUNCTION private.genuine_dashboard_flags_655(uuid,uuid,timestamptz,uuid,integer);
DROP FUNCTION public.svc_genuine_dashboard_reports_655(uuid,uuid,timestamptz,uuid,integer);
DROP FUNCTION private.genuine_dashboard_reports_655(uuid,uuid,timestamptz,uuid,integer);
DROP FUNCTION public.svc_genuine_contact_655(uuid,uuid,uuid);
DROP FUNCTION private.genuine_dashboard_contact_655(uuid,uuid,uuid);
DROP FUNCTION public.svc_genuine_flag_action_655(uuid,uuid,uuid,timestamptz,text);
DROP FUNCTION private.genuine_dashboard_flag_action_655(uuid,uuid,uuid,timestamptz,text);
DROP FUNCTION public.svc_genuine_data_export_655(uuid,uuid,text,timestamptz,uuid,integer);
DROP FUNCTION private.genuine_dashboard_data_export_655(uuid,uuid,text,timestamptz,uuid,integer);
DROP FUNCTION public.svc_genuine_admin_month_655(uuid,uuid,date);
DROP FUNCTION private.genuine_dashboard_admin_month_655(uuid,uuid,date);
DROP FUNCTION public.svc_genuine_admin_ceiling_655(uuid,uuid,integer);
DROP FUNCTION private.genuine_dashboard_admin_ceiling_655(uuid,uuid,integer);
DROP FUNCTION public.svc_genuine_digest_claim_655();
DROP FUNCTION private.genuine_digest_claim_655();
DROP FUNCTION public.svc_genuine_digest_rows_655(uuid,uuid,timestamptz,uuid,integer);
DROP FUNCTION private.genuine_digest_rows_655(uuid,uuid,timestamptz,uuid,integer);
DROP FUNCTION public.svc_genuine_digest_dispatch_655(uuid,uuid);
DROP FUNCTION private.genuine_digest_dispatch_655(uuid,uuid);
DROP FUNCTION public.svc_genuine_digest_finish_655(uuid,uuid,text,text);
DROP FUNCTION private.genuine_digest_finish_655(uuid,uuid,text,text);
DROP FUNCTION public.svc_genuine_retention_step_655(integer);
DROP FUNCTION private.genuine_retention_step_655(integer);
DROP FUNCTION private.genuine_dashboard_access_655(uuid,uuid,boolean);
DROP FUNCTION private.genuine_dashboard_admin_655(uuid);
DROP FUNCTION private.genuine_capture_flag_655();
DROP FUNCTION private.genuine_digest_clock_655(text,timestamptz);
DROP FUNCTION private.genuine_digest_eligible_655(uuid,uuid);
DROP FUNCTION private.genuine_dashboard_dependency_655();
DROP INDEX public.genuine_dashboard_events_655;
DROP INDEX public.genuine_retention_reports_655;
DROP TABLE private.genuine_retention_runs_655,private.genuine_digest_jobs_655,private.genuine_flag_events_655,private.genuine_dashboard_audit_655;
GRANT EXECUTE ON FUNCTION private.genuine_set_not_found_ceiling(uuid,uuid,integer),public.svc_genuine_set_not_found_ceiling(uuid,uuid,integer) TO service_role;
COMMIT;
