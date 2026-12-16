-- Rollback of M614 (product package size and weight). NOT a migration: copy into a new, reviewed migration with its
-- own number, catalog delta and Owner approval. Tested by lib/__tests__/product-size-weight-614.pg.test.ts.
--
-- READ FIRST:
--   * Revert the app first: the dashboard product list and save and the rider messages name these columns, and
--     PostgREST refuses an unknown column, so dropping them under the new app breaks every product save.
--   * Dropping the columns loses every size and weight shops have set. Nothing else reads them.
BEGIN;

ALTER TABLE public.products DROP CONSTRAINT IF EXISTS products_weight_grams_range;
ALTER TABLE public.products DROP CONSTRAINT IF EXISTS products_package_size_valid;
ALTER TABLE public.products DROP COLUMN IF EXISTS weight_grams;
ALTER TABLE public.products DROP COLUMN IF EXISTS package_size;

COMMIT;
