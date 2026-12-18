-- M647 rollback only while admission disabled and no durable managed use.
BEGIN;
DO $empty$
BEGIN
 IF EXISTS(SELECT 1 FROM private.web_bank_admission_647 WHERE enabled)
   OR EXISTS(SELECT 1 FROM public.web_order_tenders)
   OR EXISTS(SELECT 1 FROM private.web_bank_recovery_tokens_647) OR
   EXISTS(SELECT 1 FROM private.web_bank_card_routes_647) OR
   EXISTS(SELECT 1 FROM private.web_bank_checkout_artifacts_647) OR
   EXISTS(SELECT 1 FROM private.web_bank_proof_delivery_647)
 THEN RAISE EXCEPTION 'M647 rollback refused: durable managed use or admission enabled'; END IF;
 IF EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE
   n.nspname IN ('public','private','accounting_private','subscription_private') AND p.prosrc ~ 'web_bank_service_[a-z_]+_647|svc_web_bank_[a-z_]+_647'
   AND NOT ((n.nspname='private' AND p.proname LIKE 'web_bank_%_647') OR (n.nspname='public' AND p.proname LIKE 'svc_web_bank_%_647')))
 THEN RAISE EXCEPTION 'M647 rollback refused: later dependent authority exists'; END IF;
END $empty$;
DROP TRIGGER web_bank_direct_refund_commit_647 ON public.refunds;
DROP TRIGGER web_bank_direct_refund_guard_647 ON public.refunds;
DROP TRIGGER web_bank_recovery_guard_647 ON public.web_checkout_tokens;
DROP FUNCTION public.svc_web_bank_notification_complete_647(uuid,uuid);
DROP FUNCTION public.svc_web_bank_notification_claim_647(uuid,integer);
DROP FUNCTION public.svc_web_bank_receipt_contact_647(uuid,uuid,uuid);
DROP FUNCTION public.svc_web_bank_refund_mode_647(uuid,uuid);
DROP FUNCTION public.svc_web_bank_card_terminal_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,numeric,text,uuid,text,timestamptz,text);
DROP FUNCTION public.svc_web_bank_card_context_647(uuid,uuid,uuid,uuid);
DROP FUNCTION public.svc_web_bank_card_release_647(uuid,uuid,integer,uuid,uuid,text,boolean);
DROP FUNCTION public.svc_web_bank_card_response_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,text,text);
DROP FUNCTION public.svc_web_bank_card_recover_reference_647(uuid,uuid,integer,uuid,uuid,text,text,text,text);
DROP FUNCTION public.svc_web_bank_card_dispatch_647(uuid,uuid,integer,uuid,uuid,text);
DROP FUNCTION public.svc_web_bank_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text);
DROP FUNCTION public.svc_web_bank_late_disposition_647(uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid);
DROP FUNCTION public.svc_web_bank_fulfill_647(uuid,uuid,uuid,uuid,uuid,uuid,text,text);
DROP FUNCTION public.svc_web_bank_resolve_647(uuid,uuid,integer,uuid,uuid,uuid,uuid,text,boolean,text);
DROP FUNCTION public.svc_web_bank_proof_view_647(uuid,uuid,uuid,uuid,uuid);
DROP FUNCTION public.svc_web_bank_proof_accept_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,integer);
DROP FUNCTION public.svc_web_bank_upload_lease_647(uuid,uuid,integer,uuid,uuid,text,uuid,uuid);
DROP FUNCTION public.svc_web_bank_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer);
DROP FUNCTION public.svc_web_bank_expiry_reconciliation_candidates_647(integer,timestamptz,uuid);
DROP FUNCTION public.svc_web_bank_bank_expiry_candidates_647(integer);
DROP FUNCTION public.svc_web_bank_cleanup_candidates_647(integer);
DROP FUNCTION public.svc_web_bank_expire_647(uuid,uuid,integer,uuid);
DROP FUNCTION public.svc_web_bank_customer_decision_647(uuid,uuid,integer,uuid,text,uuid,text,boolean);
DROP FUNCTION public.svc_web_bank_receipt_647(uuid,uuid,uuid,text,uuid);
DROP FUNCTION public.svc_web_bank_status_647(uuid,uuid,uuid,text);
DROP FUNCTION public.svc_web_bank_recovery_verify_647(uuid,uuid,uuid,text,text,text);
DROP FUNCTION public.svc_web_bank_recovery_issue_647(uuid,uuid,text,text,timestamptz);
DROP FUNCTION public.svc_web_bank_place_647(uuid,uuid,uuid,jsonb,text,text);
DROP FUNCTION private.web_bank_service_notification_complete_647(uuid,uuid);
DROP FUNCTION private.web_bank_service_notification_claim_647(uuid,integer);
DROP FUNCTION private.web_bank_service_receipt_contact_647(uuid,uuid,uuid);
DROP FUNCTION private.web_bank_service_refund_mode_647(uuid,uuid);
DROP FUNCTION private.web_bank_direct_refund_commit_647();
DROP FUNCTION private.web_bank_direct_refund_guard_647();
DROP FUNCTION private.web_bank_service_card_terminal_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,numeric,text,uuid,text,timestamptz,text);
DROP FUNCTION private.web_bank_service_card_context_647(uuid,uuid,uuid,uuid);
DROP FUNCTION private.web_bank_service_card_release_647(uuid,uuid,integer,uuid,uuid,text,boolean);
DROP FUNCTION private.web_bank_service_card_response_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,text,text);
DROP FUNCTION private.web_bank_service_card_recover_reference_647(uuid,uuid,integer,uuid,uuid,text,text,text,text);
DROP FUNCTION private.web_bank_service_card_dispatch_647(uuid,uuid,integer,uuid,uuid,text);
DROP FUNCTION private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text);
DROP FUNCTION private.web_bank_fee_647(uuid,numeric,text);
DROP FUNCTION private.web_bank_current_route_647(uuid,text,text);
DROP FUNCTION private.web_bank_recovery_guard_647();
DROP FUNCTION private.web_bank_service_late_disposition_647(uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid);
DROP FUNCTION private.web_bank_service_fulfill_647(uuid,uuid,uuid,uuid,uuid,uuid,text,text);
DROP FUNCTION private.web_bank_service_resolve_647(uuid,uuid,integer,uuid,uuid,uuid,uuid,text,boolean,text);
DROP FUNCTION private.web_bank_service_proof_view_647(uuid,uuid,uuid,uuid,uuid);
DROP FUNCTION private.web_bank_service_proof_accept_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,integer);
DROP FUNCTION private.web_bank_service_upload_lease_647(uuid,uuid,integer,uuid,uuid,text,uuid,uuid);
DROP FUNCTION private.web_bank_service_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer);
DROP FUNCTION private.web_bank_service_expiry_reconciliation_candidates_647(integer,timestamptz,uuid);
DROP FUNCTION private.web_bank_service_bank_expiry_candidates_647(integer);
DROP FUNCTION private.web_bank_service_cleanup_candidates_647(integer);
DROP FUNCTION private.web_bank_expiry_safe_647(uuid,uuid,integer,uuid,timestamptz);
DROP FUNCTION private.web_bank_service_expire_647(uuid,uuid,integer,uuid);
DROP FUNCTION private.web_bank_service_customer_decision_647(uuid,uuid,integer,uuid,text,uuid,text,boolean);
DROP FUNCTION private.web_bank_service_receipt_647(uuid,uuid,uuid,text,uuid);
DROP FUNCTION private.web_bank_service_status_647(uuid,uuid,uuid,text);
DROP FUNCTION private.web_bank_service_recovery_verify_647(uuid,uuid,uuid,text,text,text);
DROP FUNCTION private.web_bank_service_recovery_issue_647(uuid,uuid,text,text,timestamptz);
DROP FUNCTION private.web_bank_service_place_647(uuid,uuid,uuid,jsonb,text,text);
DROP FUNCTION private.web_bank_customer_lock_647(uuid,uuid,uuid,text);
DROP FUNCTION private.web_bank_enabled_647();
DROP TABLE private.web_bank_proof_delivery_647;
DROP TABLE private.web_bank_checkout_artifacts_647;
DROP TABLE private.web_bank_card_routes_647;
DROP TABLE private.web_bank_recovery_tokens_647;
DROP TABLE private.web_bank_admission_647;
COMMIT;
