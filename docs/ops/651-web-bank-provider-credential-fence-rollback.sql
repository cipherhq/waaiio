-- M651 rollback only before any managed card attestation and later authority.
BEGIN;
DO $empty$
BEGIN
 IF EXISTS(SELECT 1 FROM private.web_bank_card_credential_fences_651) OR EXISTS(SELECT 1 FROM private.web_bank_card_routes_647)
   OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private','accounting_private','subscription_private')
      AND p.prosrc ~ 'web_bank_(service_card_[a-z_]+_651|attested_route_651|frozen_route_651|card_credential_fences_651|revision_651)|svc_web_bank_card_[a-z_]+_651'
      AND p.proname NOT IN ('web_bank_service_card_prepare_651','web_bank_service_card_dispatch_651','web_bank_service_card_context_651','web_bank_attested_route_651','web_bank_frozen_route_651','web_bank_credential_revision_651','svc_web_bank_card_prepare_651','svc_web_bank_card_dispatch_651','svc_web_bank_card_context_651'))
 THEN RAISE EXCEPTION 'M651 rollback refused: durable card attestation or dependent authority exists'; END IF;
END $empty$;
DROP FUNCTION public.svc_web_bank_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid);
DROP FUNCTION private.web_bank_service_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid);
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) TO service_role;
DROP FUNCTION public.svc_web_bank_card_dispatch_651(uuid,uuid,integer,uuid,uuid,text,jsonb,uuid);
DROP FUNCTION private.web_bank_service_card_dispatch_651(uuid,uuid,integer,uuid,uuid,text,jsonb,uuid);
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_dispatch_647(uuid,uuid,integer,uuid,uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_card_dispatch_647(uuid,uuid,integer,uuid,uuid,text) TO service_role;
DROP FUNCTION public.svc_web_bank_card_context_651(uuid,uuid,uuid,uuid);
DROP FUNCTION private.web_bank_service_card_context_651(uuid,uuid,uuid,uuid);
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_context_647(uuid,uuid,uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_card_context_647(uuid,uuid,uuid,uuid) TO service_role;
DROP FUNCTION private.web_bank_attested_route_651(uuid,text,text,jsonb,uuid);
DROP FUNCTION private.web_bank_frozen_route_651(uuid);
DROP TABLE private.web_bank_card_credential_fences_651;
DROP TRIGGER web_bank_credential_revision_651 ON public.business_payment_credentials;
DROP FUNCTION private.web_bank_credential_revision_651();
ALTER TABLE public.business_payment_credentials DROP COLUMN web_bank_revision_651;
COMMIT;
