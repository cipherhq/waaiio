## 2026-11-30 — Own number, slice S1b: database records and the connect and refresh functions

- **What changed:** M565 (`565_own_number_objects.sql`) adds the own-number switch row (`off`, `one_shop` with a shop and an end time of at most 2 hours, `everyone`; starts `off`), the attempt side table, the number block and audit, the health record, the notice address, the limits counter, and `own_number_connect` / `own_number_refresh`. Nothing in the app calls them yet.
- **Connect:** locks shop, attempt, number, channel and switch row, re-checks everything, then calls the existing `promote_channel_candidate`. A refused promote rolls everything back. First connect only; connecting again, changing and leaving are refused (`step_up_required`).
- **Refresh:** new Meta key for the same connected number. Not stopped by the switch. Never overwrites a key that was refreshed or erased since, or a retired row.
- **Not changed:** `promote_channel_candidate`, `whatsapp_channels` and its constraints, HOLD_FLAGS, the old broad flag, app routes, screens, messages, charging, payments, fees, payouts, both custody routes. No M430 or M496 dependency.
- **Apply order:** M564, then M565, staging then production, straight after merge (a merged but unapplied migration stops every release). The current app works unchanged with it. Rollback: `docs/ops/565-own-number-objects-rollback.sql` (refuses once a shop has connected).
- **Before the switch opens (Owner OK each):** `SELECT private.own_number_notice_backfill();` once; S2, S2b, S3 and the rest of r5 section 12.
- **Tests:** `lib/__tests__/own-number-objects-565-db.test.ts` (real PostgreSQL, 376 tests: the suite runs on a database without M430 and on one with M430 and staging's promote body; new step in the PostgreSQL 17 catalog-oracle CI job).
- **What could break:** nothing with the switch off. Later code must keep the lock order (shop, attempt, number, channel, switch row).
