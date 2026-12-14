## 2026-12-14 — Waaiio Delivery PR-5b: desk alerts, stop conditions, reconciliation and Owner report (M618), switched off

- **What changed:** Work in progress (draft, stacked on PR-5a #1366). See the PR description for the implementation contract and the acceptance ledger.
- **Files:** `supabase/migrations/618_waaiio_delivery_alerts_stops.sql` and its rollback, desk alert sender, stop-condition checks, daily reconciliation and Owner report, admin desk additions, and tests.
- **What it affects:** Waaiio Delivery only, behind `waaiio_delivery_enabled` (off). Shops' own riders are unchanged.
- **What could break:** Waaiio Delivery quotes now also stop while a stop condition is open (live jobs still finish).
