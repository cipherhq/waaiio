## 2026-12-08 — Late payment records: database part (late payment part 1, M601)

- **What changed:** new tables for payments that arrive after their order was closed (`late_payments`, `late_payment_events`), the database function that will record them at Stage 1 (`private.record_order_payment_stage1` behind `public.svc_record_order_payment_stage1`), and a guard on `refunds` that refuses a refund row while such a payment is unresolved (SQLSTATE `WA601`) (`supabase/migrations/601_late_payment_records.sql`). Nothing calls the function yet; part 2 wires Stage 1 to it.
- **Who may write:** only the database functions (service_role may read; shops read their own late and payment-review records without the custody columns; Admin will read through a service route). Requirements: late payment r6.1, CTO-16.
- **Not changed:** every existing function, trigger, grant, policy and row; payment, refund, payout and tax behaviour; `ENABLE_PAYOUTS` off.
- **Tests:** `lib/__tests__/late-payments-601-db.test.ts` (25) and `lib/__tests__/late-payment-refund-guard-db.test.ts` (9), catalog-oracle job; `p0-table-exposure-db.test.ts` cases 25–26; `refund-fix-catalog.pg.test.ts` expects the new guard first in the BEFORE-trigger list on `refunds` (its only change).
- **Rollback:** `docs/ops/601-late-payment-records-rollback.sql` (not a migration; tested).
- **Could break:** every refund insert now takes the payment row lock first (a refund and a payment update on the same payment queue on that row). Merging stops releases until M601 is applied in both places.
