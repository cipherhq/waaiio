-- Restore the exact unused M658 receipt contract. Never erase credit history.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE private.dva_rollout_657 IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.virtual_account_transfers,private.dva_apply_events_659,private.dva_w30_659,
 private.dva_charge_link_uses_659 IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS(SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled)
    OR EXISTS(SELECT 1 FROM public.virtual_account_transfers)
    OR EXISTS(SELECT 1 FROM private.dva_apply_events_659)
    OR EXISTS(SELECT 1 FROM private.dva_w30_659)
    OR EXISTS(SELECT 1 FROM private.dva_charge_link_uses_659)
    OR EXISTS(SELECT 1 FROM public.payments WHERE metadata->'dva'='true'::jsonb OR left(gateway_reference,4)='dva_')
  THEN RAISE EXCEPTION 'M659 rollback requires inactive unused apply authority'; END IF;
END; $guard$;
DROP TRIGGER dva_payment_identity_659 ON public.payments;
DROP TRIGGER dva_receipt_guard_659 ON public.virtual_account_transfers;
DROP TRIGGER dva_apply_events_guard_659 ON private.dva_apply_events_659;
DROP TRIGGER dva_w30_guard_659 ON private.dva_w30_659;
DROP TRIGGER dva_charge_link_guard_659 ON private.dva_charge_link_uses_659;
DROP FUNCTION public.svc_dva_review_failed_apply(uuid,text,boolean);
DROP FUNCTION public.svc_dva_apply_verified_transfer(uuid);
DROP FUNCTION private.dva_hold_659(uuid,text,text,uuid,boolean);
DROP FUNCTION private.dva_result_659(public.virtual_account_transfers);
DROP FUNCTION private.dva_payment_identity_659();
DROP FUNCTION private.dva_receipt_guard_659();
DROP FUNCTION private.dva_decision_history_guard_659();
DROP TABLE private.dva_apply_events_659;
DROP TABLE private.dva_w30_659;
DROP TABLE private.dva_charge_link_uses_659;
DROP INDEX public.dva_transfer_payment_659;
DROP INDEX public.dva_transfer_order_659;
ALTER TABLE public.virtual_account_transfers
  DROP CONSTRAINT dva_allocation_conservation_659,
  DROP CONSTRAINT dva_payment_link_659,
  DROP CONSTRAINT dva_applied_exact_659,
  DROP CONSTRAINT dva_late_link_659,
  DROP CONSTRAINT dva_held_without_payment_659,
  DROP CONSTRAINT dva_decision_659,
  DROP CONSTRAINT virtual_account_transfers_state_check,
  DROP CONSTRAINT virtual_account_transfers_review_reason_check,
  DROP CONSTRAINT virtual_account_transfers_check3,
  DROP COLUMN held_amount_kobo,DROP COLUMN held_fee_kobo,
  DROP COLUMN matched_order_id,DROP COLUMN applied_payment_id,DROP COLUMN late_payment_id,
  DROP COLUMN applied_amount_kobo,DROP COLUMN applied_fee_kobo,DROP COLUMN apply_attempts,
  DROP COLUMN charge_bearer,DROP COLUMN decision_reason,
  ADD CONSTRAINT virtual_account_transfers_state_check CHECK (state IN ('received','internal_review')),
  ADD CONSTRAINT virtual_account_transfers_review_reason_check CHECK (review_reason IN ('unknown_number','customer_mismatch','inactive_number','rollout_off','shop_ineligible')),
  ADD CONSTRAINT virtual_account_transfers_check3 CHECK ((state='internal_review')=(review_reason IS NOT NULL));
COMMIT;
