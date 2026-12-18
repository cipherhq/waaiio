-- M650 rollback is limited to unused authority with no managed upload or later dependency.
BEGIN;
DO $empty$
BEGIN
 IF EXISTS(SELECT 1 FROM private.web_bank_upload_maintenance_650) OR EXISTS(SELECT 1 FROM private.web_bank_uploads_644)
   OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private','accounting_private','subscription_private')
       AND p.prosrc ~ 'web_bank_service_[a-z_]+_650|svc_web_bank_[a-z_]+_650|web_bank_upload_maintenance_650'
       AND p.proname NOT IN ('web_bank_storage_guard_644','web_bank_service_upload_admit_650','web_bank_service_late_funds_list_650','web_bank_service_proof_cleanup_claim_650','web_bank_service_proof_cleanup_complete_650','svc_web_bank_upload_admit_650','svc_web_bank_late_funds_list_650','svc_web_bank_proof_cleanup_claim_650','svc_web_bank_proof_cleanup_complete_650'))
 THEN RAISE EXCEPTION 'M650 rollback refused: durable upload authority or dependent function exists'; END IF;
END $empty$;
CREATE OR REPLACE FUNCTION private.web_bank_storage_guard_644()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_upload private.web_bank_uploads_644%ROWTYPE;
BEGIN
  IF TG_OP<>'INSERT' AND OLD.bucket_id='web-bank-proof' THEN
    -- Accepted evidence and admitted immutable uploads cannot be overwritten or
    -- deleted. Orphan cleanup requires a subsequent reviewed authority.
    RAISE EXCEPTION 'web_bank_proof_storage_immutable' USING ERRCODE='42501';
  END IF;
  IF TG_OP<>'DELETE' AND NEW.bucket_id='web-bank-proof' THEN
    PERFORM private.web_tender_require_rc_640();
    SELECT * INTO v_upload FROM private.web_bank_uploads_644 WHERE object_path=NEW.name FOR UPDATE;
    IF TG_OP<>'INSERT' OR NOT FOUND OR v_upload.expires_at<=clock_timestamp() OR v_upload.accepted_at IS NOT NULL
      OR EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id='web-bank-proof' AND o.name=NEW.name)
    THEN RAISE EXCEPTION 'web_bank_proof_storage_not_admitted' USING ERRCODE='42501'; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
DROP FUNCTION public.svc_web_bank_upload_admit_650(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer);
DROP FUNCTION private.web_bank_service_upload_admit_650(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer);
DROP FUNCTION public.svc_web_bank_late_funds_list_650(uuid,uuid,uuid,uuid,integer,timestamptz,uuid);
DROP FUNCTION private.web_bank_service_late_funds_list_650(uuid,uuid,uuid,uuid,integer,timestamptz,uuid);
DROP FUNCTION public.svc_web_bank_proof_cleanup_claim_650(uuid,integer);
DROP FUNCTION private.web_bank_service_proof_cleanup_claim_650(uuid,integer);
DROP FUNCTION public.svc_web_bank_proof_cleanup_complete_650(uuid,uuid,uuid,text,boolean);
DROP FUNCTION private.web_bank_service_proof_cleanup_complete_650(uuid,uuid,uuid,text,boolean);
GRANT EXECUTE ON FUNCTION private.web_bank_service_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) TO service_role;
DROP TABLE private.web_bank_upload_maintenance_650;
COMMIT;
