BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE private.dva_rollout_657,private.dva_refund_config_662 IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.virtual_account_refunds IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
 IF EXISTS(SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled)
  OR EXISTS(SELECT 1 FROM private.dva_refund_config_662 WHERE singleton AND provider_certified)
  OR EXISTS(SELECT 1 FROM public.virtual_account_refunds) THEN RAISE EXCEPTION 'M662 rollback requires inactive unused refund ledger'; END IF;
END; $guard$;
DROP FUNCTION public.svc_dva_validate_refund_dispatch(uuid,uuid,text,bigint);
DROP FUNCTION public.svc_dva_expire_refund_lease(uuid,text,bigint);
DROP FUNCTION public.svc_dva_read_refund_work(uuid,text,bigint);
DROP FUNCTION public.svc_dva_record_refund_lookup(uuid,text,bigint);
DROP FUNCTION public.svc_dva_list_refund_recovery(text,bigint,integer);
DROP FUNCTION public.svc_dva_finalize_verified_refund(uuid);
DROP FUNCTION public.svc_dva_observe_refund(uuid,text,bigint,text,bigint,text,bigint,text,text);
DROP FUNCTION public.svc_dva_record_refund_dispatch(uuid,uuid,text);
DROP FUNCTION public.svc_dva_claim_refund_dispatch(uuid,text,bigint);
DROP FUNCTION private.dva_reserve_refund_662(uuid,uuid,uuid,bigint,uuid,text,text,jsonb);
DROP TRIGGER dva_standard_refund_guard_662 ON public.refunds;
DROP FUNCTION private.dva_standard_refund_guard_662();
DROP TRIGGER dva_refund_attempt_guard_662 ON private.dva_refund_attempts_662;
DROP FUNCTION private.dva_refund_attempt_guard_662();
DROP TRIGGER dva_refund_history_guard_662 ON public.virtual_account_refunds;
DROP FUNCTION private.dva_refund_history_guard_662();
CREATE OR REPLACE FUNCTION private.dva_receipt_guard_659()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'dva_receipt_history' USING ERRCODE='23514'; END IF;
  IF ROW(NEW.id,NEW.account_id,NEW.business_id,NEW.customer_id,NEW.provider_domain,NEW.provider_integration_id,
      NEW.paystack_transaction_id,NEW.provider_reference,NEW.paystack_customer_code,NEW.receiver_fingerprint,NEW.receiver_last4,
      NEW.amount_kobo,NEW.gateway_fee_kobo,NEW.currency,NEW.custody_route,NEW.paid_at,NEW.received_at,NEW.webhook_event_id)
    IS DISTINCT FROM ROW(OLD.id,OLD.account_id,OLD.business_id,OLD.customer_id,OLD.provider_domain,OLD.provider_integration_id,
      OLD.paystack_transaction_id,OLD.provider_reference,OLD.paystack_customer_code,OLD.receiver_fingerprint,OLD.receiver_last4,
      OLD.amount_kobo,OLD.gateway_fee_kobo,OLD.currency,OLD.custody_route,OLD.paid_at,OLD.received_at,OLD.webhook_event_id)
  THEN RAISE EXCEPTION 'dva_receipt_identity' USING ERRCODE='23514'; END IF;
  IF OLD.matched_order_id IS NOT NULL AND NEW.matched_order_id IS DISTINCT FROM OLD.matched_order_id
    OR OLD.applied_payment_id IS NOT NULL AND NEW.applied_payment_id IS DISTINCT FROM OLD.applied_payment_id
    OR OLD.late_payment_id IS NOT NULL AND NEW.late_payment_id IS DISTINCT FROM OLD.late_payment_id
    OR OLD.charge_bearer IS NOT NULL AND NEW.charge_bearer IS DISTINCT FROM OLD.charge_bearer
    OR NEW.apply_attempts<OLD.apply_attempts THEN RAISE EXCEPTION 'dva_receipt_decision_immutable' USING ERRCODE='23514'; END IF;
  IF OLD.state <> 'received' THEN
    IF OLD.state IN ('applied','late') AND NEW.state='review' AND NEW.review_reason='stage2_refused'
      AND ROW(NEW.applied_amount_kobo,NEW.applied_fee_kobo,NEW.matched_order_id,NEW.applied_payment_id)
          IS NOT DISTINCT FROM ROW(OLD.applied_amount_kobo,OLD.applied_fee_kobo,OLD.matched_order_id,OLD.applied_payment_id)
      AND (NEW.late_payment_id IS NOT DISTINCT FROM OLD.late_payment_id OR OLD.late_payment_id IS NULL AND EXISTS(
         SELECT 1 FROM public.late_payments l WHERE l.id=NEW.late_payment_id AND l.kind='internal_review'
          AND l.payment_id=NEW.applied_payment_id AND l.business_id=NEW.business_id))
    THEN RETURN NEW; END IF;
    IF OLD.state='applied' AND NEW.state='late' AND NEW.late_payment_id IS NOT NULL
      AND NEW.applied_amount_kobo=0 AND NEW.applied_fee_kobo=0 THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'dva_receipt_terminal' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $function$;
ALTER TABLE public.virtual_account_transfers DROP CONSTRAINT virtual_account_transfers_state_check,
 ADD CONSTRAINT virtual_account_transfers_state_check CHECK(state IN ('received','internal_review','applied','late','held_unmatched','held_mismatch','held_order_type','review'));
DROP TABLE private.dva_refund_attempts_662,public.virtual_account_refunds,private.dva_refund_config_662;
COMMIT;
