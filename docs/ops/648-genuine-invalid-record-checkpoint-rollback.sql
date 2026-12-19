-- Remove dependent application code first; rollback only unused inactive Verify.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $rollback$
BEGIN
  IF NOT private.genuine_discard_unused_648() THEN RAISE EXCEPTION 'M648 rollback refused: Verify has durable use or activation'; END IF;
END $rollback$;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_batch_context_646(uuid,uuid),public.svc_genuine_worker_batch_context_646(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_validate_chunk_646(uuid,uuid,integer,bigint,bigint,jsonb),public.svc_genuine_worker_validate_chunk_646(uuid,uuid,integer,bigint,bigint,jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_finish_validation_646(uuid,uuid,text),public.svc_genuine_worker_finish_validation_646(uuid,uuid,text) TO service_role;
DROP FUNCTION public.svc_genuine_worker_batch_context_648(uuid, uuid);
DROP FUNCTION private.genuine_service_worker_batch_context_648(uuid, uuid);
DROP FUNCTION public.svc_genuine_worker_validate_chunk_648(uuid, uuid, integer, bigint, bigint, jsonb);
DROP FUNCTION private.genuine_service_worker_validate_chunk_648(uuid, uuid, integer, bigint, bigint, jsonb);
DROP FUNCTION public.svc_genuine_worker_finish_validation_648(uuid, uuid, text);
DROP FUNCTION private.genuine_service_worker_finish_validation_648(uuid, uuid, text);
DROP FUNCTION public.svc_genuine_worker_discard_progress_648(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean);
DROP FUNCTION private.genuine_service_worker_discard_progress_648(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean);
DROP FUNCTION private.genuine_discard_unused_648();
ALTER TABLE public.genuine_batch_jobs DROP CONSTRAINT genuine_discard_checkpoint_648,
  DROP COLUMN discard_reason,DROP COLUMN discard_state,DROP COLUMN discard_offset,DROP COLUMN discard_record_start;
COMMIT;
