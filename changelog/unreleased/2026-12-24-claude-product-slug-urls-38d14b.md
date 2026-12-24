## 2026-12-24 — Web shop: human-readable per-shop product slug URLs (#1550)

**What changed.** Web shop product pages now address a product by a stable, human-readable per-shop
slug (e.g. `/s/scent-house/rose-oud`) instead of its raw UUID. The slug is the slugified product
name, unique per business (`-2`, `-3` on collision), generated once at create and never changed on
rename, so old links keep working. Old UUID links still resolve and permanently redirect to the
slug URL.

**Files.**
- `supabase/migrations/685_product_slug.sql` (+ `docs/ops/685-product-slug-rollback.sql`,
  `supabase/catalog-deltas/685_product_slug.json`): adds `public.products.slug text`, a UNIQUE index
  on `(business_id, slug)`, and a collision-safe backfill for existing products. No new
  function/grant/RLS/policy/trigger.
- `lib/shop/product-slug.ts` (new) + `lib/shop/__tests__/product-slug.test.ts`: slugify (ASCII,
  hyphenated, trimmed), per-business dedup, `item` fallback for a name that slugifies to nothing,
  and `allocateProductSlugs` (reads a shop's existing slugs once, dedups a batch).
- `lib/shop/public-shop.ts`: `slug` added to `PUBLIC_PRODUCT_COLUMNS`, `ShopProduct` and the row
  type; new `productUrlId()` (slug ?? id); `loadPublicProduct` now resolves by slug or UUID.
- `app/s/[slug]/[product]/page.tsx`: canonical/OpenGraph/JSON-LD use the slug URL; a non-canonical
  (old UUID) link `permanentRedirect`s to the slug URL.
- `app/s/[slug]/page.tsx`: listing card href and ItemList JSON-LD use the slug URL.
- `app/dashboard/products/page.tsx`, `app/api/products/bulk/route.ts`,
  `app/api/ai-setup/apply/route.ts`: set `slug` on the three product-create paths.
- Tests extended: `app/s/[slug]/__tests__/page.test.tsx`,
  `app/s/[slug]/[product]/__tests__/page.test.tsx`.

**What it affects.** Only the web shop product URLs and the three product-create paths. No change to
product eligibility/availability/stock rules, the WhatsApp order link, product update behaviour, or
any domain/route (moving the shop onto waaiio.shop is a separate later task).

**What could break.** A product created by a path that does not set `slug` gets a NULL slug and is
reached by its id (the app falls back to the id for links and still resolves it) — no breakage, just
a UUID URL. The `(business_id, slug)` unique index is the final guard against a slug race; a losing
concurrent insert errors and is retried by the caller. Applying 685 before the app writes `slug` is
required (PostgREST refuses an unknown column).
