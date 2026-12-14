## 2026-12-14 — Waaiio Delivery PR-5a: job lifecycle and dispatch desk (M617), switched off

- **What changed:** Work in progress (draft). See the PR description for the implementation contract and the acceptance ledger.
- **Files:** `supabase/migrations/617_waaiio_delivery_desk.sql` and its rollback, the Waaiio Delivery desk admin page and routes, the Waaiio Delivery timer, and tests.
- **What it affects:** Waaiio Delivery (`pool_order`) jobs only, behind the platform switch `waaiio_delivery_enabled` (off). Shops' own riders (rider dispatch step 1) keep the same behaviour, pinned by regression tests.
- **What could break:** The rider-dispatch functions that now hand Waaiio Delivery jobs to the new state machine: job creation (`dispatch_reconcile`), the shop's job controls, a rider's Accept, the pickup hand-over and the outbox claim.
