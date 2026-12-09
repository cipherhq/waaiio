-- Rollback for M604 (Waaiio Delivery PR-2: checkout quotes, delivery records, address lock). Apply as a reviewed
-- migration, after the app is reverted (the app calls the public.svc_wdq_* functions below).
--
-- What it does, in one transaction:
--   1. Drops the orders trigger orders_waaiio_delivery_address_guard (orders.delivery_address is free again).
--   2. Drops every function M604 created (the public.svc_wdq_* wrappers and the private.wdq_* functions; M603's
--      public.svc_wd_* and private.wd_* functions stay).
--   3. Drops the two M604 tables (their triggers, policies, indexes and grants, including the column-level SELECT
--      grant to authenticated on waaiio_delivery_orders, go with them). Data in them is lost: quotes and the
--      delivery snapshots of orders. orders.delivery_address keeps the quote's text it was given. Audit rows M604
--      wrote to admin_audit_logs stay.
-- Order: roll back M604 before M603 (M604's tables reference M603's cities, tariffs and pickup locations).
-- Proof: on a replay without M604, applying M604 and then this file leaves every function (definition, ACL,
-- owner), column, constraint and trigger in public and private equal to before. The CI step "Waaiio Delivery
-- PR-2 database (M604)" checks it on PostgreSQL 17, and that M604 re-applies to the same catalog.

BEGIN;

DROP TRIGGER IF EXISTS orders_waaiio_delivery_address_guard ON public.orders;

DROP FUNCTION IF EXISTS public.svc_wdq_checkout_check(uuid, text, bigint, uuid, timestamptz);
DROP FUNCTION IF EXISTS public.svc_wdq_create_quote(uuid, uuid, text, text, numeric, numeric, text, text, text, integer, bigint);
DROP FUNCTION IF EXISTS public.svc_wdq_void_quotes(uuid, uuid);
DROP FUNCTION IF EXISTS public.svc_wdq_quote_state(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS public.svc_wdq_requote(uuid, uuid, uuid, bigint);
DROP FUNCTION IF EXISTS public.svc_wdq_attach_quote(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS public.svc_wdq_use_quote(uuid, uuid, uuid, uuid, bigint);
DROP FUNCTION IF EXISTS public.svc_wdq_lock_delivery_order(uuid, uuid);
DROP FUNCTION IF EXISTS public.svc_wdq_admin_correct_dropoff(uuid, uuid, text, text, numeric, numeric, text);
DROP FUNCTION IF EXISTS public.svc_wdq_erase_customer(uuid, text);

DROP TABLE IF EXISTS public.waaiio_delivery_orders;
DROP TABLE IF EXISTS public.delivery_quotes;

DROP FUNCTION IF EXISTS private.wdq_checkout_check(uuid, text, bigint, uuid, timestamptz);
DROP FUNCTION IF EXISTS private.wdq_create_quote(uuid, uuid, text, text, numeric, numeric, text, text, text, integer, bigint);
DROP FUNCTION IF EXISTS private.wdq_void_quotes(uuid, uuid);
DROP FUNCTION IF EXISTS private.wdq_quote_state(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS private.wdq_requote(uuid, uuid, uuid, bigint);
DROP FUNCTION IF EXISTS private.wdq_attach_quote(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS private.wdq_use_quote(uuid, uuid, uuid, uuid, bigint);
DROP FUNCTION IF EXISTS private.wdq_lock_delivery_order(uuid, uuid);
DROP FUNCTION IF EXISTS private.wdq_admin_correct_dropoff(uuid, uuid, text, text, numeric, numeric, text);
DROP FUNCTION IF EXISTS private.wdq_erase_customer(uuid, text);
DROP FUNCTION IF EXISTS private.wdq_checkout_blockers(uuid, text, bigint, uuid, timestamptz);
DROP FUNCTION IF EXISTS private.wdq_orders_address_guard();
DROP FUNCTION IF EXISTS private.wdq_delivery_order_guard();
DROP FUNCTION IF EXISTS private.wdq_erasure_allowed(oid);
DROP FUNCTION IF EXISTS private.wdq_correction_allowed(oid);
DROP FUNCTION IF EXISTS private.wdq_quote_guard();

DO $verify$
BEGIN
  IF to_regclass('public.delivery_quotes') IS NOT NULL OR to_regclass('public.waaiio_delivery_orders') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                 WHERE n.nspname IN ('public', 'private')
                   AND p.proname IN ('svc_wdq_checkout_check', 'svc_wdq_create_quote', 'svc_wdq_void_quotes', 'svc_wdq_quote_state',
                                     'svc_wdq_requote', 'wdq_requote', 'svc_wdq_attach_quote', 'svc_wdq_use_quote', 'svc_wdq_lock_delivery_order',
                                     'svc_wdq_admin_correct_dropoff', 'wdq_checkout_check', 'wdq_create_quote', 'wdq_void_quotes',
                                     'wdq_quote_state', 'wdq_attach_quote', 'wdq_use_quote', 'wdq_lock_delivery_order',
                                     'wdq_admin_correct_dropoff', 'wdq_checkout_blockers', 'wdq_orders_address_guard',
                                     'wdq_delivery_order_guard', 'wdq_correction_allowed', 'wdq_quote_guard',
                                     'svc_wdq_erase_customer', 'wdq_erase_customer', 'wdq_erasure_allowed'))
     OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'orders_waaiio_delivery_address_guard') THEN
    RAISE EXCEPTION 'M604 rollback incomplete';
  END IF;
END
$verify$;

COMMIT;
