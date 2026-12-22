-- Pristine rollback only; a used operation ledger must be preserved.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE private.invoice_draft_create_receipts_676 IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM private.invoice_draft_create_receipts_676) THEN
    RAISE EXCEPTION 'M676 invoice creation receipt history must be preserved';
  END IF;
END $$;
DROP FUNCTION public.save_invoice_draft_once_676(uuid,uuid,jsonb,boolean);
DROP TABLE private.invoice_draft_create_receipts_676;
COMMIT;
