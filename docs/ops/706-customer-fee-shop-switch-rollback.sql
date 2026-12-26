-- Rollback for M706 (the shop's own payment-fee switch).
--
-- M706 adds only new objects: two tables, one private writer and its public wrapper. Nothing
-- existing is rewritten, so this rollback drops what M706 created and touches nothing else.
--
-- Safe to run twice: every statement is guarded.
--
-- Data note, read before running this in anger: dropping the tables destroys the record of which
-- shops had the fee on and when (S24). While no country is open no shop can have been switched
-- on, so today there is nothing to lose. Once a country is open, copy both tables out first —
-- the history is the only answer to "who had it on", and no payment row carries it.
BEGIN;

DROP FUNCTION IF EXISTS public.svc_customer_fee_set_shop_switch(uuid, uuid, boolean, integer);
DROP FUNCTION IF EXISTS private.customer_fee_set_shop_switch(uuid, uuid, boolean, integer);

DROP TABLE IF EXISTS public.customer_fee_shop_changes;
DROP TABLE IF EXISTS public.customer_fee_shop_settings;

COMMIT;
