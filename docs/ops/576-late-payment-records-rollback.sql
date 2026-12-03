-- Rollback of M576 (late payment records, late payment part 1). NOT a migration:
-- copy into a new, reviewed migration with its own number, catalog delta and Owner approval. Tested by
-- lib/__tests__/late-payments-576-db.test.ts ("the rollback file removes every M576 object").
--
-- READ FIRST: in part 1 nothing calls these objects, so no app release depends on them. Once part 2 or
-- later is released, roll that app release back first. Dropping the tables deletes every late payment
-- record and event: export them first if any exist. No existing function, trigger, grant, policy or
-- row is changed by M576, so nothing else needs restoring.
BEGIN;

DROP TRIGGER guard_late_payment_refund_576 ON public.refunds;
DROP FUNCTION private.late_payment_refund_guard_576();

DROP FUNCTION public.svc_record_order_payment_stage1(uuid, text, text, jsonb, text, numeric, numeric, text);
DROP FUNCTION private.record_order_payment_stage1(uuid, text, text, jsonb, text, numeric, numeric, text);

DROP TABLE public.late_payment_events;
DROP TABLE public.late_payments;
DROP FUNCTION private.late_payment_events_append_only_576();
DROP FUNCTION private.late_payment_record_guard_576();

COMMIT;
