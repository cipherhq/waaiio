-- Pristine, never-deployed rollback only. The release operator must positively
-- verify no version enabling this lane has run and drain every caller first.
-- A retired channel could have deleted receipt history; absence of rows alone
-- is insufficient. A used deployment requires a forward correction.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE public.whatsapp_inbound_receipts IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF pg_catalog.current_setting('waaiio.m675_never_deployed',true) IS DISTINCT FROM 'verified'
    OR EXISTS(SELECT 1 FROM public.whatsapp_inbound_receipts WHERE promo_pickup_claimed_at IS NOT NULL OR promo_pickup_verification_id IS NOT NULL)
    OR EXISTS(SELECT 1 FROM public.message_send_attempts WHERE transaction_ref LIKE 'promo_pickup:%')
  THEN RAISE EXCEPTION 'M675 pickup history or deployment state not proven pristine'; END IF;
END;
$$;
DROP FUNCTION public.finalize_customer_promo_pickup(uuid,uuid,uuid,text,text,text,uuid,text,uuid,text,text,text,uuid,text,text);
DROP FUNCTION public.issue_customer_promo_pickup(uuid,uuid,uuid,text,text,text,uuid,bigint,uuid,text,text,text,text,timestamptz,uuid,bigint,text);
DROP TRIGGER guard_pickup_receipt_insert_675 ON public.whatsapp_inbound_receipts;
DROP FUNCTION private.guard_pickup_receipt_insert_675();
ALTER TABLE public.whatsapp_inbound_receipts DROP CONSTRAINT inbound_receipt_pickup_claim_675,
  DROP COLUMN promo_pickup_verification_id, DROP COLUMN promo_pickup_claimed_at;
COMMIT;
