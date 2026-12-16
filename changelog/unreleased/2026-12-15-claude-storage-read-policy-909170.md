## 2026-12-15 — Tighten storage read policy for business-documents (remove broad list access; public file URLs unchanged)

**What changed:**
- Migration 633 drops the storage policy `"Allow public reads"` (added by M033) for the `business-documents` bucket. The bucket stays public, so public file URLs (logos, product, service, staff and seating images, catalog imports) and `getPublicUrl` work as before.
- A business owner keeps full access to its own folder, and the service role keeps full access (both M133). The M492 verification upload guards are unchanged.
- The migration has a self-check and applies twice with the same result.

**Files:**
- New: `supabase/migrations/633_business_documents_read_policy.sql`, `supabase/catalog-deltas/633_business_documents_read_policy.json`, `docs/ops/633-business-documents-read-policy-rollback.sql`, `lib/__tests__/storage-read-policy-633.pg.test.ts` (real PostgreSQL, 11 tests, new CI step in the catalog oracle job).
- Changed: `docs/MIGRATION_REGISTRY.md`, `.github/workflows/ci.yml`.

**Affects:** storage access rules for the `business-documents` bucket only. No app code, payment or bot change. It goes live only at a release the Owner approves.

**What could break:** anything that lists or reads `business-documents` objects as a signed-in user outside its own business folder, or as anon. No such caller exists on main (checked: dashboard upload routes, chat audio upload, form page, WhatsApp webhook, catalog import, product images, verification relocation, admin and edge functions). Chat audio and form uploads still use this bucket; moving them to a private bucket is separate work.
