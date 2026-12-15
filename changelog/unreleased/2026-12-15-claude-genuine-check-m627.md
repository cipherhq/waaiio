## 2026-12-15 — Waaiio Verify: genuine check tables, RLS and grants (M627)

- New migration `supabase/migrations/627_genuine_check_tables.sql`: nine new tables for the genuine check (product lines, code batches, item codes, first-checker records, check events, reports, age confirmations, daily counts per line and per business). RLS on with no policy; only `service_role` can read and write them. Codes are kept as a hash, an encrypted copy and a 4-character suffix, never as plain text; checkers as a hashed phone key.
- Rollback note `docs/ops/627-genuine-check-tables-rollback.sql` (refused while any of the nine tables has a row). Registry reservation in `docs/MIGRATION_REGISTRY.md`. Catalog delta `supabase/catalog-deltas/627_genuine_check_tables.json`.
- Implements #1383 r7 S2 (data), S5 (access) and Appendix A (access matrix). Second PR of Waaiio Verify phase 1; the app ships later, switched off.
- Tests: `lib/__tests__/genuine-check-tables-627.pg.test.ts` (14 tests, real PostgreSQL 17, CI job "Catalog oracle (PostgreSQL 17)"); excluded from the Main App unit run and the P0 parallel PG list, like the other migration suites.
- Could break: nothing at runtime; no existing table, function or grant changes. The migration must be applied to staging and production (each with Owner approval) before the genuine-check app PRs.
