-- M656 rollback is permitted only before durable notification activity.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $guard$
DECLARE enabled boolean;
BEGIN
 SELECT s.enabled INTO enabled FROM private.genuine_rollout_state_649 s WHERE singleton FOR UPDATE;
 IF NOT FOUND OR enabled IS DISTINCT FROM false THEN RAISE EXCEPTION 'M656 rollback requires disabled Verify rollout'; END IF;
END; $guard$;
LOCK TABLE public.genuine_business_hours IN SHARE ROW EXCLUSIVE MODE;
DO $guard$
BEGIN
 IF EXISTS(SELECT 1 FROM private.genuine_ceiling_events_656) OR EXISTS(SELECT 1 FROM private.genuine_ceiling_outbox_656) THEN RAISE EXCEPTION 'M656 rollback requires unused ceiling authority'; END IF;
END; $guard$;
DROP TRIGGER genuine_capture_ceiling_656 ON public.genuine_business_hours;
DROP FUNCTION public.svc_genuine_ceiling_claim_656(boolean);
DROP FUNCTION private.genuine_ceiling_claim_656(boolean);
DROP FUNCTION public.svc_genuine_ceiling_dispatch_656(uuid,uuid,boolean);
DROP FUNCTION private.genuine_ceiling_dispatch_656(uuid,uuid,boolean);
DROP FUNCTION public.svc_genuine_ceiling_finish_656(uuid,uuid,text,text);
DROP FUNCTION private.genuine_ceiling_finish_656(uuid,uuid,text,text);
DROP FUNCTION public.svc_genuine_ceiling_cleanup_656(integer);
DROP FUNCTION private.genuine_ceiling_cleanup_656(integer);
DROP FUNCTION private.genuine_capture_ceiling_656();
DROP FUNCTION private.genuine_ceiling_owner_email_656(uuid,uuid);
DROP TABLE private.genuine_ceiling_outbox_656,private.genuine_ceiling_events_656;
COMMIT;
