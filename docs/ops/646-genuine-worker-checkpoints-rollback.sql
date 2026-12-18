-- Remove dependent application code before executing on pristine unused Verify only.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $rollback$
BEGIN
  IF NOT private.genuine_worker_unused_646() THEN RAISE EXCEPTION 'M646 rollback refused: Verify has durable use or activation'; END IF;
END $rollback$;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_validate_chunk_645(uuid,uuid,integer,bigint,bigint,jsonb),public.svc_genuine_worker_validate_chunk_645(uuid,uuid,integer,bigint,bigint,jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_finish_validation_645(uuid,uuid,text),public.svc_genuine_worker_finish_validation_645(uuid,uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_complete_batch_645(uuid,uuid,text),public.svc_genuine_worker_complete_batch_645(uuid,uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_batch_context_645(uuid,uuid),public.svc_genuine_worker_batch_context_645(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_complete_645(uuid,uuid,text,bigint),public.svc_genuine_worker_export_complete_645(uuid,uuid,text,bigint) TO service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_cleanup_645(uuid,uuid,integer,boolean),public.svc_genuine_worker_export_cleanup_645(uuid,uuid,integer,boolean) TO service_role;
DROP FUNCTION public.svc_genuine_worker_batch_context_646(uuid, uuid);
DROP FUNCTION private.genuine_service_worker_batch_context_646(uuid, uuid);
DROP FUNCTION public.svc_genuine_worker_validate_chunk_646(uuid, uuid, integer, bigint, bigint, jsonb);
DROP FUNCTION private.genuine_service_worker_validate_chunk_646(uuid, uuid, integer, bigint, bigint, jsonb);
DROP FUNCTION public.svc_genuine_worker_source_hash_checkpoint_646(uuid, uuid, text, text, bigint, bigint, text, text);
DROP FUNCTION private.genuine_service_worker_source_hash_checkpoint_646(uuid, uuid, text, text, bigint, bigint, text, text);
DROP FUNCTION public.svc_genuine_worker_finish_validation_646(uuid, uuid, text);
DROP FUNCTION private.genuine_service_worker_finish_validation_646(uuid, uuid, text);
DROP FUNCTION public.svc_genuine_worker_complete_batch_646(uuid, uuid, text);
DROP FUNCTION private.genuine_service_worker_complete_batch_646(uuid, uuid, text);
DROP FUNCTION public.svc_genuine_list_batches_646(uuid, uuid, uuid, uuid, integer);
DROP FUNCTION private.genuine_service_list_batches_646(uuid, uuid, uuid, uuid, integer);
DROP FUNCTION public.svc_genuine_worker_export_assembly_context_646(uuid, uuid);
DROP FUNCTION private.genuine_service_worker_export_assembly_context_646(uuid, uuid);
DROP FUNCTION public.svc_genuine_worker_prepare_assembly_646(uuid, uuid);
DROP FUNCTION private.genuine_service_worker_prepare_assembly_646(uuid, uuid);
DROP FUNCTION public.svc_genuine_worker_begin_assembly_646(uuid, uuid, text, bigint);
DROP FUNCTION private.genuine_service_worker_begin_assembly_646(uuid, uuid, text, bigint);
DROP FUNCTION public.svc_genuine_worker_advance_assembly_646(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint);
DROP FUNCTION private.genuine_service_worker_advance_assembly_646(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint);
DROP FUNCTION public.svc_genuine_worker_verify_assembly_646(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text);
DROP FUNCTION private.genuine_service_worker_verify_assembly_646(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text);
DROP FUNCTION public.svc_genuine_worker_export_finish_646(uuid, uuid, text, bigint);
DROP FUNCTION private.genuine_service_worker_export_finish_646(uuid, uuid, text, bigint);
DROP FUNCTION public.svc_genuine_worker_export_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean);
DROP FUNCTION private.genuine_service_worker_export_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean);
DROP FUNCTION public.svc_genuine_worker_export_cleanup_646(uuid, uuid, integer, boolean);
DROP FUNCTION private.genuine_service_worker_export_cleanup_646(uuid, uuid, integer, boolean);
DROP FUNCTION public.svc_genuine_worker_claim_orphan_assembly_646();
DROP FUNCTION private.genuine_service_worker_claim_orphan_assembly_646();
DROP FUNCTION public.svc_genuine_worker_orphan_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean);
DROP FUNCTION private.genuine_service_worker_orphan_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean);
DROP FUNCTION public.svc_genuine_worker_export_cleanup_manifest_chunk_646(uuid, uuid);
DROP FUNCTION private.genuine_service_worker_export_cleanup_manifest_chunk_646(uuid, uuid);
DROP FUNCTION public.svc_genuine_upload_status_646(uuid, uuid, uuid, uuid);
DROP FUNCTION private.genuine_service_upload_status_646(uuid, uuid, uuid, uuid);
DROP FUNCTION private.genuine_worker_unused_646();
DROP FUNCTION private.genuine_export_cursor_646(public.genuine_export_jobs,integer,bigint,integer,bigint,bigint);
DROP FUNCTION private.genuine_export_manifest_bytes_646(public.genuine_export_jobs);
DROP FUNCTION private.genuine_export_cleanup_ready_646(public.genuine_export_jobs);
DROP FUNCTION private.genuine_export_ready_646(public.genuine_export_jobs);
DROP FUNCTION private.genuine_export_lease_646(public.genuine_export_jobs,uuid);
DROP FUNCTION private.genuine_merge_errors_646(jsonb,jsonb);
DROP FUNCTION private.genuine_hash_step_646(bigint,bigint,text,text);
DROP TRIGGER genuine_export_duty_insert_646 ON public.genuine_export_jobs;
DROP TRIGGER genuine_export_duty_delete_646 ON public.genuine_export_jobs;
DROP FUNCTION private.genuine_export_duty_646();
DROP TABLE private.genuine_export_assembly_646;
ALTER TABLE public.genuine_batch_jobs DROP CONSTRAINT genuine_scan_checkpoint_646,
  DROP COLUMN insert_hash_digest,DROP COLUMN insert_hash_state_hex,DROP COLUMN insert_hash_offset,
  DROP COLUMN scan_hash_digest,DROP COLUMN scan_hash_state_hex,DROP COLUMN scan_hash_offset,
  DROP COLUMN scan_errors,DROP COLUMN scan_error_count,DROP COLUMN scan_byte,DROP COLUMN scan_cursor;
COMMIT;
