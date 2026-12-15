## 2026-12-15 — Waaiio Verify: capability label for genuine check (M626)

- New migration `supabase/migrations/626_genuine_check_capability_type.sql`: adds `'genuine_check'` to the `capability_type` enum, in its own file (requirement S11 of #1383). Nothing else changes and no row is written.
- Rollback note `docs/ops/626-genuine-check-capability-type-rollback.sql` (the label stays; rows that hold it are removed from `business_capabilities` and `capability_overrides`, the two tables with a `capability_type` column). Registry reservation in `docs/MIGRATION_REGISTRY.md`. Catalog delta `supabase/catalog-deltas/626_genuine_check_capability_type.json`.
- Implements Owner decision Q1 A on #1383 (a Waaiio admin switches genuine check on per business, stored as a business capability). First PR of Waaiio Verify phase 1; the app ships later, switched off.
- Tests: `lib/__tests__/genuine-check-capability-626.pg.test.ts` (6 tests, real PostgreSQL 17, CI job "Catalog oracle (PostgreSQL 17)").
- Could break: nothing at runtime. A migration must be applied to staging and production (each with Owner approval) before the genuine-check app PRs.
