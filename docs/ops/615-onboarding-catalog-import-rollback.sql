-- Reviewed rollback for M615. Revert importer app first. Never erase consent or provenance.
BEGIN;
-- Fence in-flight evidence/provenance writers before checking whether rollback is safe.
LOCK TABLE public.admin_onboarding_invites, public.services IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM public.admin_onboarding_invites WHERE catalog_imports <> '{}'::jsonb OR catalog_import_results <> '{}'::jsonb)
    OR EXISTS(SELECT 1 FROM public.services WHERE onboarding_catalog_import_id IS NOT NULL) THEN
    RAISE EXCEPTION 'M615 has durable import records. Retain schema and obtain an Owner-approved preservation plan.';
  END IF;
END $$;
DROP FUNCTION public.svc_abandon_onboarding_catalog(uuid,uuid,uuid);
DROP FUNCTION public.svc_commit_onboarding_catalog(uuid,uuid,uuid,jsonb);
DROP FUNCTION public.svc_prepare_onboarding_catalog(uuid,uuid,uuid,text,text,jsonb,jsonb,jsonb);
DROP TRIGGER z_guard_imported_service_readiness ON public.services;
DROP FUNCTION private.guard_imported_service_readiness();
DROP TRIGGER guard_onboarding_catalog_imports ON public.admin_onboarding_invites;
DROP FUNCTION private.guard_onboarding_catalog_imports();
ALTER TABLE public.services DROP COLUMN onboarding_catalog_import_id;
ALTER TABLE public.admin_onboarding_invites DROP COLUMN catalog_imports, DROP COLUMN catalog_import_results;
COMMIT;
