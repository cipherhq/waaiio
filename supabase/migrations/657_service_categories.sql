-- M657 (#1466): optional merchant-defined service category, analogous to products.category.
-- Existing service rows remain NULL; legacy writers can continue to omit the column.
-- No new table, grants, RLS policies, or privileged functions.
ALTER TABLE public.services ADD COLUMN IF NOT EXISTS category varchar(100);
