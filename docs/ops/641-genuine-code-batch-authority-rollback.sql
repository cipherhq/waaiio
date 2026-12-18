-- M641 rollback while inert only. Revert any later Verify migration and app first.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE public.businesses IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.genuine_product_lines,public.genuine_upload_batches,public.genuine_item_codes,
  public.genuine_brand_capacity,public.genuine_batch_jobs,public.genuine_validation_rows,public.genuine_void_jobs,
  public.genuine_export_jobs,public.genuine_export_parts,public.genuine_export_link_audit IN ACCESS EXCLUSIVE MODE;
LOCK TABLE storage.objects,storage.buckets IN SHARE ROW EXCLUSIVE MODE;
DO $m641_rollback$
BEGIN
 IF to_regprocedure('public.svc_genuine_check_v2(uuid,text,text,text,text,text,text,text)') IS NOT NULL THEN
   RAISE EXCEPTION 'M641 rollback refused: roll back M642 first';
 END IF;
 IF EXISTS(SELECT 1 FROM public.genuine_product_lines) OR EXISTS(SELECT 1 FROM public.genuine_upload_batches)
    OR EXISTS(SELECT 1 FROM public.genuine_item_codes) OR EXISTS(SELECT 1 FROM public.genuine_check_events)
    OR EXISTS(SELECT 1 FROM public.genuine_brand_capacity) OR EXISTS(SELECT 1 FROM public.genuine_batch_jobs)
    OR EXISTS(SELECT 1 FROM public.genuine_validation_rows) OR EXISTS(SELECT 1 FROM public.genuine_void_jobs)
    OR EXISTS(SELECT 1 FROM public.genuine_export_jobs) OR EXISTS(SELECT 1 FROM public.genuine_export_parts)
    OR EXISTS(SELECT 1 FROM public.genuine_export_link_audit)
    OR EXISTS(SELECT 1 FROM storage.objects WHERE bucket_id IN ('genuine-imports','genuine-exports')) THEN
   RAISE EXCEPTION 'M641 rollback refused: durable Verify state exists';
 END IF;
 IF NOT has_function_privilege('service_role','public.svc_genuine_check(uuid,text,text,text,text,text,text)','EXECUTE')
    OR NOT has_function_privilege('service_role','private.genuine_check(uuid,text,text,text,text,text,text)','EXECUTE')
    OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='private'
      AND p.proname LIKE 'genuine_%_641' AND has_function_privilege('service_role',p.oid,'EXECUTE')) THEN
   RAISE EXCEPTION 'M641 rollback refused: later Verify authority must be removed first';
 END IF;
END $m641_rollback$;
DROP POLICY "Browser denies genuine job objects" ON storage.objects;
DROP POLICY "Service manages genuine job objects" ON storage.objects;
DELETE FROM storage.buckets WHERE id IN ('genuine-imports','genuine-exports');
DROP TRIGGER genuine_export_owner_revision_641 ON public.businesses;
DROP FUNCTION private.genuine_export_owner_revision_641();
DROP TRIGGER genuine_managed_item_641 ON public.genuine_item_codes;
DROP TRIGGER genuine_managed_batch_641 ON public.genuine_upload_batches;
DROP TRIGGER genuine_managed_line_641 ON public.genuine_product_lines;
DROP FUNCTION private.genuine_export_cleanup_641(uuid,uuid,integer,boolean);
DROP FUNCTION private.genuine_export_fail_641(uuid,uuid);
DROP FUNCTION private.genuine_export_audit_link_641(uuid,uuid,uuid,timestamptz);
DROP FUNCTION private.genuine_export_complete_641(uuid,uuid,text,bigint);
DROP FUNCTION private.genuine_export_commit_part_641(uuid,uuid,uuid,uuid,integer,text,bigint);
DROP FUNCTION private.genuine_export_page_641(uuid,uuid,uuid);
DROP FUNCTION private.genuine_export_members_641(public.genuine_export_jobs);
DROP FUNCTION private.genuine_claim_export_641();
DROP FUNCTION private.genuine_export_owner_641(public.genuine_export_jobs);
DROP FUNCTION private.genuine_lock_export_641(uuid);
DROP FUNCTION private.genuine_request_export_641(uuid,uuid,uuid,uuid,uuid);
DROP FUNCTION private.genuine_void_chunk_641(uuid,uuid,uuid);
DROP FUNCTION private.genuine_claim_void_641();
DROP FUNCTION private.genuine_void_item_641(uuid,uuid,uuid,uuid,uuid);
DROP FUNCTION private.genuine_void_batch_641(uuid,uuid,uuid,uuid);
DROP FUNCTION private.genuine_void_line_641(uuid,uuid,uuid,bigint,boolean);
DROP FUNCTION private.genuine_cleanup_batch_641(uuid,uuid,boolean);
DROP FUNCTION private.genuine_fail_batch_641(uuid,uuid,text,integer,jsonb);
DROP FUNCTION private.genuine_complete_batch_641(uuid,uuid,text);
DROP FUNCTION private.genuine_insert_chunk_641(uuid,uuid,integer,bigint,bigint,jsonb);
DROP FUNCTION private.genuine_finish_validation_641(uuid,uuid,text);
DROP FUNCTION private.genuine_validate_chunk_641(uuid,uuid,integer,bigint,bigint,jsonb);
DROP FUNCTION private.genuine_claim_batch_641();
DROP FUNCTION private.genuine_finalize_upload_641(uuid,uuid,uuid,bigint,text);
DROP FUNCTION private.genuine_job_publishable_641(public.genuine_batch_jobs);
DROP FUNCTION private.genuine_job_current_641(public.genuine_batch_jobs,uuid);
DROP FUNCTION private.genuine_lock_batch_641(uuid);
DROP FUNCTION private.genuine_admit_batch_641(uuid,uuid,uuid,uuid,text,integer);
DROP FUNCTION private.genuine_edit_line_641(uuid,uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean);
DROP FUNCTION private.genuine_create_line_641(uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean);
DROP FUNCTION private.genuine_managed_rows_guard_641();
DROP FUNCTION private.genuine_grant_641(uuid);
DROP FUNCTION private.genuine_actor_641(uuid,uuid,boolean);
DROP FUNCTION private.genuine_lock_brand_641(uuid);
DROP FUNCTION private.genuine_rc_641();

DROP TABLE public.genuine_export_link_audit;
DROP TABLE public.genuine_export_parts;
DROP TABLE public.genuine_export_jobs;
DROP TABLE public.genuine_void_jobs;
DROP TABLE public.genuine_validation_rows;
DROP TABLE public.genuine_batch_jobs;
DROP TABLE public.genuine_brand_capacity;
DROP INDEX public.genuine_item_line_keyset_641;
DROP INDEX public.genuine_batch_generation_lookup_641;
DROP INDEX public.genuine_batch_completion_641;
ALTER TABLE public.genuine_upload_batches DROP CONSTRAINT genuine_batch_generation_641,
  DROP COLUMN completion_sequence,DROP COLUMN admitted_generation;
ALTER TABLE public.genuine_product_lines DROP CONSTRAINT genuine_line_authority_641,
  DROP COLUMN contract_admitted_by,DROP COLUMN contract_admitted_at,DROP COLUMN admission_generation,DROP COLUMN best_before_precision;
COMMIT;
