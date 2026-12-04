-- 586: one platform fee row per payment, for bookings, orders and stays too.
--
-- M310 made the payment the key for fee rows (idx_platform_fees_payment_unique)
-- and dropped the one-row-per-item indexes for invoices and campaigns, because
-- those take more than one payment. Bookings, orders and stays can now take
-- more than one payment as well (a deposit, then a balance), so their
-- one-row-per-item indexes are dropped the same way. Each payment still gets
-- exactly one fee row: idx_platform_fees_payment_unique is unchanged, and the
-- plain lookup indexes on booking_id, order_id and reservation_id (M148) stay.
-- No data is read or changed.

DROP INDEX IF EXISTS public.idx_platform_fees_booking_unique;
DROP INDEX IF EXISTS public.idx_platform_fees_order_unique;
DROP INDEX IF EXISTS public.idx_platform_fees_reservation_unique;

DO $m586_verify$
BEGIN
  -- The payment-level key is still there, valid, unique and unconditional on payment_id.
  IF NOT EXISTS (
       SELECT 1 FROM pg_index i
        WHERE i.indexrelid = to_regclass('public.idx_platform_fees_payment_unique')
          AND i.indrelid = 'public.platform_fees'::regclass
          AND i.indisunique AND i.indisvalid AND i.indisready
          AND pg_get_indexdef(i.indexrelid) =
              'CREATE UNIQUE INDEX idx_platform_fees_payment_unique ON public.platform_fees USING btree (payment_id) WHERE (payment_id IS NOT NULL)') THEN
    RAISE EXCEPTION 'M586 verify: idx_platform_fees_payment_unique missing or changed';
  END IF;
  -- No other unique index on platform_fees (so none of the three dropped above)
  -- besides the primary key and the payment key.
  IF EXISTS (
       SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = 'public.platform_fees'::regclass AND i.indisunique
          AND c.relname NOT IN ('platform_fees_pkey', 'idx_platform_fees_payment_unique')) THEN
    RAISE EXCEPTION 'M586 verify: unexpected unique index on platform_fees';
  END IF;
  RAISE NOTICE 'M586: platform fees keyed by payment only';
END $m586_verify$;
