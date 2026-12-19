-- Remove M654 only while Verify is disabled and this report authority unused.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $guard$
DECLARE enabled_now boolean;
BEGIN
 SELECT enabled INTO enabled_now FROM private.genuine_rollout_state_649 WHERE singleton FOR SHARE;
 IF NOT FOUND OR enabled_now IS DISTINCT FROM false THEN RAISE EXCEPTION 'M654 rollback requires disabled Verify'; END IF;
END; $guard$;
LOCK TABLE public.genuine_reports IN SHARE ROW EXCLUSIVE MODE;
DO $guard$
BEGIN
 IF EXISTS(SELECT 1 FROM public.genuine_reports) THEN RAISE EXCEPTION 'M654 rollback refused: report history exists'; END IF;
END; $guard$;
DROP FUNCTION IF EXISTS public.svc_genuine_submit_report_654(uuid,uuid,text,text,text,numeric,numeric);
DROP FUNCTION IF EXISTS private.genuine_submit_report_654(uuid,uuid,text,text,text,numeric,numeric);
DROP FUNCTION IF EXISTS public.svc_genuine_report_status_654(uuid,uuid,text);
DROP FUNCTION IF EXISTS private.genuine_report_status_654(uuid,uuid,text);
DROP FUNCTION IF EXISTS private.genuine_report_exists_654(public.genuine_check_events);
DROP FUNCTION IF EXISTS private.genuine_report_event_654(uuid,uuid,text);
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.genuine_reports TO service_role;
COMMIT;
