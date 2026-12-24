-- ═══════════════════════════════════════════════════════
-- Migration 685: per-shop product slug for human-readable web shop URLs
-- (Owner decision 2026-12-24; issue #1550)
--
-- Why: the web shop product page /s/<store>/<product> addresses a product by its raw UUID. The
-- Owner wants a readable, stable per-shop name slug instead (e.g. /s/scent-house/rose-oud). The
-- web shop (#1407) is merged but not released, so no real product links exist yet.
--
-- What it changes:
--   * public.products.slug text: the per-shop URL slug; NULL = not set yet (old links still work by
--     id, and the app falls back to the id when slug is NULL);
--   * products_business_slug_unique: a UNIQUE index on (business_id, slug). Uniqueness is per
--     business, not global — the same name in two shops is fine. NULLs are distinct, so a product
--     without a slug never collides;
--   * a one-time backfill that gives every existing product a slug (per business, -2/-3 on
--     collision, item-<id8> when the name slugifies to nothing);
--   * no new function, grant, RLS, policy or trigger. slug follows the table's existing rules
--     (owners manage their own products, admin read, service role), like the M614 columns.
--
-- Going forward the app sets slug once at product create (lib/shop/product-slug.ts) and never on
-- update, so renaming a product keeps its slug and its old link.
--
-- Must be applied BEFORE the app that writes `slug` (the three product-create paths name the column
-- and PostgREST refuses an unknown column). Idempotent: ADD COLUMN IF NOT EXISTS, the index guard,
-- and the backfill's `WHERE slug IS NULL` make a re-run add nothing.
-- No BEGIN/COMMIT: applied as one whole-file statement.
-- Rollback: docs/ops/685-product-slug-rollback.sql.
-- ═══════════════════════════════════════════════════════

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS slug text;

-- Backfill: a unique, non-empty slug per business for every product that has none. Deterministic
-- (oldest product keeps the bare base slug) and collision-safe — the WHILE loop and the unique
-- index below agree because both see every row of the business.
DO $$
DECLARE
  r    record;
  base text;
  cand text;
  n    int;
BEGIN
  FOR r IN
    SELECT id, business_id, name
    FROM public.products
    WHERE slug IS NULL
    ORDER BY business_id, created_at, id
  LOOP
    base := regexp_replace(
              regexp_replace(lower(coalesce(r.name, '')), '[^a-z0-9]+', '-', 'g'),
              '(^-+)|(-+$)', '', 'g');
    IF base IS NULL OR base = '' THEN
      base := 'item-' || left(r.id::text, 8);
    END IF;

    cand := base;
    n := 1;
    WHILE EXISTS (
      SELECT 1 FROM public.products
      WHERE business_id = r.business_id AND slug = cand
    ) LOOP
      n := n + 1;
      cand := base || '-' || n;
    END LOOP;

    UPDATE public.products SET slug = cand WHERE id = r.id;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS products_business_slug_unique
  ON public.products (business_id, slug);
