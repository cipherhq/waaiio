-- ═══════════════════════════════════════════════════════
-- Migration 614: package size and weight per product, for delivery riders
-- (Owner decision 2026-12-10; requirements r3 approved 2026-12-11: Q1-Q9 and wording W1-W14)
--
-- Why: before accepting, a rider cannot tell whether a job fits a bike box. Products had no size or weight.
--
-- What it changes:
--   * public.products.package_size text: 'small', 'medium' or 'large'; NULL = not set;
--   * public.products.weight_grams integer: weight of one item, packed, in whole grams; NULL = not set.
--     The app takes kg, rounds to 0.1 kg and then checks 0.1-1,000 kg (Q8), so the database allows 100-1,000,000;
--   * products_package_size_valid and products_weight_grams_range: the two CHECKs;
--   * no new function, no grant, RLS, policy or trigger change. The columns follow the table's existing rules
--     (owners manage their own products, admin read, service role), like every other product column.
--
-- Existing rows get NULL in both columns: nothing changes for them.
--
-- Must be applied BEFORE the app that reads or writes these columns: the dashboard product list and save, and the
-- rider offer and job messages, name them, and PostgREST refuses an unknown column.
-- Idempotent: a re-run adds nothing.
-- No BEGIN/COMMIT: applied as one whole-file statement.
-- Rollback: docs/ops/614-product-package-size-weight-rollback.sql.
-- ═══════════════════════════════════════════════════════

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS package_size text,
  ADD COLUMN IF NOT EXISTS weight_grams integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.products'::regclass
      AND conname = 'products_package_size_valid'
  ) THEN
    ALTER TABLE public.products
      ADD CONSTRAINT products_package_size_valid
      CHECK (package_size IS NULL OR package_size IN ('small', 'medium', 'large'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.products'::regclass
      AND conname = 'products_weight_grams_range'
  ) THEN
    ALTER TABLE public.products
      ADD CONSTRAINT products_weight_grams_range
      CHECK (weight_grams IS NULL OR weight_grams BETWEEN 100 AND 1000000);
  END IF;
END $$;
