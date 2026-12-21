-- M670 pristine-only rollback. Keep all durable notice history once used.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE private.dva_ready_notices_670 IN ACCESS EXCLUSIVE MODE;
DO $rollback$
BEGIN
 IF EXISTS (SELECT 1 FROM private.dva_ready_notices_670) THEN
   RAISE EXCEPTION 'M670 notice history exists; disable dispatch and retain the compatible migration';
 END IF;
END $rollback$;
DROP FUNCTION public.svc_dva_ready_prompt(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid);
DROP FUNCTION private.dva_ready_prompt_670(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid);
DROP FUNCTION public.svc_dva_ready_prompt_done(uuid,uuid);
DROP FUNCTION private.dva_ready_prompt_done_670(uuid,uuid);
DROP FUNCTION public.svc_dva_ready_candidates(bigint,integer);
DROP FUNCTION private.dva_ready_candidates_670(bigint,integer);
DROP FUNCTION public.svc_dva_ready_claim(uuid,uuid,uuid,text,bigint,uuid,text,text);
DROP FUNCTION private.dva_ready_claim_670(uuid,uuid,uuid,text,bigint,uuid,text,text);
DROP FUNCTION public.svc_dva_ready_dispatch(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid);
DROP FUNCTION private.dva_ready_dispatch_670(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid);
DROP FUNCTION public.svc_dva_ready_finish(uuid,uuid,text,text);
DROP FUNCTION private.dva_ready_finish_670(uuid,uuid,text,text);
DROP FUNCTION private.dva_ready_context_670(uuid,uuid,uuid,text,bigint,uuid,text,text);
DROP TABLE private.dva_ready_notices_670;
COMMIT;
