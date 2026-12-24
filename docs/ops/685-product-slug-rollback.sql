-- Rollback for migration 685 (per-shop product slug, issue #1550).
-- Drops the unique index and the slug column. Safe to run more than once.
-- No data beyond the generated slugs is lost; product ids are unchanged, so UUID links keep working.
DROP INDEX IF EXISTS public.products_business_slug_unique;
ALTER TABLE public.products DROP COLUMN IF EXISTS slug;
