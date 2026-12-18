-- M642 rollback: remove dependent bot and worker/app code before running this file.
-- Retained v2 provenance is a hard refusal; never clear the marker to permit rollback.
-- Preserves all prior migration objects, ordinary promo attempts, and ceiling settings/audit.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE public.businesses IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.genuine_product_lines,
  public.genuine_upload_batches,
  public.genuine_item_codes,
  public.genuine_checker_records,
  public.genuine_check_events,
  public.genuine_reports,
  public.genuine_age_confirmations,
  public.genuine_line_daily_counts,
  public.genuine_business_daily_counts,
  public.genuine_phone_hours,
  public.genuine_business_hours,
  public.genuine_notices,
  public.genuine_silent_misses,
  public.genuine_brand_capacity,
  public.genuine_batch_jobs,
  public.genuine_validation_rows,
  public.genuine_void_jobs,
  public.genuine_export_jobs,
  public.genuine_export_parts,
  public.genuine_export_link_audit IN ACCESS EXCLUSIVE MODE;
LOCK TABLE storage.objects IN SHARE ROW EXCLUSIVE MODE;

LOCK TABLE private.genuine_v2_use_642 IN ACCESS EXCLUSIVE MODE;
DO $m642_rollback$
DECLARE f record;
BEGIN
  IF EXISTS(SELECT 1 FROM private.genuine_v2_use_642)
     OR EXISTS(SELECT 1 FROM public.genuine_product_lines)
     OR EXISTS(SELECT 1 FROM public.genuine_upload_batches)
     OR EXISTS(SELECT 1 FROM public.genuine_item_codes)
     OR EXISTS(SELECT 1 FROM public.genuine_checker_records)
     OR EXISTS(SELECT 1 FROM public.genuine_check_events)
     OR EXISTS(SELECT 1 FROM public.genuine_reports)
     OR EXISTS(SELECT 1 FROM public.genuine_age_confirmations)
     OR EXISTS(SELECT 1 FROM public.genuine_line_daily_counts)
     OR EXISTS(SELECT 1 FROM public.genuine_business_daily_counts)
     OR EXISTS(SELECT 1 FROM public.genuine_phone_hours)
     OR EXISTS(SELECT 1 FROM public.genuine_business_hours)
     OR EXISTS(SELECT 1 FROM public.genuine_notices)
     OR EXISTS(SELECT 1 FROM public.genuine_silent_misses)
     OR EXISTS(SELECT 1 FROM public.genuine_brand_capacity)
     OR EXISTS(SELECT 1 FROM public.genuine_batch_jobs)
     OR EXISTS(SELECT 1 FROM public.genuine_validation_rows)
     OR EXISTS(SELECT 1 FROM public.genuine_void_jobs)
     OR EXISTS(SELECT 1 FROM public.genuine_export_jobs)
     OR EXISTS(SELECT 1 FROM public.genuine_export_parts)
     OR EXISTS(SELECT 1 FROM public.genuine_export_link_audit)
     OR EXISTS(SELECT 1 FROM storage.objects WHERE bucket_id IN ('genuine-imports','genuine-exports'))
     OR EXISTS(SELECT 1 FROM public.promo_verification_attempts WHERE metadata->>'source'='genuine_check') THEN
    RAISE EXCEPTION 'M642 rollback refused: durable Verify use or provenance exists';
  END IF;
  IF has_function_privilege('service_role','private.genuine_check(uuid,text,text,text,text,text,text)','EXECUTE')
     OR has_function_privilege('service_role','public.svc_genuine_check(uuid,text,text,text,text,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'M642 rollback refused: obsolete authority unexpectedly callable';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='private'
    AND p.proname LIKE 'genuine_%_641' AND has_function_privilege('service_role',p.oid,'EXECUTE')) THEN
    RAISE EXCEPTION 'M642 rollback refused: later Verify authority must be removed first';
  END IF;
  FOR f IN SELECT p.oid, p.proowner, p.prosecdef, p.proconfig, p.prosrc, n.nspname
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE p.oid IN ('private.genuine_check(uuid,text,text,text,text,text,text)'::regprocedure,
                      'public.svc_genuine_check(uuid,text,text,text,text,text,text)'::regprocedure) LOOP
    IF pg_get_userbyid(f.proowner)<>'postgres'
       OR (f.nspname='private' AND (NOT f.prosecdef OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""']
           OR encode(sha256(convert_to(f.prosrc,'UTF8')),'hex')<>'65c1b2c6c59e27f3ec56b2bb28e0bd7de8bed863bebff7eabfc4f88f6b5a9e0a'))
       OR (f.nspname='public' AND (f.prosecdef OR f.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
           OR encode(sha256(convert_to(f.prosrc,'UTF8')),'hex')<>'ff7acc9811e44ea89c7d6b3cdbb6f4d8ee2784188f97a109831a20dfcdfdda4b'))
       OR EXISTS(SELECT 1 FROM aclexplode(COALESCE((SELECT proacl FROM pg_proc WHERE oid=f.oid),acldefault('f',f.proowner))) a
                 WHERE a.grantee NOT IN (f.proowner,'service_role'::regrole) OR a.is_grantable) THEN
      RAISE EXCEPTION 'M642 predecessor function attributes differ';
    END IF;
  END LOOP;
END $m642_rollback$;
DROP TRIGGER genuine_mark_line_use_642 ON public.genuine_product_lines;
DROP TRIGGER genuine_mark_batch_use_642 ON public.genuine_upload_batches;
DROP FUNCTION public.svc_genuine_check_v2(uuid,text,text,text,text,text,text,text);
DROP FUNCTION private.genuine_check_v2(uuid,text,text,text,text,text,text,text);
DROP FUNCTION private.genuine_check_answer_v2(text,uuid,uuid,boolean);
DROP FUNCTION private.genuine_mark_managed_use_642();
DROP FUNCTION private.genuine_mark_v2_use();
DROP TABLE private.genuine_v2_use_642;
GRANT EXECUTE ON FUNCTION private.genuine_check(uuid,text,text,text,text,text,text),public.svc_genuine_check(uuid,text,text,text,text,text,text) TO service_role;
COMMIT;
