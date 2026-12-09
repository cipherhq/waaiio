-- Rollback of M607 (late payment at Stage 2, late payment part 2). NOT a migration:
-- copy into a new, reviewed migration with its own number, catalog delta and Owner approval. Tested by
-- lib/__tests__/late-payments-607-db.test.ts ("the rollback file removes every M607 object").
--
-- READ FIRST: roll back the part 2 app release first (it calls public.svc_record_order_payment_stage2
-- from Stage 2). The reason CHECK goes back to M601's list, so this refuses (and changes nothing) while
-- any late payment record holds a Stage 2 reason: resolve or export those records first. M607 changed no
-- other function, trigger, grant, policy or row, so nothing else needs restoring (M601 stays).
BEGIN;

DROP FUNCTION public.svc_record_order_payment_stage2(uuid, uuid, text, text, jsonb, text, numeric);
DROP FUNCTION private.record_order_payment_stage2(uuid, uuid, text, text, jsonb, text, numeric);

ALTER TABLE public.late_payments DROP CONSTRAINT late_payments_reason_check;
ALTER TABLE public.late_payments ADD CONSTRAINT late_payments_reason_check CHECK (reason IN (
  'order_closed', 'paid_by_transfer', 'paid_online',
  'balance_closed', 'held_marker_closed', 'pending_order_closed', 'order_moved_closed',
  'two_orders', 'business_mismatch'));

COMMIT;
